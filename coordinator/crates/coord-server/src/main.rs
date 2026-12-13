use serde::Deserialize;
use std::net::SocketAddr;
use std::sync::Arc;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Deserialize)]
#[serde(default)]
struct Config {
    listen: String,
    domain: String,
    derp_map_file: Option<String>,
    /// Public hostname of the built-in DERP relay, e.g. "derp.example.com".
    /// When set, it is the default DERP region and the STUN server starts.
    derp_hostname: Option<String>,
    /// UDP address of the STUN server. Default "0.0.0.0:3478"; "off" disables it.
    stun_listen: Option<String>,
    /// Required: "sqlite", "postgres" or "memory".
    store_backend: Option<String>,
    /// SQLite database file, used when store_backend = "sqlite".
    sqlite_path: Option<String>,
    /// PostgreSQL connection URL, required when store_backend = "postgres".
    database_url: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: "127.0.0.1:9443".into(),
            domain: "mesh.local".into(),
            derp_map_file: None,
            derp_hostname: None,
            stun_listen: None,
            store_backend: None,
            sqlite_path: None,
            database_url: None,
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .json()
        .init();

    let config_path = std::env::args().nth(1);
    let config: Config = match &config_path {
        Some(path) => {
            let contents = std::fs::read_to_string(path)?;
            toml::from_str(&contents)?
        }
        None => Config::default(),
    };

    // Env vars override the config file.
    let listen_addr: SocketAddr = std::env::var("COORD_LISTEN")
        .unwrap_or(config.listen)
        .parse()?;

    // Validate before touching the database so a weak key fails fast.
    let admin_key = validate_admin_key(std::env::var("COORD_ADMIN_KEY").ok())?;

    // Parts this process serves: all (default), control, or relay (ADR-0034).
    let role: coord_api::Role = std::env::var("COORD_ROLE")
        .unwrap_or_default()
        .parse()
        .map_err(|e: String| anyhow::anyhow!("invalid COORD_ROLE: {e}"))?;

    // A relay never answers the Noise control plane, so it holds no persisted control key.
    let control_key = if role.serves_control() {
        let key = load_or_create_control_key(std::env::var("COORD_CONTROL_KEY_PATH").ok())?;
        tracing::info!(control_public_key = hex::encode(key.public), "coordinator starting");
        key
    } else {
        tracing::info!(role = ?role, "coordinator starting without a control key");
        coord_noise::generate_control_key()
    };

    let control_key_path = std::env::var("COORD_CONTROL_KEY_PATH").ok();
    let mut coordinator = coord_api::CoordinatorState::builder(control_key);
    coordinator = coordinator.with_role(role);
    // The TS service is the federation endpoint. The Rust CFP endpoints need handshake callbacks.
    // So enabling them here fails before any database work.
    let federation_enabled = std::env::var("COORD_FEDERATION_ENABLED")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    coordinator = coordinator.with_federation_enabled(federation_enabled);
    coordinator.validate().map_err(|e| anyhow::anyhow!("COORD_FEDERATION_ENABLED: {e}"))?;

    // Built-in DERP relay (ADR-0027): a persistent key keeps its identity across restarts.
    // The key file defaults to the control key's folder.
    let relay_key_path = std::env::var("COORD_DERP_KEY_PATH").ok().or_else(|| {
        let dir = std::path::Path::new(control_key_path.as_deref()?).parent()?;
        Some(dir.join("derp.key").to_string_lossy().into_owned())
    });
    // A control-only process has no relay, and its key folder may be read-only.
    if role.serves_relay()
        && let Some(secret) = load_or_create_secret(relay_key_path, "DERP relay key")? {
            coordinator = coordinator.with_relay_secret(secret);
        }

    let derp_hostname = std::env::var("COORD_DERP_HOSTNAME")
        .ok()
        .or(config.derp_hostname)
        .filter(|h| !h.is_empty());
    let stun_listen = std::env::var("COORD_STUN_LISTEN")
        .ok()
        .or(config.stun_listen)
        .unwrap_or_else(|| "0.0.0.0:3478".into());
    let stun_addr: Option<SocketAddr> = match stun_listen.as_str() {
        "off" => None,
        addr => Some(addr.parse().map_err(|e| anyhow::anyhow!("invalid COORD_STUN_LISTEN {addr:?}: {e}"))?),
    };

    let derp_path = std::env::var("COORD_DERP_MAP")
        .ok()
        .or(config.derp_map_file);

    // Each relay process has its own DERP region. Region 1 is the default.
    // Other relay replicas set COORD_DERP_REGION_ID (2-899).
    let region_id: i32 = match std::env::var("COORD_DERP_REGION_ID") {
        Ok(v) => v.parse().map_err(|e| anyhow::anyhow!("invalid COORD_DERP_REGION_ID {v:?}: {e}"))?,
        Err(_) => 1,
    };
    if !(coord_core::relay::RELAY_REGION_MIN..=coord_core::relay::RELAY_REGION_MAX).contains(&region_id) {
        anyhow::bail!("COORD_DERP_REGION_ID must be {}-{}", coord_core::relay::RELAY_REGION_MIN, coord_core::relay::RELAY_REGION_MAX);
    }
    if role == coord_api::Role::Relay && derp_hostname.is_none() {
        anyhow::bail!("COORD_ROLE=relay needs COORD_DERP_HOSTNAME (the public hostname of this relay)");
    }

    if let Some(hostname) = derp_hostname.as_ref().filter(|_| role.serves_relay()) {
        let stun_port = stun_addr.map(|a| a.port()).unwrap_or(0);
        coordinator = coordinator.with_relay_identity(coord_core::RelayInfo {
            region_id,
            hostname: hostname.clone(),
            stun_port,
        });
        tracing::info!(hostname = %hostname, region_id, stun_port, "this process is a DERP relay");
    } else if derp_path.is_none() && role == coord_api::Role::All {
        tracing::warn!(
            "no DERP relay configured (COORD_DERP_HOSTNAME / COORD_DERP_MAP): devices that cannot connect directly will not reach each other"
        );
    }

    // An explicit map file replaces the default map. It may list the built-in relay too.
    if let Some(path) = derp_path {
        let contents = std::fs::read_to_string(&path)?;
        let derp_map: coord_proto::map::DerpMap = serde_json::from_str(&contents)?;
        tracing::info!(
            path = %path,
            regions = derp_map.regions.len(),
            "loaded custom DERP map"
        );
        coordinator = coordinator.with_derp_map(derp_map);
    }

    // The store backend must be explicit.
    let store_backend = std::env::var("COORD_STORE_BACKEND")
        .ok()
        .or(config.store_backend)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "store_backend is required in config file or COORD_STORE_BACKEND env var\n  \
             valid values: \"sqlite\", \"postgres\", \"memory\""
            )
        })?;

    match store_backend.as_str() {
        "postgres" => {
            // DATABASE_URL_FILE: the URL is in a file, so the password is not in the environment.
            let from_file = match std::env::var("DATABASE_URL_FILE").ok().filter(|p| !p.is_empty()) {
                Some(path) => Some(
                    std::fs::read_to_string(&path)
                        .map_err(|e| anyhow::anyhow!("cannot read DATABASE_URL_FILE {path}: {e}"))?
                        .trim()
                        .to_string(),
                ),
                None => None,
            };
            let database_url = from_file
                .or_else(|| std::env::var("DATABASE_URL").ok())
                .or(config.database_url)
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "database_url is required when store_backend = \"postgres\"\n  \
                     set it in config file or DATABASE_URL env var"
                    )
                })?;

            let pool = coord_store::create_pool(&database_url).await?;
            // Relays may use a least-privilege role (scripts/relay-db-role.sql) that cannot create tables.
            // So relays only verify the schema. Control processes apply the migrations.
            let pg_store = if role == coord_api::Role::Relay {
                let s = coord_store::PgStore::new_verified(pool.clone())
                    .await
                    .map_err(|e| anyhow::anyhow!("relay store check failed: {e}"))?;
                tracing::info!(version = coord_store::PgStore::required_schema_version(), "store: PostgreSQL (relay: schema verified, no migrations run)");
                s
            } else {
                let s = coord_store::PgStore::new(pool.clone()).await?;
                tracing::info!("store: PostgreSQL (migrations applied)");
                s
            };
            coordinator = coordinator.with_store(coord_store::Store::Pg(pg_store));

            let fed_store = std::sync::Arc::new(coord_federation::PgFederationStore::new(pool));
            coordinator = coordinator.with_federation_store(fed_store);
            tracing::info!("federation store: PostgreSQL");
        }
        "sqlite" => {
            let sqlite_path = std::env::var("COORD_SQLITE_PATH")
                .ok()
                .or(config.sqlite_path)
                .unwrap_or_else(|| "coordinator.db".into());

            let pool = coord_store::create_sqlite_pool(&sqlite_path).await?;
            let sqlite_store = coord_store::SqliteStore::new(pool.clone()).await?;
            tracing::info!(path = %sqlite_path, "store: SQLite (WAL mode, migrations applied)");
            coordinator = coordinator.with_store(coord_store::Store::Sqlite(sqlite_store));

            let fed_store = std::sync::Arc::new(coord_federation::SqliteFederationStore::new(pool));
            coordinator = coordinator.with_federation_store(fed_store);
            tracing::info!("federation store: SQLite");
        }
        "memory" => {
            tracing::warn!("store: in-memory — all data will be lost on restart");
        }
        other => {
            anyhow::bail!(
                "unknown store_backend: \"{}\"\n  valid values: \"sqlite\", \"postgres\", \"memory\"",
                other
            );
        }
    }

    if admin_key.is_some() {
        tracing::info!("admin API key authentication enabled");
    } else {
        tracing::warn!(
            "COORD_ADMIN_KEY not set — admin API is disabled (all admin requests return 503)"
        );
    }
    coordinator = coordinator.with_admin_api_key(admin_key);

    // Gateway (ADR-0029): HTTPS for named services inside tailnets.
    // Its certificate covers only `*.<COORD_SERVICE_DOMAIN>` and it needs this process's relay (ADR-0038).
    let service_domain = parse_service_domain(std::env::var("COORD_SERVICE_DOMAIN").ok().as_deref(), derp_hostname.as_deref())?;
    let private_service_domain = parse_private_service_domain(std::env::var("COORD_PRIVATE_SERVICE_DOMAIN").ok().as_deref())?;
    if service_domain.as_deref().is_some_and(|d| d == private_service_domain || private_service_domain.ends_with(&format!(".{d}"))) {
        anyhow::bail!("COORD_PRIVATE_SERVICE_DOMAIN must not be the service domain or a name under it: the gateway holds a certificate for those names");
    }
    let mut protected_hosts = parse_reserved_hosts(std::env::var("COORD_RESERVED_HOSTS").ok().as_deref())?;
    protected_hosts.extend(derp_hostname.as_deref().map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase()).filter(|h| !h.is_empty()));
    protected_hosts.extend(std::env::var("COORD_DEVICE_AUTH_URL").ok().as_deref().and_then(url_host));
    let device_service_domain =
        parse_device_service_domain(std::env::var("COORD_DEVICE_SERVICE_DOMAIN").ok().as_deref(), service_domain.as_deref(), &private_service_domain, &protected_hosts)?;
    let gateway_cert = std::env::var("COORD_GATEWAY_CERT").ok().filter(|p| !p.is_empty());
    let gateway_key = std::env::var("COORD_GATEWAY_KEY").ok().filter(|p| !p.is_empty());
    if role.serves_relay() && (gateway_cert.is_none() || gateway_key.is_none()) {
        tracing::warn!(
            cert_set = gateway_cert.is_some(),
            key_set = gateway_key.is_some(),
            "COORD_GATEWAY_CERT / COORD_GATEWAY_KEY not both set: this relay runs no gateway, named HTTPS services (ADR-0029) are off here"
        );
    }
    let gateway_configured = role.serves_relay() && gateway_cert.is_some() && gateway_key.is_some();
    if gateway_configured && service_domain.is_none() {
        anyhow::bail!("COORD_GATEWAY_CERT needs COORD_SERVICE_DOMAIN: the gateway serves only names under it (ADR-0038)");
    }
    let mut pending_gateway: Option<([u8; 32], String, String, String)> = None;
    if let (Some(cert), Some(key), Some(domain), true) = (gateway_cert, gateway_key, service_domain.clone(), gateway_configured) {
        let secret_path = std::env::var("COORD_GATEWAY_SECRET_PATH").ok().or_else(|| {
            let dir = std::path::Path::new(control_key_path.as_deref()?).parent()?;
            Some(dir.join("gateway.key").to_string_lossy().into_owned())
        });
        let secret = load_or_create_secret(secret_path, "gateway secret")?
            .ok_or_else(|| anyhow::anyhow!("the gateway needs COORD_GATEWAY_SECRET_PATH or COORD_CONTROL_KEY_PATH for its secret"))?;
        // Caddy usually obtains the certificate after the first start, and a helper copies it.
        // Start without it and enable the gateway when it appears.
        match coord_gateway::proxy::Certificate::from_files(&cert, &key, &domain) {
            Ok(c) => {
                let certificate = Arc::new(c);
                coord_gateway::proxy::spawn_reload(certificate.clone(), std::time::Duration::from_secs(6 * 3600));
                coordinator = coordinator.with_gateway(secret, certificate);
                tracing::info!(cert = %cert, service_domain = %domain, "gateway enabled: named HTTPS services");
            }
            Err(e) => {
                tracing::warn!(error = %e, cert = %cert, key = %key, "gateway certificate not usable yet: will enable named HTTPS services when it appears");
                pending_gateway = Some((secret, cert, key, domain));
            }
        }
    }

    // Direct paths to the gateway (ADR-0029 phase 2). Off unless COORD_GATEWAY_UDP_LISTEN is set.
    let gateway_direct = parse_gateway_direct(
        std::env::var("COORD_GATEWAY_UDP_LISTEN").ok().as_deref(),
        std::env::var("COORD_GATEWAY_ENDPOINTS").ok().as_deref(),
    )?;
    match gateway_direct {
        Some((listen, endpoints)) if gateway_configured => {
            let socket = coord_gateway::direct::DirectSocket::bind(listen)
                .await
                .map_err(|e| anyhow::anyhow!("cannot bind the gateway UDP socket on {listen}: {e}"))?;
            if endpoints.is_empty() {
                tracing::warn!(
                    %listen,
                    "COORD_GATEWAY_ENDPOINTS not set: the gateway listens on UDP, but devices get no address for it and keep using the relay"
                );
            } else {
                tracing::info!(%listen, ?endpoints, "gateway direct paths enabled");
            }
            coordinator = coordinator.with_gateway_direct(socket, endpoints);
        }
        Some(_) => tracing::warn!("COORD_GATEWAY_UDP_LISTEN ignored: this process runs no gateway"),
        None => {}
    }

    // Interactive device sign-in (ADR-0032): where devices without a key are sent.
    let device_auth_url = std::env::var("COORD_DEVICE_AUTH_URL").ok().filter(|u| !u.is_empty());
    match &device_auth_url {
        Some(url) => tracing::info!(url = %url, "interactive device sign-in enabled"),
        None => tracing::info!("COORD_DEVICE_AUTH_URL not set: devices need an auth key"),
    }
    coordinator = coordinator.with_device_auth_url(device_auth_url);

    // Behind Caddy every connection comes from the proxy.
    // Only these CIDRs (comma-separated, default none) may set X-Forwarded-For.
    let trusted_proxies = coord_api::client_ip::TrustedProxies::parse(
        &std::env::var("COORD_TRUSTED_PROXIES").unwrap_or_default(),
    )
    .map_err(|e| anyhow::anyhow!("COORD_TRUSTED_PROXIES: {e}"))?;
    if trusted_proxies.is_empty() {
        tracing::info!("COORD_TRUSTED_PROXIES not set: client addresses are the TCP peers");
        if role.serves_relay() {
            tracing::warn!("COORD_TRUSTED_PROXIES is not set on a relay. If a proxy is in front of it, all clients count as one address for the connection limit");
        }
    }
    coordinator = coordinator.with_trusted_proxies(trusted_proxies);

    // Noise connections are open to anyone before authentication, so both caps bound unauthenticated load.
    let max_noise = env_count("COORD_MAX_NOISE_CONNS", coord_api::DEFAULT_MAX_NOISE_CONNECTIONS)?;
    let max_noise_per_ip = env_count("COORD_MAX_NOISE_CONNS_PER_IP", coord_api::DEFAULT_MAX_NOISE_CONNECTIONS_PER_IP)?;
    tracing::info!(max_noise, max_noise_per_ip, "noise connection limits");
    coordinator = coordinator
        .with_max_noise_connections(max_noise)
        .with_max_noise_connections_per_ip(max_noise_per_ip);

    let state = Arc::new(coordinator.build());
    if let Some(domain) = service_domain {
        state.set_service_domain(domain);
    }
    state.set_private_service_domain(private_service_domain);
    if let Some(domain) = device_service_domain {
        state.set_device_service_domain(domain);
    }
    // Per-tenant configuration lives in the store. Other replicas report changes (ADR-0034).
    // A relay with a gateway needs them too: sign-in names, and new HTTPS services.
    if role.serves_control() || gateway_configured {
        state.load_config().await;
        state.spawn_replica_listener();
    }
    // Relay discovery: report this relay and build the DERP map from the live relays.
    state.refresh_relays().await;
    state.spawn_relay_tasks();
    // Tailnets that already have HTTPS services get their gateway back.
    state.start_gateways().await;
    if let Some((secret, cert, key, domain)) = pending_gateway {
        let state = state.clone();
        tokio::spawn(async move {
            let mut warned = 0u32;
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                match coord_gateway::proxy::Certificate::from_files(&cert, &key, &domain) {
                    Ok(c) => {
                        let certificate = Arc::new(c);
                        coord_gateway::proxy::spawn_reload(certificate.clone(), std::time::Duration::from_secs(6 * 3600));
                        if state.enable_gateway(secret, certificate).await {
                            tracing::info!(cert = %cert, "gateway certificate arrived: named HTTPS services enabled");
                        }
                        return;
                    }
                    Err(e) => {
                        warned += 1;
                        // Every ~10 minutes, so a missing certificate stays visible in the logs.
                        if warned.is_multiple_of(60) {
                            tracing::error!(error = %e, cert = %cert, key = %key, "gateway certificate still not usable: named HTTPS services are off");
                        }
                    }
                }
            }
        });
    }

    if federation_enabled && role.serves_control() {
        let broker = state.federation_broker().clone();
        let tick_interval = broker.config().tick_interval;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(tick_interval);
            interval.tick().await; // first tick fires immediately
            loop {
                interval.tick().await;
                if let Err(e) = broker.tick().await {
                    tracing::warn!(error = %e, "federation broker tick failed");
                }
            }
        });
        tracing::info!(
            interval_secs = tick_interval.as_secs(),
            "federation broker started"
        );
    } else {
        tracing::info!("Rust federation endpoints disabled (COORD_FEDERATION_ENABLED not set)");
    }

    if let (Some(_), Some(addr), true) = (&derp_hostname, stun_addr, role.serves_relay()) {
        let socket = tokio::net::UdpSocket::bind(addr).await
            .map_err(|e| anyhow::anyhow!("cannot bind STUN on {addr}: {e}"))?;
        tracing::info!(%addr, "STUN server listening");
        tokio::spawn(async move {
            if let Err(e) = coord_derp::stun::serve(socket).await {
                tracing::error!(error = %e, "STUN server stopped");
            }
        });
    }

    if role.serves_control() {
        coord_api::spawn_ephemeral_sweeper(state.clone());
        tracing::info!("ephemeral node sweeper started");
    }

    let app = coord_api::router(state);

    tracing::info!(%listen_addr, domain = %config.domain, "listening");
    let listener = tokio::net::TcpListener::bind(listen_addr).await?;
    // Peer addresses feed the client address of device sign-ins (ADR-0032).
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await?;

    Ok(())
}

/// The service domain (ADR-0038): a lowercase domain of two or more labels.
/// Refuses a domain whose wildcard would cover the relay hostname.
fn parse_service_domain(value: Option<&str>, derp_hostname: Option<&str>) -> anyhow::Result<Option<String>> {
    let Some(domain) = value.map(str::trim).filter(|v| !v.is_empty()) else { return Ok(None) };
    let label_ok = |l: &str| {
        (1..=63).contains(&l.len())
            && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    if domain.len() > 253 || domain.split('.').count() < 2 || !domain.split('.').all(label_ok) {
        anyhow::bail!("COORD_SERVICE_DOMAIN must be a lowercase domain name, got {domain:?}");
    }
    let covered = |host: &str| host.strip_suffix(domain).and_then(|r| r.strip_suffix('.')).is_some_and(|l| !l.contains('.'));
    if let Some(host) = derp_hostname.filter(|h| covered(h)) {
        anyhow::bail!("COORD_SERVICE_DOMAIN {domain:?} would cover the relay hostname {host:?}; use a domain for services only");
    }
    Ok(Some(domain.to_string()))
}

/// The private service domain (ADR-0041). Default `svc.internal`.
/// Security: only a suffix that no public certificate authority issues for. With another suffix,
/// the operator of the zone can get a trusted certificate for a service name.
fn parse_private_service_domain(value: Option<&str>) -> anyhow::Result<String> {
    let domain = value.map(str::trim).filter(|v| !v.is_empty()).unwrap_or("svc.internal");
    let label_ok = |l: &str| {
        (1..=63).contains(&l.len())
            && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    let reserved = domain.ends_with(".internal") || domain.ends_with(".home.arpa");
    if domain.len() > 253 || !reserved || !domain.split('.').all(label_ok) {
        anyhow::bail!("COORD_PRIVATE_SERVICE_DOMAIN must be a lowercase name that ends in .internal or .home.arpa, got {domain:?}");
    }
    Ok(domain.to_string())
}

/// The device service domain (ADR-0044): a public domain for names that a public certificate authority issues for. Unset: off.
/// Security: never the service domain, a name under it or a parent of it. The gateway holds a certificate for those names.
/// Security: never a protected host or a parent of one. A member could get a certificate for that host, and devices would not resolve it.
/// A name under a protected host is permitted: the app host can be the registered domain itself.
fn parse_device_service_domain(value: Option<&str>, service_domain: Option<&str>, private_service_domain: &str, protected_hosts: &[String]) -> anyhow::Result<Option<String>> {
    let Some(domain) = value.map(str::trim).filter(|v| !v.is_empty()) else { return Ok(None) };
    if domain.len() > 253 || domain.split('.').count() < 2 || !domain.split('.').all(coord_core::dns::is_dns_label) {
        anyhow::bail!("COORD_DEVICE_SERVICE_DOMAIN must be a lowercase domain name, got {domain:?}");
    }
    let under = |name: &str, parent: &str| name == parent || name.ends_with(&format!(".{parent}"));
    // No public certificate authority issues for these suffixes.
    if ["internal", "home.arpa"].iter().any(|reserved| under(domain, reserved)) || domain == private_service_domain {
        anyhow::bail!("COORD_DEVICE_SERVICE_DOMAIN must be a public domain, not one under .internal or .home.arpa and not the private service domain, got {domain:?}");
    }
    if service_domain.is_some_and(|s| under(domain, s) || under(s, domain)) {
        anyhow::bail!("COORD_DEVICE_SERVICE_DOMAIN must not be the service domain, a name under it or a parent of it: the gateway holds a certificate for those names");
    }
    if let Some(host) = protected_hosts.iter().find(|h| under(h, domain)) {
        anyhow::bail!("COORD_DEVICE_SERVICE_DOMAIN {domain:?} must not be the host {host:?} or a parent of it; use a domain for device services only");
    }
    Ok(Some(domain.to_string()))
}

/// Host names of this deployment from `COORD_RESERVED_HOSTS` (comma-separated), in lowercase.
fn parse_reserved_hosts(value: Option<&str>) -> anyhow::Result<Vec<String>> {
    let mut hosts = Vec::new();
    for entry in value.unwrap_or_default().split(',').map(|e| e.trim().to_ascii_lowercase()).filter(|e| !e.is_empty()) {
        if entry.len() > 253 || !entry.split('.').all(coord_core::dns::is_dns_label) {
            anyhow::bail!("COORD_RESERVED_HOSTS must be a comma-separated list of host names, got {entry:?}");
        }
        hosts.push(entry);
    }
    Ok(hosts)
}

/// The host of an http(s) URL in lowercase, when it is a DNS name.
fn url_host(url: &str) -> Option<String> {
    let (_, rest) = url.trim().split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = host_port.rsplit_once(':').map_or(host_port, |(h, port)| if port.bytes().all(|b| b.is_ascii_digit()) { h } else { host_port });
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    (host.len() <= 253 && host.split('.').all(coord_core::dns::is_dns_label)).then_some(host)
}

/// Minimum COORD_ADMIN_KEY length (32 chars ~ 128+ bits for a random key).
const MIN_ADMIN_KEY_LEN: usize = 32;

/// A positive count from env `name`, or `default` when unset or empty.
fn env_count(name: &str, default: usize) -> anyhow::Result<usize> {
    parse_count(name, std::env::var(name).ok().as_deref(), default)
}

fn parse_count(name: &str, value: Option<&str>, default: usize) -> anyhow::Result<usize> {
    match value.map(str::trim).filter(|v| !v.is_empty()) {
        None => Ok(default),
        Some(v) => match v.parse::<usize>() {
            Ok(n) if n > 0 => Ok(n),
            _ => Err(anyhow::anyhow!("{name} must be a positive integer, got {v:?}")),
        },
    }
}

/// Refuse a guessable admin key. Unset disables the admin API (503).
/// A weak key is a hard error, not a silent downgrade.
fn validate_admin_key(key: Option<String>) -> anyhow::Result<Option<String>> {
    let Some(key) = key else { return Ok(None) };
    let lower = key.to_ascii_lowercase();
    if lower.contains("change-me") || lower.contains("changeme") {
        anyhow::bail!(
            "COORD_ADMIN_KEY contains a placeholder (\"change-me\"/\"changeme\"); \
             set it to a random secret, e.g. `openssl rand -hex 32`"
        );
    }
    if key.chars().count() < MIN_ADMIN_KEY_LEN {
        anyhow::bail!(
            "COORD_ADMIN_KEY is too short ({} chars, minimum {MIN_ADMIN_KEY_LEN}); \
             set it to a random secret, e.g. `openssl rand -hex 32`, or unset it to disable the admin API",
            key.chars().count()
        );
    }
    Ok(Some(key))
}

/// Clients pin the control server's Noise key, so it must survive restarts.
fn load_or_create_control_key(path: Option<String>) -> anyhow::Result<coord_core::ControlKey> {
    match load_or_create_secret(path, "control key")? {
        Some(secret) => Ok(coord_noise::control_key_from_secret(secret)),
        None => {
            tracing::warn!(
                "COORD_CONTROL_KEY_PATH not set; using an ephemeral control key (clients re-handshake after every restart)"
            );
            Ok(coord_noise::generate_control_key())
        }
    }
}

/// Read a 32-byte hex secret from `path`, or create it with mode 0600.
/// `None` when no path is configured.
fn load_or_create_secret(path: Option<String>, what: &str) -> anyhow::Result<Option<[u8; 32]>> {
    let Some(path) = path else { return Ok(None) };
    match std::fs::read_to_string(&path) {
        Ok(contents) => {
            let bytes = hex::decode(contents.trim())
                .map_err(|e| anyhow::anyhow!("{what} at {path} is not hex: {e}"))?;
            let secret: [u8; 32] = bytes
                .try_into()
                .map_err(|_| anyhow::anyhow!("{what} at {path} must be 32 bytes"))?;
            Ok(Some(secret))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            use rand::RngCore;
            let mut secret = [0u8; 32];
            rand::rng().fill_bytes(&mut secret);
            if let Some(dir) = std::path::Path::new(&path).parent() {
                std::fs::create_dir_all(dir)?;
            }
            write_secret_file(&path, &hex::encode(secret))?;
            tracing::info!(path = %path, "generated new {what}");
            Ok(Some(secret))
        }
        Err(e) => Err(anyhow::anyhow!("cannot read {what} at {path}: {e}")),
    }
}

fn write_secret_file(path: &str, contents: &str) -> anyhow::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(contents.as_bytes())?;
    Ok(())
}

/// The UDP address of the gateway socket and the endpoints to advertise. `None`: direct paths are off.
fn parse_gateway_direct(listen: Option<&str>, endpoints: Option<&str>) -> anyhow::Result<Option<(SocketAddr, Vec<SocketAddr>)>> {
    let Some(listen) = listen.map(str::trim).filter(|l| !l.is_empty()) else {
        return Ok(None);
    };
    let listen: SocketAddr = listen.parse().map_err(|e| anyhow::anyhow!("invalid COORD_GATEWAY_UDP_LISTEN {listen:?}: {e}"))?;
    let mut parsed = Vec::new();
    for endpoint in endpoints.unwrap_or_default().split(',').map(str::trim).filter(|e| !e.is_empty()) {
        let addr: SocketAddr = endpoint.parse().map_err(|e| anyhow::anyhow!("invalid COORD_GATEWAY_ENDPOINTS entry {endpoint:?}: {e}"))?;
        if addr.ip().is_unspecified() || addr.port() == 0 {
            anyhow::bail!("COORD_GATEWAY_ENDPOINTS entry {endpoint:?} is not an address that devices can send to");
        }
        if !parsed.contains(&addr) {
            parsed.push(addr);
        }
    }
    if parsed.len() > coord_core::MAX_GATEWAY_ENDPOINTS {
        anyhow::bail!("COORD_GATEWAY_ENDPOINTS has more than {} entries", coord_core::MAX_GATEWAY_ENDPOINTS);
    }
    Ok(Some((listen, parsed)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_direct_paths_are_off_unless_a_listen_address_is_set() {
        assert_eq!(parse_gateway_direct(None, None).unwrap(), None);
        assert_eq!(parse_gateway_direct(Some(""), None).unwrap(), None);
        assert_eq!(parse_gateway_direct(Some("  "), Some("203.0.113.7:41641")).unwrap(), None, "endpoints alone turn nothing on");

        let listen: SocketAddr = "0.0.0.0:41641".parse().unwrap();
        assert_eq!(parse_gateway_direct(Some("0.0.0.0:41641"), None).unwrap(), Some((listen, vec![])));
        assert_eq!(parse_gateway_direct(Some("0.0.0.0:41641"), Some("")).unwrap(), Some((listen, vec![])));
        let endpoints: Vec<SocketAddr> = vec!["203.0.113.7:41641".parse().unwrap(), "[2001:db8::7]:41641".parse().unwrap()];
        assert_eq!(
            parse_gateway_direct(Some("0.0.0.0:41641"), Some("203.0.113.7:41641, [2001:db8::7]:41641,203.0.113.7:41641")).unwrap(),
            Some((listen, endpoints))
        );

        assert!(parse_gateway_direct(Some("41641"), None).is_err());
        assert!(parse_gateway_direct(Some("0.0.0.0:41641"), Some("gateway.example.com:41641")).is_err(), "a name is not an address");
        assert!(parse_gateway_direct(Some("0.0.0.0:41641"), Some("0.0.0.0:41641")).is_err());
        assert!(parse_gateway_direct(Some("0.0.0.0:41641"), Some("203.0.113.7:0")).is_err());
        let many: Vec<String> = (1..=9).map(|p| format!("203.0.113.7:{p}")).collect();
        assert!(parse_gateway_direct(Some("0.0.0.0:41641"), Some(&many.join(","))).is_err());
    }

    #[test]
    fn private_service_domain_validation() {
        assert_eq!(parse_private_service_domain(None).unwrap(), "svc.internal");
        assert_eq!(parse_private_service_domain(Some(" ")).unwrap(), "svc.internal");
        assert_eq!(parse_private_service_domain(Some("apps.home.arpa")).unwrap(), "apps.home.arpa");
        assert!(parse_private_service_domain(Some("svc.example.com")).is_err(), "a public suffix");
        assert!(parse_private_service_domain(Some("internal")).is_err());
        assert!(parse_private_service_domain(Some("Svc.internal")).is_err());
        assert!(parse_private_service_domain(Some("svc..internal")).is_err());
    }

    #[test]
    fn device_service_domain_validation() {
        let parse = |v| parse_device_service_domain(v, Some("svc.ts.example.com"), "svc.internal", &[]);
        assert_eq!(parse(None).unwrap(), None);
        assert_eq!(parse(Some(" ")).unwrap(), None);
        assert_eq!(parse(Some("dev.example.net")).unwrap().as_deref(), Some("dev.example.net"));
        assert_eq!(parse(Some("dev.ts.example.com")).unwrap().as_deref(), Some("dev.ts.example.com"), "under the base domain");
        assert!(parse(Some("localhost")).is_err(), "one label");
        assert!(parse(Some("Dev.example.net")).is_err());
        assert!(parse(Some("dev..example.net")).is_err());
        assert!(parse(Some("*.example.net")).is_err());
        assert!(parse(Some("svc.internal")).is_err(), "the private service domain");
        assert!(parse(Some("dev.internal")).is_err(), "no public certificate");
        assert!(parse(Some("dev.home.arpa")).is_err());
        assert!(parse(Some("svc.ts.example.com")).is_err(), "the service domain");
        assert!(parse(Some("dev.svc.ts.example.com")).is_err(), "under the gateway certificate");
        assert!(parse(Some("ts.example.com")).is_err(), "a parent of the service domain");
        assert!(parse(Some("example.com")).is_err());
        assert!(parse_device_service_domain(Some("ts.example.com"), None, "svc.internal", &[]).is_ok(), "no service domain");
    }

    #[test]
    fn device_service_domain_keeps_clear_of_protected_hosts() {
        let hosts = parse_reserved_hosts(Some("tailnets.example.com, control.example.com,derp.example.com")).unwrap();
        let parse = |v: &str| parse_device_service_domain(Some(v), Some("svc.ts.example.com"), "svc.internal", &hosts);
        assert_eq!(parse("dev.ts.example.com").unwrap().as_deref(), Some("dev.ts.example.com"));
        assert_eq!(parse("dev.example.com").unwrap().as_deref(), Some("dev.example.com"), "a sibling of the hosts");
        let parent = parse_device_service_domain(Some("example.com"), None, "svc.internal", &hosts).unwrap_err().to_string();
        assert!(parent.contains("tailnets.example.com"), "the error names the host: {parent}");
        for host in ["tailnets.example.com", "control.example.com", "derp.example.com"] {
            assert!(parse(host).is_err(), "equal to {host}");
            assert!(parse(&format!("dev.{host}")).is_ok(), "under {host}: the app host can be the registered domain");
        }
        let only = |host: &str| parse_device_service_domain(Some("example.net"), None, "svc.internal", &[host.to_string()]);
        assert!(only("derp.example.net").is_err(), "a parent of the host");
        assert!(only("derp.badexample.net").is_ok(), "a label boundary");
    }

    #[test]
    fn reserved_hosts_validation() {
        assert!(parse_reserved_hosts(None).unwrap().is_empty());
        assert!(parse_reserved_hosts(Some(" , ,")).unwrap().is_empty());
        assert_eq!(parse_reserved_hosts(Some(" Tailnets.Example.com ,,derp.example.com")).unwrap(), ["tailnets.example.com", "derp.example.com"]);
        assert!(parse_reserved_hosts(Some("tailnets.example.com,https://control.example.com")).is_err(), "a URL is not a host name");
        assert!(parse_reserved_hosts(Some("a..example.com")).is_err());
        assert!(parse_reserved_hosts(Some("*.example.com")).is_err());
    }

    #[test]
    fn url_host_reads_the_host_of_the_sign_in_url() {
        assert_eq!(url_host("https://Tailnets.example.com/device").as_deref(), Some("tailnets.example.com"));
        assert_eq!(url_host("https://tailnets.example.com:8444/device?x=1").as_deref(), Some("tailnets.example.com"));
        assert_eq!(url_host("https://user@tailnets.example.com").as_deref(), Some("tailnets.example.com"));
        assert_eq!(url_host("http://[::1]:3000/device"), None);
        assert_eq!(url_host("tailnets.example.com/device"), None, "no scheme");
        let hosts: Vec<String> = url_host("https://tailnets.example.com/device").into_iter().collect();
        assert!(parse_device_service_domain(Some("example.com"), None, "svc.internal", &hosts).is_err());
    }

    #[test]
    fn service_domain_validation() {
        assert_eq!(parse_service_domain(None, None).unwrap(), None);
        assert_eq!(parse_service_domain(Some(" "), None).unwrap(), None);
        assert_eq!(parse_service_domain(Some("svc.ts.example.com"), Some("derp.example.com")).unwrap().as_deref(), Some("svc.ts.example.com"));
        assert!(parse_service_domain(Some("localhost"), None).is_err(), "one label");
        assert!(parse_service_domain(Some("Svc.example.com"), None).is_err());
        assert!(parse_service_domain(Some("*.svc.example.com"), None).is_err());
        assert!(parse_service_domain(Some("svc..example.com"), None).is_err());
        assert!(parse_service_domain(Some("example.com"), Some("derp.example.com")).is_err(), "the wildcard covers the relay");
    }

    #[test]
    fn admin_key_validation() {
        assert!(validate_admin_key(None).unwrap().is_none());
        let good = "a".repeat(32);
        assert_eq!(validate_admin_key(Some(good.clone())).unwrap(), Some(good));
        assert!(validate_admin_key(Some("".into())).is_err());
        assert!(validate_admin_key(Some("short-key".into())).is_err());
        assert!(validate_admin_key(Some("a".repeat(31))).is_err());
        let placeholder = format!("{}CHANGE-ME", "x".repeat(40));
        let err = validate_admin_key(Some(placeholder)).unwrap_err().to_string();
        assert!(err.contains("placeholder"), "{err}");
        assert!(validate_admin_key(Some(format!("{}ChangeMe", "x".repeat(40)))).is_err());
    }

    #[test]
    fn counts_from_env_need_a_positive_integer() {
        assert_eq!(parse_count("X", None, 7).unwrap(), 7);
        assert_eq!(parse_count("X", Some(" "), 7).unwrap(), 7);
        assert_eq!(parse_count("X", Some("64"), 7).unwrap(), 64);
        assert!(parse_count("X", Some("0"), 7).is_err());
        assert!(parse_count("X", Some("-1"), 7).is_err());
        assert!(parse_count("X", Some("lots"), 7).is_err());
    }
}
