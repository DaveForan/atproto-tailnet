use std::sync::Arc;
use tracing::{info, warn};

use coord_core::{sanitize, NodeId, NodeInfo, NodeRegistration, TenantId};
use coord_proto::register::{RegisterRequest, RegisterResponse, User, Login};
use coord_proto::map::MapRequest;

use crate::state::CoordinatorState;

/// Handles `/machine/register`. `client_ip` is recorded only on a new interactive sign-in, for the approval page.
pub async fn handle_register(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    body: &str,
    client_ip: Option<std::net::IpAddr>,
) -> Result<(String, Option<u64>), Box<dyn std::error::Error + Send + Sync>> {
    let req: RegisterRequest = serde_json::from_str(body)?;

    let auth_key = req
        .auth
        .as_ref()
        .and_then(|a| a.auth_key.as_deref());

    let node_key_bytes = coord_core::keys::parse_node_key(&req.node_key)?;
    let advertised = advertised_routes_from(req.hostinfo.as_ref());

    // Security: a node key belongs to one machine. Node keys are public to peers, and relay
    // admission and the gateway find a node by its key. A copy must not get a second row.
    if let Some(holder) = state.store.get_node_by_node_key(&node_key_bytes).await
        && let Some(held) = state.store.get_node_info(holder).await
        && held.info.machine_key.as_slice() != machine_key.as_slice()
    {
        warn!(node_id = holder.as_i64(), "register refused: the node key belongs to another machine");
        return Ok((serde_json::to_string(&error_response(NODE_KEY_TAKEN_MSG))?, None));
    }
    // Security: a key stays with its last machine after that node is removed or gets another key.
    // If not, a peer registers the freed key and locks the first machine out.
    if let Some(last_holder) = state.store.retired_node_key_holder(&node_key_bytes).await
        && last_holder.as_slice() != machine_key.as_slice()
    {
        warn!("register refused: the node key was the key of another machine");
        return Ok((serde_json::to_string(&error_response(NODE_KEY_TAKEN_MSG))?, None));
    }

    // A known machine re-registering with its current (or rotated-from) node key
    // is already authorized; tailscaled does this on every restart without an auth key.
    let mut known_tenant = None;
    if let Some(existing) = state.store.get_node_by_machine_key(machine_key).await
        && let Some(detail) = state.store.get_node_info(existing).await {
            known_tenant = Some(detail.tenant_id);
            let old_key = req
                .old_node_key
                .as_deref()
                .and_then(|k| coord_core::keys::parse_node_key(k).ok())
                .filter(|k| *k != [0u8; 32]);
            // A suspended tenant's machine may not re-authorize itself. With an auth
            // key it falls through to the key path (which checks that key's tenant).
            if auth_key.is_none() && state.store.is_tenant_suspended(detail.tenant_id).await {
                info!(node_id = existing.as_i64(), "re-register refused: tenant suspended");
                return Ok((serde_json::to_string(&error_response(TENANT_SUSPENDED_MSG))?, None));
            }
            let suspended = state.store.is_tenant_suspended(detail.tenant_id).await;
            let current = detail.info.node_key.as_slice();
            // Same node key: nothing to re-authorize. tailscaled re-sends its --authkey on restart.
            // That key is not consumed: burning a single-use key here breaks its next real use.
            // A real re-auth (`tailscale up --force-reauth`) sends a new node key and takes the key path.
            let identity_resp = registered_response(state, detail.tenant_id, detail.attrs.owner.as_deref(), detail.attrs.hold);
            let same_key = !suspended && current == node_key_bytes.as_slice();
            // Key rotation without an auth key keeps the node's identity.
            // With an auth key, fall through: the key's owner, tags and ephemeral flag replace the old ones.
            let rotation = old_key.filter(|k| auth_key.is_none() && !suspended && current == k.as_slice());
            if same_key || rotation.is_some() {
                // ADR-0035 §2: a locked owner's machine outside the lock is refused, even if registered before.
                if let Err(resp) = enforce_owner_lock(
                    state,
                    detail.tenant_id,
                    detail.attrs.owner.as_deref(),
                    machine_key,
                    &detail.info.hostname,
                    &detail.info.os,
                )
                .await
                {
                    return Ok((serde_json::to_string(&resp)?, None));
                }
            }
            if same_key {
                sync_node_routes(state, existing, advertised).await;
                return Ok((serde_json::to_string(&identity_resp)?, None));
            }
            if let Some(old) = rotation {
                match state.store.rotate_node_key(machine_key, &old, &node_key_bytes).await {
                    Err(coord_core::CoordError::NodeKeyTaken) => return node_key_taken(),
                    other => other?,
                }
                info!(node_id = existing.as_i64(), "node key rotated on re-register");
                sync_node_routes(state, existing, advertised).await;
                return Ok((serde_json::to_string(&identity_resp)?, None));
            }
        }

    // Check suspension and tenant mismatch before validation, so a refused registration does not consume a single-use key.
    if let Some(key) = auth_key
        && let Some(tid) = state.store.preauth_key_tenant(key).await {
            if state.store.is_tenant_suspended(tid).await {
                info!(tenant = %tid, "register refused: tenant suspended");
                return Ok((serde_json::to_string(&error_response(TENANT_SUSPENDED_MSG))?, None));
            }
            if known_tenant.is_some_and(|known| known != tid) {
                info!(tenant = %tid, "register refused: machine belongs to another tailnet");
                return Ok((serde_json::to_string(&error_response("this machine is registered to a different tailnet"))?, None));
            }
        }

    // Security: a key admits a machine only for an owner who turned their own approval off.
    let coord_core::Admission { grant, hold } = match auth_key {
        Some(key) => match state.store.validate_preauth_key(key).await {
            Some(grant) => {
                let access = state.store.get_tenant_access(grant.tenant_id).await;
                let hold = if access.key_admits(grant.owner.as_deref()) { coord_core::Hold::None } else { coord_core::Hold::Owner };
                coord_core::Admission { grant, hold }
            }
            None => {
                // Never log the key or its start: only a short tag of its hash.
                warn!(auth_key_hash = %coord_store::preauth_key_log_id(key), "invalid pre-auth key");
                return Ok((serde_json::to_string(&error_response("invalid or expired pre-auth key"))?, None));
            }
        },
        // No key: interactive sign-in (ADR-0032)
        None => match interactive_sign_in(state, machine_key, &req, known_tenant, client_ip).await {
            Ok(admission) => admission,
            Err(resp) => return Ok((serde_json::to_string(&resp)?, None)),
        },
    };

    if let Some(ref old_key_str) = req.old_node_key
        && let Ok(old_key) = coord_core::keys::parse_node_key(old_key_str)
            && old_key != [0u8; 32] {
                if let Err(e) = state.store.rotate_node_key(machine_key, &old_key, &node_key_bytes).await {
                    tracing::warn!(error = %e, "rotate_node_key failed");
                }
                info!(
                    old_key = hex::encode(&old_key[..8]),
                    new_key = hex::encode(&node_key_bytes[..8]),
                    "node key rotated"
                );
            }

    // Reduce the client hostname to one DNS label: a dotted name could spoof another node's FQDN.
    // Unusable names become node-<id>.
    let hostname = req
        .hostinfo
        .as_ref()
        .and_then(|h| h.hostname.as_deref())
        .and_then(sanitize::dns_label);
    let mut node_info = NodeInfo {
        node_key: node_key_bytes.to_vec(),
        machine_key: machine_key.to_vec(),
        disco_key: None,
        endpoints: vec![],
        hostname: hostname.clone().unwrap_or_else(|| HOSTNAME_PLACEHOLDER.into()),
        os: sanitize::os(req.hostinfo.as_ref().and_then(|h| h.os.as_deref())),
        ipv4: None,
        ipv6: None,
    };

    let tenant_id = grant.tenant_id;
    let owner = grant.owner.clone();

    // ADR-0035: a locked owner cannot add another machine, whatever credential it presents.
    if let Err(resp) = enforce_owner_lock(state, tenant_id, owner.as_deref(), machine_key, &node_info.hostname, &node_info.os).await {
        return Ok((serde_json::to_string(&resp)?, None));
    }
    if hostname.is_none() {
        // A nameless node becomes node-<id> once the store gives it an id.
        node_info.hostname.clear();
    }
    let registration = NodeRegistration {
        owner: grant.owner,
        tags: grant.tags,
        ephemeral: grant.ephemeral,
        advertised_routes: advertised,
        hold,
    };
    let (node_id, ipv4, generation) = match state.store.register_node_with(tenant_id, *machine_key, node_info, registration).await {
        Err(coord_core::CoordError::NodeKeyTaken) => return node_key_taken(),
        other => other?,
    };
    if hostname.is_none() {
        let fallback = sanitize::node_dns_label("", node_id.as_i64());
        if let Err(e) = state.store.rename_node(node_id, fallback).await {
            warn!(error = %e, node_id = node_id.as_i64(), "fallback hostname failed");
        }
    }
    // Apply auto-approvers to the stored routes. On re-auth the store already dropped approvals if owner or tags changed.
    sync_node_routes(state, node_id, None).await;
    if known_tenant.is_some() {
        // Re-auth can change tags or owner, which feed ACLs and auto-approval.
        // The node's own stream ignores its own events, so push fresh snapshots.
        state.notify_tenant_changed(tenant_id);
    }

    info!(
        node_id = node_id.as_i64(),
        ipv4 = %ipv4,
        hostname = hostname.as_deref().unwrap_or(HOSTNAME_PLACEHOLDER),
        reauth = known_tenant.is_some(),
        "node registered"
    );

    // A known machine can keep an earlier admission, so read the stored hold.
    let hold = state.store.get_node_info(node_id).await.map_or(hold, |d| d.attrs.hold);
    if hold.is_held() {
        info!(node_id = node_id.as_i64(), ?hold, "node waits for admission");
    }
    let resp = registered_response(state, tenant_id, owner.as_deref(), hold);
    Ok((serde_json::to_string(&resp)?, Some(generation)))
}

/// The refusal when the store finds the node key on another node.
/// The checks at the start of `handle_register` and the write are not one step, so two machines can pass them together.
fn node_key_taken() -> Result<(String, Option<u64>), Box<dyn std::error::Error + Send + Sync>> {
    warn!("register refused: another machine registered the node key at the same time");
    Ok((serde_json::to_string(&error_response(NODE_KEY_TAKEN_MSG))?, None))
}

/// Applies the owner's machine lock (ADR-0035 §2) in one atomic store step.
/// The step lets "allow one" admit exactly one machine and records refusals.
/// Fails closed: a store error or a malformed lock refuses the registration.
async fn enforce_owner_lock(
    state: &Arc<CoordinatorState>,
    tenant_id: TenantId,
    owner: Option<&str>,
    machine_key: &[u8; 32],
    hostname: &str,
    os: &str,
) -> Result<(), RegisterResponse> {
    let Some(owner) = owner else {
        return Ok(());
    };
    let fingerprint = crate::device_auth::fingerprint(machine_key);
    match state.store.check_owner_lock(tenant_id, owner, machine_key, hostname, os, &fingerprint).await {
        Ok(None) | Ok(Some(coord_core::LockOutcome::Allowed)) => Ok(()),
        Ok(Some(coord_core::LockOutcome::AllowedNew)) => {
            info!(tenant = %tenant_id, "new machine admitted by the machine lock's window");
            Ok(())
        }
        Ok(Some(coord_core::LockOutcome::Refused)) => {
            warn!(tenant = %tenant_id, "register refused: owner is locked to other machines");
            Err(error_response(MACHINE_LOCKED_MSG))
        }
        Err(e) => {
            tracing::error!(tenant = %tenant_id, error = %e, "register refused: machine lock could not be checked");
            Err(error_response(LOCK_UNAVAILABLE_MSG))
        }
    }
}

/// Interactive sign-in: the device gets a URL, and a follow-up request gets the grant after approval.
/// `Err` carries the response to send while there is no grant yet.
async fn interactive_sign_in(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    req: &RegisterRequest,
    known_tenant: Option<TenantId>,
    client_ip: Option<std::net::IpAddr>,
) -> Result<coord_core::Admission, RegisterResponse> {
    use crate::device_auth::{self, Decision};
    let Some(base) = state.device_auth_url.as_deref() else {
        return Err(error_response("this server needs an auth key: run `tailscale up --authkey <key>`"));
    };
    let sign_in_url = |id: &str| RegisterResponse {
        user: User::default(),
        login: Login::default(),
        node_key_expired: false,
        machine_authorized: false,
        auth_url: format!("{}/{}", base.trim_end_matches('/'), id),
        error: String::new(),
    };

    if let Some(id) = req.followup.as_deref().and_then(device_auth::id_from_url) {
        match state.device_auth.wait(&state.store, id, machine_key, state.device_auth_wait).await {
            Some(Decision::Approved { tenant_id, owner, hold }) => {
                if state.store.is_tenant_suspended(tenant_id).await {
                    return Err(error_response(TENANT_SUSPENDED_MSG));
                }
                if known_tenant.is_some_and(|known| known != tenant_id) {
                    return Err(error_response("this machine is registered to a different tailnet"));
                }
                info!(tenant = %tenant_id, "device sign-in approved");
                let grant = coord_core::PreAuthGrant { tenant_id, owner: Some(owner), tags: vec![], ephemeral: false };
                return Ok(coord_core::Admission { grant, hold });
            }
            // Still waiting: the device asks again with the same URL
            Some(Decision::Pending) => return Err(sign_in_url(id)),
            Some(Decision::Denied) => return Err(error_response("device sign-in was refused")),
            // Unknown or expired: start again below
            None => {}
        }
    }

    let hostinfo = req.hostinfo.as_ref();
    let hostname = hostinfo
        .and_then(|h| h.hostname.as_deref())
        .and_then(sanitize::dns_label)
        .unwrap_or_else(|| HOSTNAME_PLACEHOLDER.into());
    let os = sanitize::os(hostinfo.and_then(|h| h.os.as_deref()));
    match state.device_auth.start(&state.store, *machine_key, &hostname, &os, client_ip, state.sign_in_limits).await {
        Ok(id) => Err(sign_in_url(&id)),
        Err(device_auth::StartError::TooManyFromAddress) => Err(error_response(SIGN_INS_FROM_ADDRESS_MSG)),
        Err(device_auth::StartError::Full) => Err(error_response(SIGN_INS_FULL_MSG)),
        Err(device_auth::StartError::Unavailable) => Err(error_response("sign-in is not available right now; try again")),
    }
}

/// Shown for a client without a usable hostname until it gets its node-<id> name.
const HOSTNAME_PLACEHOLDER: &str = "node";

pub(crate) const MACHINE_LOCKED_MSG: &str =
    "this account only allows its current devices; allow a new device in the dashboard first";

pub(crate) const LOCK_UNAVAILABLE_MSG: &str =
    "this account's device lock could not be checked right now; try again in a moment";

pub(crate) const SIGN_INS_FROM_ADDRESS_MSG: &str =
    "too many device sign-ins are waiting from your network; finish one or wait 10 minutes, then try again";

pub(crate) const SIGN_INS_FULL_MSG: &str = "too many device sign-ins are waiting on this server; try again in a few minutes";

const NODE_KEY_TAKEN_MSG: &str = "this node key belongs to another machine";

pub(crate) const TENANT_SUSPENDED_MSG: &str = "this tailnet is suspended by the instance operator";

/// Unauthorized RegisterResponse with a user-visible error. tailscaled shows `Error` and stops the login.
fn error_response(msg: &str) -> RegisterResponse {
    RegisterResponse {
        user: User::default(),
        login: Login::default(),
        node_key_expired: false,
        machine_authorized: false,
        auth_url: String::new(),
        error: msg.into(),
    }
}

/// RegisterResponse of a registered machine, naming the owner's Bluesky handle or the placeholder user.
/// A held machine is not authorized: tailscaled then waits for approval.
fn registered_response(state: &CoordinatorState, tenant: TenantId, owner: Option<&str>, hold: coord_core::Hold) -> RegisterResponse {
    let profile = state.caches.identity.profile(tenant, owner);
    RegisterResponse {
        user: User {
            id: profile.id,
            display_name: profile.display_name.clone(),
        },
        login: Login {
            id: profile.id,
            provider: "atproto".into(),
            login_name: profile.login_name,
            display_name: profile.display_name,
        },
        node_key_expired: false,
        machine_authorized: !hold.is_held(),
        auth_url: String::new(),
        error: String::new(),
    }
}

pub async fn handle_map(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    body: &str,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let req: MapRequest = serde_json::from_str(body)?;

    if let Some(node_id) = state.store.get_node_by_machine_key(machine_key).await {
        let detail = state.store.get_node_info(node_id).await;
        // The session proves the machine key. A request for another node key is from an old or wrong state.
        if let (Some(detail), Ok(asked)) = (&detail, coord_core::keys::parse_node_key(&req.node_key))
            && detail.info.node_key.as_slice() != asked.as_slice()
        {
            return Err("the node key is not the registered key of this machine".into());
        }
        if req.hostinfo.is_some() {
            sync_node_routes(state, node_id, advertised_routes_from(req.hostinfo.as_ref())).await;
        }
        // Peers reach the device through the home relay region it chose.
        let preferred = req.hostinfo.as_ref().and_then(|h| h.net_info.as_ref()).map(|n| n.preferred_derp);
        if let Some(region) = preferred.filter(|r| (1..=999).contains(r))
            && let Err(e) = state.store.set_home_relay(node_id, region).await {
                tracing::warn!(error = %e, "set_home_relay failed");
            }
        // Endpoints and disco key are relayed verbatim to every peer: bound them.
        let endpoints = sanitize::endpoints(req.endpoints.as_deref().unwrap_or_default());
        let mut disco_key = req.disco_key.as_deref().and_then(sanitize::disco_key);
        // A disco key names one device on the gateway's direct path. A copy would take the place of its holder.
        if let (Some(key), Some(detail)) = (&disco_key, &detail)
            && detail.info.disco_key.as_ref() != Some(key)
            && state.store.get_peers(detail.tenant_id, node_id).await.iter().any(|p| p.disco_key.as_ref() == Some(key))
        {
            tracing::warn!(node_id = node_id.as_i64(), "disco key ignored: another device of the tailnet uses it");
            disco_key = None;
        }
        if (!endpoints.is_empty() || disco_key.is_some())
            && let Err(e) = state.store.update_endpoints(node_id, endpoints, disco_key).await {
                tracing::warn!(error = %e, "update_endpoints failed");
            }
    }

    build_map_snapshot(state, machine_key).await
}

pub async fn build_map_snapshot(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let resp = state.netmap.build_snapshot(machine_key).await?;
    Ok(serde_json::to_string(&resp)?)
}

/// A full snapshot for a streaming session. `last_peers` holds the previous snapshot's peer ids.
/// A client reads an empty peer list as "no change", so old peers are removed by id.
pub async fn build_map_update(
    state: &Arc<CoordinatorState>,
    machine_key: &[u8; 32],
    last_peers: &mut Vec<i64>,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let mut resp = state.netmap.build_snapshot(machine_key).await?;
    let current: Vec<i64> = resp.peers.as_ref().map(|p| p.iter().map(|n| n.id).collect()).unwrap_or_default();
    if current.is_empty() && !last_peers.is_empty() {
        resp.peers_removed = Some(std::mem::take(last_peers));
    }
    *last_peers = current;
    Ok(serde_json::to_string(&resp)?)
}

/// Peer ids in a serialized map response (the initial snapshot of a stream).
pub fn peer_ids_in(map_json: &str) -> Vec<i64> {
    serde_json::from_str::<serde_json::Value>(map_json)
        .ok()
        .and_then(|v| v.get("Peers").and_then(|p| p.as_array()).map(|a| a.iter().filter_map(|n| n.get("ID")?.as_i64()).collect()))
        .unwrap_or_default()
}

/// Normalised advertised routes from a client's Hostinfo, or `None` without Hostinfo (keep stored routes).
/// A Hostinfo without RoutableIPs advertises nothing.
fn advertised_routes_from(hostinfo: Option<&coord_proto::register::Hostinfo>) -> Option<Vec<String>> {
    hostinfo.map(|h| coord_core::routes::normalize_routes_lossy(h.routable_ips.as_deref().unwrap_or(&[])))
}

/// Stores advertised routes, applies auto-approvers, and pushes a fresh netmap on change.
/// Nodes only *advertise*. Approval comes from the admin API or auto-approvers.
pub(crate) async fn sync_node_routes(
    state: &Arc<CoordinatorState>,
    node_id: NodeId,
    advertised: Option<Vec<String>>,
) {
    let Some(before) = state.store.get_node_info(node_id).await else {
        return;
    };
    let mut changed = false;
    if let Some(routes) = advertised {
        match state.store.set_advertised_routes(node_id, routes).await {
            Ok(c) => changed |= c,
            Err(e) => warn!(error = %e, node_id = node_id.as_i64(), "set_advertised_routes failed"),
        }
    }
    changed |= apply_auto_approvers(state, node_id).await;
    if !changed {
        return;
    }
    // Peers get a NodeUpdated delta from the store. The node's own stream ignores its own events,
    // so push a full snapshot when its served routes change.
    let Some(after) = state.store.get_node_info(node_id).await else {
        return;
    };
    let served = |a: &coord_core::NodeAttrs| coord_core::routes::effective_routes(&a.advertised_routes, &a.approved_routes);
    if served(&before.attrs) != served(&after.attrs) {
        state.notify_tenant_changed(after.tenant_id);
    }
}

/// Approves the advertised routes that auto-approvers cover. Never removes approvals.
/// Returns true if the approved set changed.
pub(crate) async fn apply_auto_approvers(state: &Arc<CoordinatorState>, node_id: NodeId) -> bool {
    let Some(detail) = state.store.get_node_info(node_id).await else {
        return false;
    };
    let policy = state.caches.auto_approvers.get_tenant(detail.tenant_id);
    let auto = policy.approvable(&detail.attrs.tags, &detail.attrs.advertised_routes);
    if auto.iter().all(|r| detail.attrs.approved_routes.contains(r)) {
        return false;
    }
    let mut approved = detail.attrs.approved_routes.clone();
    approved.extend(auto);
    approved.sort();
    approved.dedup();
    match state.store.set_approved_routes(node_id, approved).await {
        Ok(changed) => {
            if changed {
                info!(node_id = node_id.as_i64(), "routes auto-approved");
            }
            changed
        }
        Err(e) => {
            warn!(error = %e, node_id = node_id.as_i64(), "auto-approve failed");
            false
        }
    }
}
