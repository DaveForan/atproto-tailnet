//! HTTPS for named services (ADR-0030).
//! The gateway ends TLS with the wildcard certificate of the service domain and routes by TLS server name to the service's device and port.
//! It tells the application who is calling, in headers that a caller cannot set.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use bytes::Bytes;
use http::header::{HeaderName, HeaderValue, CONNECTION, HOST, UPGRADE};
use http::{Request, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1::SendRequest;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::Mutex;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::TlsAcceptor;
use tracing::{debug, warn};

use crate::netstack::{Accepted, NetStack};

pub const HTTPS_PORT: u16 = 443;
pub const HTTP_PORT: u16 = 80;
const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
/// Headers that carry the caller's identity to the application.
pub const USER_HEADER: &str = "x-tailnet-user";
pub const DEVICE_HEADER: &str = "x-tailnet-device";
pub const USER_DID_HEADER: &str = "x-tailnet-user-did";
const IDENTITY_PREFIX: &str = "x-tailnet-";
/// How often an open connection re-checks that its caller may still use the service.
/// Access ends when the viewer leaves a post, the post is withdrawn, the device is removed, or the tailnet is suspended.
pub const RECHECK_EVERY: Duration = Duration::from_secs(30);
/// Maximum life of one caller connection, upgraded (WebSocket) or not.
/// The browser then opens a new connection, which gets a full check.
pub const MAX_CONNECTION_LIFETIME: Duration = Duration::from_secs(12 * 3600);

/// Limits of caller connections. [`Limits::default`] is what production uses.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub recheck_every: Duration,
    pub max_lifetime: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self { recheck_every: RECHECK_EVERY, max_lifetime: MAX_CONNECTION_LIFETIME }
    }
}

/// Where a service lives and who is calling it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// Tailnet address and port of the application.
    pub target: SocketAddrV4,
    /// The caller's sign-in name (for example an AT Protocol handle).
    pub user: String,
    /// The caller's DID. It never changes owner, so applications use it for access decisions.
    pub user_did: Option<String>,
    /// The name of the caller's device.
    pub device: String,
}

/// Why a caller does not get a service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Denied {
    /// No such service, or one this caller may not see. Both look the same to the caller.
    NotFound,
    /// The gateway does not yet know the sign-in name of the device's owner.
    /// A shared placeholder identity would let two members look alike, so the request is refused.
    UnknownUser,
    /// The calling device has no owner (for example a tagged device), so no member identity exists.
    NoOwner,
}

/// The services of one tailnet. The coordinator answers from its store.
#[async_trait::async_trait]
pub trait Services: Send + Sync + 'static {
    /// Resolves the service with this full name for the device at `caller`.
    /// # Security
    /// Return [`Denied::NotFound`] both for a missing service and a hidden one, so the caller cannot tell them apart.
    async fn route(&self, server_name: &str, caller: Ipv4Addr) -> Result<Route, Denied>;
}


/// The gateway's TLS certificate. It reloads while connections are open, because renewal happens every few weeks.
pub struct Certificate {
    config: RwLock<Arc<ServerConfig>>,
    files: Option<Files>,
}

struct Files {
    cert: PathBuf,
    key: PathBuf,
    service_domain: String,
}

#[derive(Debug, thiserror::Error)]
pub enum CertificateError {
    #[error("cannot read {0}: {1}")]
    Read(PathBuf, std::io::Error),
    #[error("{0} has no certificate")]
    NoCertificate(PathBuf),
    #[error("{0} has no private key")]
    NoKey(PathBuf),
    #[error("the certificate is not valid X.509: {0}")]
    Unparsable(String),
    #[error("the certificate covers {0:?}, which is not a service name under {1:?}")]
    OutOfScope(String, String),
    #[error("the certificate names no DNS host")]
    NoNames,
    #[error("the certificate and the key do not fit: {0}")]
    Tls(#[from] tokio_rustls::rustls::Error),
}

fn server_config(chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>) -> Result<Arc<ServerConfig>, CertificateError> {
    // Name the provider explicitly, because other crates in the process bring their own.
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

/// True for `*.<domain>` and for `<label>.<domain>` with exactly one label.
fn is_service_name(name: &str, domain: &str) -> bool {
    let Some(label) = name.strip_suffix(domain).and_then(|rest| rest.strip_suffix('.')) else { return false };
    label == "*" || (!label.is_empty() && !label.contains(['.', '*']))
}

/// Refuses a leaf certificate that covers any name outside the service domain.
/// # Security
/// The gateway runs next to internet-facing code. Its key must not impersonate control, dashboard or tailnet hosts.
pub fn check_scope(leaf: &CertificateDer<'_>, service_domain: &str) -> Result<(), CertificateError> {
    use x509_parser::extensions::GeneralName;
    let (_, cert) = x509_parser::parse_x509_certificate(leaf.as_ref()).map_err(|e| CertificateError::Unparsable(e.to_string()))?;
    let san = cert.subject_alternative_name().map_err(|e| CertificateError::Unparsable(e.to_string()))?;
    let names = san.map(|ext| ext.value.general_names.as_slice()).unwrap_or_default();
    if names.is_empty() {
        return Err(CertificateError::NoNames);
    }
    let domain = service_domain.to_ascii_lowercase();
    for name in names {
        match name {
            GeneralName::DNSName(dns) if is_service_name(&dns.to_ascii_lowercase(), &domain) => {}
            other => return Err(CertificateError::OutOfScope(other.to_string(), domain)),
        }
    }
    Ok(())
}

fn read_files(files: &Files) -> Result<Arc<ServerConfig>, CertificateError> {
    let Files { cert, key, service_domain } = files;
    let cert_pem = std::fs::read(cert).map_err(|e| CertificateError::Read(cert.clone(), e))?;
    let key_pem = std::fs::read(key).map_err(|e| CertificateError::Read(key.clone(), e))?;
    let chain: Vec<_> = CertificateDer::pem_slice_iter(&cert_pem).filter_map(Result::ok).collect();
    let leaf = chain.first().ok_or_else(|| CertificateError::NoCertificate(cert.clone()))?;
    check_scope(leaf, service_domain)?;
    let key_der = PrivateKeyDer::from_pem_slice(&key_pem).map_err(|_| CertificateError::NoKey(key.clone()))?;
    server_config(chain, key_der)
}

impl Certificate {
    /// Loads a PEM certificate chain and its PEM private key. Every name of the leaf must be under `service_domain`.
    pub fn from_files(cert: impl Into<PathBuf>, key: impl Into<PathBuf>, service_domain: &str) -> Result<Self, CertificateError> {
        let files = Files { cert: cert.into(), key: key.into(), service_domain: service_domain.to_string() };
        Ok(Self { config: RwLock::new(read_files(&files)?), files: Some(files) })
    }

    pub fn from_der(chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>) -> Result<Self, CertificateError> {
        Ok(Self { config: RwLock::new(server_config(chain, key)?), files: None })
    }

    /// Reads the files again. On an error, the old certificate stays in use.
    pub fn reload(&self) -> Result<(), CertificateError> {
        if let Some(files) = &self.files {
            let fresh = read_files(files)?;
            *self.config.write().unwrap_or_else(|e| e.into_inner()) = fresh;
        }
        Ok(())
    }

    fn acceptor(&self) -> TlsAcceptor {
        TlsAcceptor::from(self.config.read().unwrap_or_else(|e| e.into_inner()).clone())
    }
}


type Body = BoxBody<Bytes, hyper::Error>;

fn text(status: StatusCode, message: &'static str) -> Response<Body> {
    let mut response = Response::new(Full::new(Bytes::from_static(message.as_bytes())).map_err(|never| match never {}).boxed());
    *response.status_mut() = status;
    response.headers_mut().insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    response
}

fn not_found() -> Response<Body> {
    text(StatusCode::NOT_FOUND, "Not found\n")
}

fn denied(why: Denied) -> Response<Body> {
    match why {
        Denied::NotFound => not_found(),
        Denied::UnknownUser => {
            let mut r = text(StatusCode::SERVICE_UNAVAILABLE, "The gateway does not know the member who owns this device yet. Try again in a minute.\n");
            r.headers_mut().insert(http::header::RETRY_AFTER, HeaderValue::from_static("30"));
            r
        }
        Denied::NoOwner => text(StatusCode::FORBIDDEN, "This device has no owner. Services are for the devices of members.\n"),
    }
}

/// Resolves when `caller` loses access to the service or the connection reaches its maximum life.
/// With `granted`, the service must also still lead to the same application for the same member.
async fn access_ends(services: &dyn Services, server_name: &str, caller: Ipv4Addr, granted: Option<&Route>, limits: Limits) {
    let deadline = tokio::time::Instant::now() + limits.max_lifetime;
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => return,
            _ = tokio::time::sleep(limits.recheck_every) => {}
        }
        match services.route(server_name, caller).await {
            Ok(now) if granted.is_none_or(|g| g.target == now.target && g.user == now.user && g.user_did == now.user_did) => {}
            _ => {
                debug!(%caller, server_name, "access to the service ended: connection closed");
                return;
            }
        }
    }
}

/// Serves the named services of one tailnet until the stack stops.
pub async fn serve(stack: NetStack, certificate: Arc<Certificate>, services: Arc<dyn Services>) -> std::io::Result<()> {
    serve_with(stack, certificate, services, Limits::default()).await
}

/// [`serve`] with custom connection limits, for tests.
pub async fn serve_with(stack: NetStack, certificate: Arc<Certificate>, services: Arc<dyn Services>, limits: Limits) -> std::io::Result<()> {
    let mut https = stack.listen(HTTPS_PORT).await?;
    let mut http = stack.listen(HTTP_PORT).await?;
    loop {
        tokio::select! {
            accepted = https.recv() => {
                let Some(accepted) = accepted else { return Ok(()) };
                let (stack, certificate, services) = (stack.clone(), certificate.clone(), services.clone());
                tokio::spawn(async move {
                    if let Err(e) = https_connection(accepted, stack, certificate, services, limits).await {
                        debug!(error = %e, "service connection ended with an error");
                    }
                });
            }
            accepted = http.recv() => {
                let Some(accepted) = accepted else { return Ok(()) };
                tokio::spawn(redirect_connection(accepted));
            }
        }
    }
}

/// Plain HTTP only redirects the browser to HTTPS.
async fn redirect_connection(accepted: Accepted) {
    let service = service_fn(|req: Request<Incoming>| async move {
        let host = req.headers().get(HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
        let host = host.split(':').next().unwrap_or("");
        let valid = !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.');
        let mut response = text(StatusCode::PERMANENT_REDIRECT, "Use HTTPS\n");
        match HeaderValue::from_str(&format!("https://{host}{}", req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/"))) {
            Ok(location) if valid => {
                response.headers_mut().insert(http::header::LOCATION, location);
            }
            _ => *response.status_mut() = StatusCode::BAD_REQUEST,
        }
        Ok::<_, hyper::Error>(response)
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .keep_alive(false)
        .serve_connection(TokioIo::new(accepted.stream), service)
        .await;
}

/// One upstream connection, reused for the requests of one caller connection.
type Upstream = Arc<Mutex<Option<(SocketAddrV4, SendRequest<Incoming>)>>>;

async fn https_connection(
    accepted: Accepted,
    stack: NetStack,
    certificate: Arc<Certificate>,
    services: Arc<dyn Services>,
    limits: Limits,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let caller = *accepted.peer.ip();
    let tls = tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, certificate.acceptor().accept(accepted.stream)).await??;
    // The TLS server name picks the service.
    // `handle` refuses a request for another name on the same connection.
    let Some(server_name) = tls.get_ref().1.server_name().map(|s| s.to_ascii_lowercase()) else {
        return Ok(()); // no name: nothing to serve
    };
    let upstream: Upstream = Arc::new(Mutex::new(None));
    let (watch_services, watch_name) = (services.clone(), server_name.clone());
    let service = service_fn(move |req| {
        let (stack, services, server_name, upstream) = (stack.clone(), services.clone(), server_name.clone(), upstream.clone());
        async move { Ok::<_, hyper::Error>(handle(req, caller, server_name, stack, services, upstream, limits).await) }
    });
    let connection = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .serve_connection(TokioIo::new(tls), service)
        .with_upgrades();
    // A keep-alive connection or a long response (for example SSE) ends when the caller loses access.
    // An upgraded connection has its own watcher task.
    tokio::select! {
        served = connection => served?,
        _ = access_ends(&*watch_services, &watch_name, caller, None, limits) => {}
    }
    Ok(())
}

fn host_of(req: &Request<Incoming>) -> Option<String> {
    let host = req.headers().get(HOST)?.to_str().ok()?;
    Some(host.rsplit_once(':').map_or(host, |(h, port)| if port.bytes().all(|b| b.is_ascii_digit()) { h } else { host }).to_ascii_lowercase())
}

/// Headers that belong to one hop and are not passed on.
const HOP_HEADERS: [&str; 8] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "http2-settings"];

/// True for a header that only the gateway may set: identity and forwarding headers.
/// The check maps `_` to `-`, because CGI, PHP, Rack, and WSGI treat `X-Tailnet_User` as `X-Tailnet-User`.
fn gateway_only(name: &HeaderName) -> bool {
    let name = name.as_str().replace('_', "-"); // header names are lowercase already
    name.starts_with(IDENTITY_PREFIX) || name.starts_with("x-forwarded-") || name == "forwarded" || name == "x-real-ip"
}

async fn handle(
    mut req: Request<Incoming>,
    caller: Ipv4Addr,
    server_name: String,
    stack: NetStack,
    services: Arc<dyn Services>,
    upstream: Upstream,
    limits: Limits,
) -> Response<Body> {
    if host_of(&req).as_deref() != Some(server_name.as_str()) {
        return text(StatusCode::MISDIRECTED_REQUEST, "This connection is for another name\n");
    }
    let route = match services.route(&server_name, caller).await {
        Ok(route) => route,
        Err(why) => return denied(why),
    };

    // Security: only the gateway sets identity and forwarding headers.
    // Remove the caller's copies, including lookalike names.
    let forged: Vec<HeaderName> = req.headers().keys().filter(|k| gateway_only(k)).cloned().collect();
    for name in forged {
        req.headers_mut().remove(name);
    }
    // Security: only WebSocket upgrades pass. After `h2c`, the caller talks to the application
    // on a raw connection, and no later request gets its identity headers removed.
    let upgrade = req.headers().get(UPGRADE).filter(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket")).cloned();
    for name in HOP_HEADERS {
        req.headers_mut().remove(name);
    }
    match &upgrade {
        Some(protocol) => {
            req.headers_mut().insert(CONNECTION, HeaderValue::from_static("upgrade"));
            req.headers_mut().insert(UPGRADE, protocol.clone());
        }
        None => {
            req.headers_mut().remove(UPGRADE);
        }
    }
    let set = |req: &mut Request<Incoming>, name: &'static str, value: &str| {
        // Omit an illegal header value; never pass it on raw.
        if let Ok(v) = HeaderValue::from_str(value) {
            req.headers_mut().insert(HeaderName::from_static(name), v);
        }
    };
    set(&mut req, USER_HEADER, &route.user);
    if let Some(did) = &route.user_did {
        set(&mut req, USER_DID_HEADER, did);
    }
    set(&mut req, DEVICE_HEADER, &route.device);
    set(&mut req, "x-forwarded-for", &caller.to_string());
    set(&mut req, "x-forwarded-proto", "https");
    set(&mut req, "x-forwarded-host", &server_name);
    set(&mut req, "forwarded", &format!("for={caller};proto=https;host={server_name}"));

    let client_upgrade = upgrade.is_some().then(|| hyper::upgrade::on(&mut req));

    // An upgraded connection (for example a WebSocket) gets its own upstream.
    let mut sender = if upgrade.is_some() {
        match connect(&stack, route.target).await {
            Ok(s) => s,
            Err(response) => return response,
        }
    } else {
        let mut slot = upstream.lock().await;
        match slot.take() {
            Some((target, s)) if target == route.target && !s.is_closed() => s,
            _ => match connect(&stack, route.target).await {
                Ok(s) => s,
                Err(response) => return response,
            },
        }
    };
    if sender.ready().await.is_err() {
        sender = match connect(&stack, route.target).await {
            Ok(s) => s,
            Err(response) => return response,
        };
    }

    let mut response = match sender.send_request(req).await {
        Ok(r) => r,
        Err(e) => {
            debug!(error = %e, target = %route.target, "the application did not answer");
            return text(StatusCode::BAD_GATEWAY, "The application did not answer\n");
        }
    };

    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(client_upgrade) = client_upgrade {
            let app_upgrade = hyper::upgrade::on(&mut response);
            let route = route.clone();
            tokio::spawn(async move {
                if let (Ok(client), Ok(app)) = (client_upgrade.await, app_upgrade.await) {
                    // Pipe until either side closes, the caller loses access, or the connection is too old.
                    // Dropping both ends closes them.
                    let (mut client, mut app) = (TokioIo::new(client), TokioIo::new(app));
                    tokio::select! {
                        _ = tokio::io::copy_bidirectional(&mut client, &mut app) => {}
                        _ = access_ends(&*services, &server_name, caller, Some(&route), limits) => {}
                    }
                }
            });
        }
    } else if upgrade.is_none() {
        *upstream.lock().await = Some((route.target, sender));
    }
    response.map(|body| body.boxed())
}

async fn connect(stack: &NetStack, target: SocketAddrV4) -> Result<SendRequest<Incoming>, Response<Body>> {
    let stream = stack.connect(target).await.map_err(|e| {
        debug!(error = %e, %target, "cannot reach the application");
        text(StatusCode::BAD_GATEWAY, "The device or the application is not reachable\n")
    })?;
    upstream_handshake(stream).await
}

async fn upstream_handshake<S>(stream: S) -> Result<SendRequest<Incoming>, Response<Body>>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| text(StatusCode::BAD_GATEWAY, "The application did not answer\n"))?;
    tokio::spawn(async move {
        if let Err(e) = connection.with_upgrades().await {
            debug!(error = %e, "connection to the application ended");
        }
    });
    Ok(sender)
}

/// Reloads the certificate periodically, so a renewed certificate applies without a restart.
pub fn spawn_reload(certificate: Arc<Certificate>, every: Duration) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(every);
        tick.tick().await;
        loop {
            tick.tick().await;
            if let Err(e) = certificate.reload() {
                warn!(error = %e, "could not reload the gateway certificate; the old one stays in use");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair};

    const SERVICES: &str = "svc.ts.example.com";

    /// A leaf for `names`, signed by a CA: (chain PEM, key PEM).
    fn chain_for(names: &[&str]) -> (String, String) {
        let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let ca = CertifiedIssuer::self_signed(ca, KeyPair::generate().unwrap()).unwrap();
        let key = KeyPair::generate().unwrap();
        let leaf = CertificateParams::new(names.iter().map(|n| n.to_string()).collect::<Vec<_>>())
            .unwrap()
            .signed_by(&key, &ca)
            .unwrap();
        (format!("{}{}", leaf.pem(), ca.pem()), key.serialize_pem())
    }

    fn write(dir: &std::path::Path, chain: &str, key: &str) -> (PathBuf, PathBuf) {
        let (c, k) = (dir.join("tls.crt"), dir.join("tls.key"));
        std::fs::write(&c, chain).unwrap();
        std::fs::write(&k, key).unwrap();
        (c, k)
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("coord-gateway-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn loads_a_pem_chain_and_its_key() {
        let dir = temp_dir("chain");
        let (chain, key) = chain_for(&["*.svc.ts.example.com"]);
        // Other PEM sections in the certificate file are ignored.
        let (c, k) = write(&dir, &format!("{chain}{key}"), &key);
        let cert = Certificate::from_files(&c, &k, SERVICES).unwrap();
        let config = cert.acceptor();
        assert_eq!(config.config().alpn_protocols, vec![b"http/1.1".to_vec()]);
        let chain_len = CertificateDer::pem_slice_iter(chain.as_bytes()).count();
        assert_eq!(chain_len, 2, "leaf and CA");
        cert.reload().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_missing_certificate_or_key() {
        let dir = temp_dir("missing");
        let (chain, key) = chain_for(&["*.svc.ts.example.com"]);
        let (c, k) = write(&dir, &key, &key);
        assert!(matches!(Certificate::from_files(&c, &k, SERVICES), Err(CertificateError::NoCertificate(_))));
        let (c, k) = write(&dir, &chain, &chain);
        assert!(matches!(Certificate::from_files(&c, &k, SERVICES), Err(CertificateError::NoKey(_))));
        let (_, other_key) = chain_for(&["*.svc.ts.example.com"]);
        let (c, k) = write(&dir, &chain, &other_key);
        assert!(matches!(Certificate::from_files(&c, &k, SERVICES), Err(CertificateError::Tls(_))));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn accepts_only_names_under_the_service_domain() {
        let scope = |names: &[&str]| {
            let made = rcgen::generate_simple_self_signed(names.iter().map(|n| n.to_string()).collect::<Vec<_>>()).unwrap();
            check_scope(made.cert.der(), SERVICES)
        };
        assert!(scope(&["*.svc.ts.example.com"]).is_ok());
        assert!(scope(&["wiki.svc.ts.example.com", "*.svc.ts.example.com"]).is_ok());
        assert!(scope(&["*.SVC.ts.example.com"]).is_ok(), "DNS names are case-insensitive");
        // The control-plane wildcard: it covers every tailnet address.
        assert!(matches!(scope(&["*.ts.example.com"]), Err(CertificateError::OutOfScope(..))));
        assert!(matches!(scope(&["*.svc.ts.example.com", "app.example.com"]), Err(CertificateError::OutOfScope(..))));
        assert!(matches!(scope(&["svc.ts.example.com"]), Err(CertificateError::OutOfScope(..))));
        assert!(matches!(scope(&["a.b.svc.ts.example.com"]), Err(CertificateError::OutOfScope(..))));
        assert!(matches!(scope(&["xsvc.ts.example.com"]), Err(CertificateError::OutOfScope(..))));
        assert!(matches!(scope(&["10.0.0.1"]), Err(CertificateError::OutOfScope(..))), "an IP address is not a service name");
    }

    #[test]
    fn a_reload_keeps_the_old_certificate_when_the_new_one_is_too_wide() {
        let dir = temp_dir("reload");
        let (chain, key) = chain_for(&["*.svc.ts.example.com"]);
        let (c, k) = write(&dir, &chain, &key);
        let cert = Certificate::from_files(&c, &k, SERVICES).unwrap();
        let before = cert.acceptor().config().clone();
        let (wide, wide_key) = chain_for(&["*.ts.example.com"]);
        write(&dir, &wide, &wide_key);
        assert!(matches!(cert.reload(), Err(CertificateError::OutOfScope(..))));
        assert!(Arc::ptr_eq(&before, cert.acceptor().config()), "the scoped certificate stays in use");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
