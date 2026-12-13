mod state;
pub mod gateway;
mod key_handler;
pub mod client_ip;
mod conn_limit;
mod log_limit;
pub mod derp_handler;
pub mod device_auth;
mod noise_handler;
mod map_stream;
mod control;
mod admin;
mod federation;

pub use state::{ConfigChange, ConfigError, CoordinatorState, CoordinatorStateBuilder, Role};

use axum::{
    Router,
    extract::{DefaultBodyLimit, State},
    http::{Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use std::sync::Arc;

/// Compares secrets in constant time. Hashing first hides the lengths and gives equal-length inputs to `ct_eq`.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    use sha2::{Digest, Sha256};
    use subtle::ConstantTimeEq;
    Sha256::digest(a).ct_eq(&Sha256::digest(b)).into()
}

async fn require_admin_auth(
    State(state): State<Arc<CoordinatorState>>,
    req: Request<axum::body::Body>,
    next: Next,
) -> Response {
    let expected = match &state.admin_api_key {
        Some(key) => key,
        None => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                axum::Json(serde_json::json!({"error": "admin API key not configured"})),
            ).into_response();
        }
    };

    let auth_header = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok());

    let token = auth_header.and_then(|h| h.strip_prefix("Bearer "));

    match token {
        Some(t) if constant_time_eq(t.as_bytes(), expected.as_bytes()) => next.run(req).await,
        _ => {
            let peer = req
                .extensions()
                .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
                .map(|c| c.0.ip());
            let client_ip = state.trusted_proxies.client_ip(peer, req.headers());
            if let Some(suppressed) = state.admin_auth_log.check(client_ip) {
                // Never log the presented token.
                tracing::warn!(
                    client_ip = ?client_ip,
                    path = %req.uri().path(),
                    reason = if token.is_some() { "wrong key" } else { "no bearer token" },
                    suppressed,
                    "admin API request refused"
                );
            }
            (
                StatusCode::UNAUTHORIZED,
                axum::Json(serde_json::json!({"error": "unauthorized: invalid or missing admin API key"})),
            ).into_response()
        }
    }
}

pub fn router(state: Arc<CoordinatorState>) -> Router {
    // Admin API routes that require auth
    let admin_routes = Router::new()
        .route("/tenants", post(admin::create_tenant).get(admin::list_tenants))
        .route("/tenants/{id}", get(admin::get_tenant).delete(admin::delete_tenant))
        .route("/tenants/{id}/routes", get(admin::get_tenant_routes))
        .route("/tenants/{id}/acl", get(admin::get_acl).post(admin::set_acl_for_tenant))
        .route("/tenants/{id}/posture", put(admin::update_tenant_posture))
        .route("/tenants/{id}/suspended", put(admin::set_tenant_suspended))
        .route("/tenants/{id}/parent", put(admin::set_tenant_parent))
        .route(
            "/tenants/{id}/nodes",
            get(admin::list_tenant_nodes_handler).delete(admin::delete_tenant_nodes_by_owner),
        )
        .route("/tenants/{id}/nodes/{node_id}/routes", post(admin::approve_node_routes))
        .route("/tenants/{id}/nodes/{node_id}/hold", put(admin::set_node_hold))
        .route(
            "/tenants/{id}/preauth-keys",
            get(admin::list_preauth_keys).delete(admin::revoke_preauth_keys_by_owner),
        )
        .route("/tenants/{id}/preauth-keys/{key_id}", delete(admin::revoke_preauth_key))
        .route(
            "/tenants/{id}/auto-approvers",
            get(admin::get_auto_approvers).put(admin::set_auto_approvers),
        )
        .route("/tenants/{id}/derp", get(admin::get_tenant_derp).put(admin::set_tenant_derp))
        .route(
            "/tenants/{id}/owner-locks/{owner}",
            get(admin::get_owner_lock).put(admin::set_owner_lock).delete(admin::delete_owner_lock),
        )
        .route("/tenants/{id}/owner-locks/{owner}/allow-one", post(admin::allow_one_machine))
        .route("/owner-locks/refused", get(admin::list_refused_machines))
        .route("/device-auth/{id}", get(admin::get_device_auth))
        .route("/device-auth/{id}/approve", post(admin::approve_device_auth))
        .route("/device-auth/{id}/deny", post(admin::deny_device_auth))
        .route("/tenants/{id}/dns", get(admin::get_tenant_dns).put(admin::set_tenant_dns))
        .route(
            "/tenants/{id}/access",
            get(admin::get_tenant_access).put(admin::set_tenant_access),
        )
        .route(
            "/tenants/{id}/identity",
            get(admin::get_tenant_identity).put(admin::set_tenant_identity),
        )
        .route("/preauth-keys", post(admin::create_preauth_key))
        .route("/nodes", get(admin::list_nodes))
        .route("/nodes/{id}", get(admin::get_node_handler).delete(admin::delete_node_handler))
        .route("/nodes/{id}/name", post(admin::rename_node_handler))
        .route("/acl", post(admin::set_acl))
        .layer(middleware::from_fn_with_state(state.clone(), require_admin_auth));

    let federation_routes = Router::new()
        .route("/hello", post(federation::handle_hello))
        .route("/commit", post(federation::handle_commit))
        .route("/keepalive", post(federation::handle_keepalive))
        .route("/revoke", post(federation::handle_revoke))
        .route("/link-request", post(federation::handle_link_request))
        .route("/link-accept", post(federation::handle_link_accept))
        .route("/link-reject", post(federation::handle_link_reject))
        .route("/link-revoke", post(federation::handle_link_revoke))
        // Inner layer: overrides the 2 MiB limit of the whole app for these routes
        .layer(DefaultBodyLimit::max(coord_federation::abuse::MAX_FEDERATION_BODY_BYTES));

    // A process serves the parts of its role (ADR-0034)
    let role = state.role();
    let mut app = Router::new().route("/health", get(health));
    if role.serves_relay() {
        // Built-in DERP relay (ADR-0027)
        app = app
            .route("/derp", get(derp_handler::derp_handler))
            .route("/derp/probe", get(derp_handler::probe_handler))
            .route("/derp/latency-check", get(derp_handler::probe_handler))
            .route("/generate_204", get(derp_handler::generate_204_handler));
    }
    if role.serves_control() {
        app = app
            .route("/key", get(key_handler::key_handler))
            .route("/ts2021", post(noise_handler::ts2021_handler))
            .nest("/api", admin_routes);
        if state.federation_enabled() {
            app = app.nest("/api/federation/messages", federation_routes);
        }
    }
    app.layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .with_state(state)
}

/// Ephemeral nodes offline at least this long are deleted by the sweeper.
pub const EPHEMERAL_OFFLINE_GRACE: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// How often the ephemeral sweeper runs.
pub const EPHEMERAL_SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

/// Delete ephemeral nodes that have been offline for at least `max_offline`.
/// Returns the number of nodes removed (their peers get PeersRemoved deltas).
pub async fn sweep_ephemeral_nodes(state: &Arc<CoordinatorState>, max_offline: std::time::Duration) -> usize {
    let max_offline = coord_core::clock::Duration::try_from(max_offline).unwrap_or(coord_core::clock::Duration::MAX);
    match state.store.delete_stale_ephemeral_nodes(max_offline).await {
        Ok(removed) => {
            if !removed.is_empty() {
                tracing::info!(count = removed.len(), "swept offline ephemeral nodes");
            }
            removed.len()
        }
        Err(e) => {
            tracing::warn!(error = %e, "ephemeral node sweep failed");
            0
        }
    }
}

/// A retired node key stays reserved for its last machine this long.
pub const RETIRED_NODE_KEY_RETENTION: std::time::Duration = std::time::Duration::from_secs(400 * 24 * 60 * 60);

/// Deletes retired node keys older than `max_age`. Returns the number of keys released.
pub async fn prune_retired_node_keys(state: &Arc<CoordinatorState>, max_age: std::time::Duration) -> u64 {
    let max_age = coord_core::clock::Duration::try_from(max_age).unwrap_or(coord_core::clock::Duration::MAX);
    match state.store.prune_retired_node_keys(max_age).await {
        Ok(released) => {
            if released > 0 {
                tracing::info!(count = released, "released old retired node keys");
            }
            released
        }
        Err(e) => {
            tracing::warn!(error = %e, "retired node key prune failed");
            0
        }
    }
}

pub fn spawn_ephemeral_sweeper(state: Arc<CoordinatorState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(EPHEMERAL_SWEEP_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            sweep_ephemeral_nodes(&state, EPHEMERAL_OFFLINE_GRACE).await;
            prune_retired_node_keys(&state, RETIRED_NODE_KEY_RETENTION).await;
        }
    })
}

/// Changes on every process start so the service can detect a restart and resync in-memory state.
static BOOT_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();

async fn health(axum::extract::State(state): axum::extract::State<Arc<CoordinatorState>>) -> axum::Json<serde_json::Value> {
    let boot_id = BOOT_ID.get_or_init(|| uuid::Uuid::new_v4().to_string());
    // `gateway`: the deployment serves named HTTPS services under `service_domain` (ADR-0030, ADR-0038)
    axum::Json(serde_json::json!({
        "status": "ok",
        "boot_id": boot_id,
        "gateway": state.serves_named_services(),
        "service_domain": state.service_domain(),
        "private_service_domain": state.private_service_domain(),
        "device_service_domain": state.device_service_domain(),
    }))
}

/// Registers a device, admits it as its owner does in the dashboard, and registers again.
/// The answer is the one an admitted device gets.
#[cfg(feature = "test-hooks")]
#[doc(hidden)]
pub async fn __test_handle_register(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    body: &str,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let json = __test_handle_register_held(state, machine_key, body).await?;
    let Some(node) = state.store.get_node_by_machine_key(machine_key).await else {
        return Ok(json);
    };
    if !state.store.set_node_hold(node, coord_core::Hold::Owner, coord_core::Hold::None).await.unwrap_or(false) {
        return Ok(json);
    }
    __test_handle_register_held(state, machine_key, body).await
}

/// Registers a device and leaves it as the control server does: a new machine waits for admission.
#[cfg(feature = "test-hooks")]
#[doc(hidden)]
pub async fn __test_handle_register_held(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    body: &str,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let (json, _generation) = control::handle_register(state, machine_key, body, None).await?;
    Ok(json)
}

/// Like `__test_handle_register`, as if the Noise connection came from `client_ip`.
#[cfg(feature = "test-hooks")]
#[doc(hidden)]
pub async fn __test_handle_register_from(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    body: &str,
    client_ip: Option<std::net::IpAddr>,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    Ok(control::handle_register(state, machine_key, body, client_ip).await?.0)
}

#[cfg(feature = "test-hooks")]
#[doc(hidden)]
pub async fn __test_handle_map(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    body: &str,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    control::handle_map(state, machine_key, body).await
}

/// Drives `/machine/map` as the Noise H2 server does. The body yields length-prefixed zstd frames.
#[cfg(feature = "test-hooks")]
#[doc(hidden)]
pub async fn __test_map_request(
    state: Arc<CoordinatorState>,
    machine_key: [u8; 32],
    body: &str,
) -> axum::http::Response<http_body_util::combinators::BoxBody<bytes::Bytes, std::io::Error>> {
    noise_handler::handle_map_request(state, machine_key, &std::sync::atomic::AtomicU64::new(0), body).await
}

/// Serves control HTTP/2 over an in-memory duplex, without the Noise layer.
#[cfg(feature = "test-hooks")]
#[doc(hidden)]
pub async fn __test_serve_control_h2(
    state: Arc<CoordinatorState>,
    io: tokio::io::DuplexStream,
    machine_key: [u8; 32],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    noise_handler::serve_control_h2(state, io, machine_key, None).await
}

pub use noise_handler::{MAX_CONCURRENT_STREAMS, MAX_CONTROL_BODY};
pub use state::{DEFAULT_MAX_NOISE_CONNECTIONS, DEFAULT_MAX_NOISE_CONNECTIONS_PER_IP, NOISE_AUTH_DEADLINE};

#[cfg(test)]
mod tests {
    use super::constant_time_eq;

    #[test]
    fn constant_time_eq_compares_content_and_length() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"secret!"));
        assert!(!constant_time_eq(b"", b"x"));
        // Lengths that differ by a multiple of 256 (a length XOR cast to u8 sees 0)
        let key = vec![b'a'; 32];
        for extra in [256, 512] {
            let mut longer = key.clone();
            longer.extend(std::iter::repeat_n(0u8, extra));
            assert!(!constant_time_eq(&key, &longer), "extra {extra}");
            assert!(!constant_time_eq(&vec![0u8; extra], b""), "zeros {extra}");
        }
    }
}
