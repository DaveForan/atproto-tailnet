//! Inbound CFP message handlers: business logic, not axum handlers.
//! The coord-api crate wraps them in HTTP handlers.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use coord_core::clock::{self, OffsetDateTime};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;
use tracing::info;

use coord_core::types::{
    BrokerSessionStatus, FederationLink, LinkDirection, LinkId, LinkStatus, TenantId,
};

use crate::abuse::{RateLimiter, ReplayGuard};
use crate::auth::{filter_imported_prefixes, is_fresh, signed_payload};
use crate::discovery::is_allowed_broker_url;
use crate::broker::BrokerConfig;
use crate::handshake::{self, HandshakeCallbacks, HandshakeState};
use crate::protocol::{
    CfpSigned, ChallengeMessage, CommitMessage, EstablishedMessage, HelloMessage, KeepaliveMessage,
    LinkAcceptMessage, LinkRejectMessage, LinkRequestMessage, LinkRevokeMessage, RevokeMessage,
    CFP_VERSION,
};
use crate::store::FederationStore;


use crate::abuse::MAX_PENDING_PER_COLLECTIVE;

/// How long a pending handshake state remains valid.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(300);


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: String,
}

/// Typed inbound handling errors. Each maps to an HTTP status code.
#[derive(Debug)]
pub enum InboundError {
    BadRequest(String),
    NotFound(String),
    Forbidden(String),
    RateLimited,
    Conflict(String),
    Gone(String),
    Internal(String),
}

impl InboundError {
    pub fn status_code(&self) -> u16 {
        match self {
            InboundError::BadRequest(_) => 400,
            InboundError::NotFound(_) => 404,
            InboundError::Forbidden(_) => 403,
            InboundError::RateLimited => 429,
            InboundError::Conflict(_) => 409,
            InboundError::Gone(_) => 410,
            InboundError::Internal(_) => 500,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            InboundError::BadRequest(m)
            | InboundError::NotFound(m)
            | InboundError::Forbidden(m)
            | InboundError::Conflict(m)
            | InboundError::Gone(m) => m,
            InboundError::RateLimited => "Too many requests",
            InboundError::Internal(_) => "internal error",
        }
    }
}

impl std::fmt::Display for InboundError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message(), self.status_code())
    }
}

impl std::error::Error for InboundError {}


struct PendingHandshake {
    state: HandshakeState,
    local_tenant_id: TenantId,
    link_id: LinkId,
    #[allow(dead_code)]
    remote_cidrs: Vec<String>,
    expires_at: OffsetDateTime,
}

const MAX_DID_LEN: usize = 512;
const MAX_URL_LEN: usize = 2048;
const MAX_CIDR_LEN: usize = 64;
const MAX_CIDRS: usize = 64;
const MAX_NAME_LEN: usize = 256;

/// A string member of a received message, read before the signature is checked.
fn wire_str<'a>(raw: &'a Value, member: &str) -> Result<&'a str, InboundError> {
    raw.get(member).and_then(Value::as_str).ok_or_else(|| {
        InboundError::BadRequest(format!("Invalid request body: no string member `{member}`"))
    })
}

/// The typed form of a received message. Call it only after the signature verifies.
fn parse_verified<T: DeserializeOwned>(raw: &Value) -> Result<T, InboundError> {
    T::deserialize(raw).map_err(|e| InboundError::BadRequest(format!("Invalid request body: {e}")))
}

fn validate_did(did: &str) -> Result<(), InboundError> {
    if did.len() > MAX_DID_LEN || !did.starts_with("did:") {
        return Err(InboundError::BadRequest("Invalid DID".into()));
    }
    Ok(())
}

fn validate_cidrs(cidrs: &[String]) -> Result<(), InboundError> {
    if cidrs.len() > MAX_CIDRS {
        return Err(InboundError::BadRequest("Too many CIDRs".into()));
    }
    for cidr in cidrs {
        if cidr.len() > MAX_CIDR_LEN {
            return Err(InboundError::BadRequest("CIDR too long".into()));
        }
        match cidr.parse::<ipnetwork::IpNetwork>() {
            Err(_) => return Err(InboundError::BadRequest(format!("Invalid CIDR: {cidr}"))),
            Ok(net) if net.prefix() == 0 => {
                return Err(InboundError::BadRequest(format!(
                    "Default route {cidr} cannot be shared"
                )))
            }
            Ok(_) => {}
        }
    }
    Ok(())
}

/// Rejects peer-offered CIDRs that overlap `local` (our exported prefixes) or `other_peer` (imports over other links).
/// Inputs must already pass [`validate_cidrs`].
fn check_cidr_conflicts(
    offered: &[String],
    local: &[String],
    other_peer: &[String],
) -> Result<(), InboundError> {
    let parse = |c: &String| c.parse::<ipnetwork::IpNetwork>().ok();
    let overlaps = |a: &ipnetwork::IpNetwork, b: &ipnetwork::IpNetwork| match (a, b) {
        (ipnetwork::IpNetwork::V4(a), ipnetwork::IpNetwork::V4(b)) => {
            a.contains(b.network()) || b.contains(a.network())
        }
        (ipnetwork::IpNetwork::V6(a), ipnetwork::IpNetwork::V6(b)) => {
            a.contains(b.network()) || b.contains(a.network())
        }
        _ => false,
    };
    for o in offered.iter().filter_map(parse) {
        if local.iter().filter_map(parse).any(|l| overlaps(&o, &l)) {
            return Err(InboundError::BadRequest(format!(
                "{o} overlaps a prefix this collective shares"
            )));
        }
        if other_peer.iter().filter_map(parse).any(|p| overlaps(&o, &p)) {
            return Err(InboundError::BadRequest(format!(
                "{o} overlaps a prefix imported from another peer"
            )));
        }
    }
    Ok(())
}


pub struct InboundHandler<S: FederationStore + ?Sized> {
    store: Arc<S>,
    config: BrokerConfig,
    /// Pending handshakes keyed by the challenge nonce.
    pending_handshakes: Mutex<HashMap<String, PendingHandshake>>,
    /// Cheap limit on all inbound messages, applied before signature checks or DID resolution.
    /// The handlers lack the client IP, so per-IP limits belong in the HTTP layer.
    global_limiter: Mutex<RateLimiter>,
    /// Per-DID limit, applied only after authentication.
    /// Keying on a claimed DID would let anyone exhaust a peer's budget.
    rate_limiter: Mutex<RateLimiter>,
    /// Replay guard keyed on authenticated sender, message type, and message id or signature.
    /// It records a key only after the signature verifies.
    replay_guard: Mutex<ReplayGuard>,
}

const RATE_LIMIT_WINDOW_MS: u64 = 60_000;
const RATE_LIMIT_MAX_HITS: u32 = 60;
/// Global pre-verification budget across all senders.
const GLOBAL_RATE_LIMIT_MAX_HITS: u32 = 1_200;
const GLOBAL_RATE_KEY: &str = "*";
/// Replay key retention: twice the ±skew freshness span plus margin.
/// A message never becomes replayable while its timestamp is still fresh.
const REPLAY_WINDOW: Duration =
    Duration::from_secs(2 * crate::auth::MAX_MESSAGE_SKEW.as_secs() + 60);
/// Max pending handshakes held between HELLO and COMMIT.
const MAX_PENDING_HANDSHAKES: usize = 1_000;

fn store_err(e: impl std::fmt::Display) -> InboundError {
    InboundError::Internal(format!("Store error: {e}"))
}

impl<S: FederationStore + ?Sized> InboundHandler<S> {
    pub fn new(store: Arc<S>, config: BrokerConfig) -> Self {
        Self {
            store,
            config,
            pending_handshakes: Mutex::new(HashMap::new()),
            global_limiter: Mutex::new(RateLimiter::new(
                RATE_LIMIT_WINDOW_MS,
                GLOBAL_RATE_LIMIT_MAX_HITS,
            )),
            rate_limiter: Mutex::new(RateLimiter::new(RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_HITS)),
            replay_guard: Mutex::new(ReplayGuard::new(REPLAY_WINDOW)),
        }
    }

    /// Pre-verification limit shared by every inbound message.
    async fn check_global_limit(&self) -> Result<(), InboundError> {
        if !self.global_limiter.lock().await.check(GLOBAL_RATE_KEY) {
            return Err(InboundError::RateLimited);
        }
        Ok(())
    }

    /// Per-sender limit. Call only with a DID whose signature has verified.
    async fn check_rate_limit(&self, authenticated_did: &str) -> Result<(), InboundError> {
        let mut limiter = self.rate_limiter.lock().await;
        if !limiter.check(authenticated_did) {
            return Err(InboundError::RateLimited);
        }
        Ok(())
    }

    /// Records an authenticated message. Fails if it was already seen.
    async fn check_replay(
        &self,
        sender_did: &str,
        message_type: &str,
        message_key: &str,
    ) -> Result<(), InboundError> {
        let key = format!("{sender_did}\u{1f}{message_type}\u{1f}{message_key}");
        let mut guard = self.replay_guard.lock().await;
        if !guard.check(&key) {
            return Err(InboundError::Conflict("Duplicate message (replay detected)".into()));
        }
        Ok(())
    }

    fn check_fresh(timestamp: &str) -> Result<(), InboundError> {
        if !is_fresh(timestamp) {
            return Err(InboundError::BadRequest("Message timestamp too old or too new".into()));
        }
        Ok(())
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    /// Verifies the signature by `did` over the received message for `recipient_did`. Returns the signed payload.
    /// Signatures are always required.
    /// # Security
    /// The payload is the JSON as received, so the signature also covers members this crate does not model.
    /// A struct round-trip drops such members unsigned. The `type` member must name the endpoint's message:
    /// a signed message of one type must not pass as another type with the same members.
    async fn verify_received<T: CfpSigned>(
        &self,
        did: &str,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<String, InboundError> {
        if raw.get("type").and_then(Value::as_str) != Some(T::MESSAGE_TYPE) {
            return Err(InboundError::BadRequest(format!(
                "Invalid request body: `type` is not {}",
                T::MESSAGE_TYPE
            )));
        }
        let signature = match raw.get("signature").and_then(Value::as_str) {
            Some(s) if !s.is_empty() => s,
            _ => return Err(InboundError::Forbidden("Missing message signature".into())),
        };
        // Never treat a payload failure (a wire `aud` member, for example) as "no signature to check".
        let payload = signed_payload(raw, recipient_did)
            .map_err(|_| InboundError::Forbidden("Signature verification failed".into()))?;

        match callbacks.verify_signature(did, &payload, signature).await {
            Ok(true) => Ok(payload),
            Ok(false) => Err(InboundError::Forbidden("Invalid message signature".into())),
            Err(_) => Err(InboundError::Forbidden("Signature verification failed".into())),
        }
    }

    /// Prefixes imported over the tenant's other active links.
    async fn other_peer_cidrs(
        &self,
        tenant_id: TenantId,
        exclude: Option<LinkId>,
    ) -> Result<Vec<String>, InboundError> {
        Ok(self
            .store
            .list_active_links()
            .await
            .map_err(store_err)?
            .into_iter()
            .filter(|l| l.local_tenant_id == tenant_id && Some(l.id) != exclude)
            .flat_map(|l| l.peer_cidrs)
            .collect())
    }

    /// Handles a HELLO: requires an active link with the recipient and returns a CHALLENGE.
    pub async fn handle_hello(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<ChallengeMessage, InboundError> {
        self.check_global_limit().await?;
        let sender = wire_str(raw, "collectiveDid")?;
        validate_did(sender)?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;

        let signed = self
            .verify_received::<HelloMessage>(sender, recipient_did, raw, callbacks)
            .await?;
        let hello: HelloMessage = parse_verified(raw)?;
        validate_cidrs(&hello.offered_cidrs)?;
        self.check_rate_limit(&hello.collective_did).await?;
        self.check_replay(&hello.collective_did, "HELLO", &hello.signature).await?;

        let link = self
            .store
            .find_active_link(recipient_tenant_id, &hello.collective_did)
            .await
            .map_err(store_err)?
            .ok_or_else(|| {
                InboundError::Forbidden(format!(
                    "No active federation link with {}",
                    hello.collective_did
                ))
            })?;

        let state = handshake::create_handshake(recipient_did);
        let (state, challenge) = handshake::handle_received_hello(
            state,
            &hello,
            &signed,
            &link.local_cidrs,
            &self.config.local_capabilities,
            callbacks,
        )
        .await
        .map_err(|(_state, err)| InboundError::BadRequest(err))?;

        let nonce = challenge.nonce.clone();
        let pending = PendingHandshake {
            state,
            local_tenant_id: recipient_tenant_id,
            link_id: link.id,
            remote_cidrs: hello.offered_cidrs,
            expires_at: clock::now() + clock::Duration::try_from(HANDSHAKE_TIMEOUT)
                .unwrap_or(clock::Duration::seconds(300)),
        };

        {
            let mut handshakes = self.pending_handshakes.lock().await;
            let now = clock::now();
            handshakes.retain(|_, h| h.expires_at > now);
            // Bound memory: drop the soonest-expiring entries when full.
            while handshakes.len() >= MAX_PENDING_HANDSHAKES {
                let oldest = handshakes
                    .iter()
                    .min_by_key(|(_, h)| h.expires_at)
                    .map(|(k, _)| k.clone());
                match oldest {
                    Some(k) => {
                        handshakes.remove(&k);
                    }
                    None => break,
                }
            }
            handshakes.insert(nonce, pending);
        }

        info!(
            recipient_tenant = %recipient_tenant_id,
            sender_did = %hello.collective_did,
            "HELLO processed, CHALLENGE issued"
        );

        Ok(challenge)
    }

    /// Handles a COMMIT: finds the pending handshake by nonce, verifies it, and returns ESTABLISHED.
    pub async fn handle_commit(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<EstablishedMessage, InboundError> {
        self.check_global_limit().await?;
        let sender = wire_str(raw, "collectiveDid")?;
        validate_did(sender)?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;
        let nonce = wire_str(raw, "challengeNonce")?;

        // Only the tenant that issued the challenge may consume it.
        // Only the collective it challenged may answer.
        let pending = {
            let mut handshakes = self.pending_handshakes.lock().await;
            match handshakes.get(nonce) {
                Some(p)
                    if p.local_tenant_id == recipient_tenant_id
                        && p.state.local_did == recipient_did
                        && p.state.remote_did.as_deref() == Some(sender) =>
                {
                    handshakes.remove(nonce)
                }
                _ => None,
            }
        };

        let pending = pending.ok_or_else(|| {
            InboundError::NotFound("No pending handshake for this challenge nonce".into())
        })?;

        if pending.expires_at < clock::now() {
            return Err(InboundError::Gone("Handshake expired".into()));
        }

        let signed = self
            .verify_received::<CommitMessage>(sender, recipient_did, raw, callbacks)
            .await?;
        let commit: CommitMessage = parse_verified(raw)?;

        // The state machine verifies the sender, the COMMIT signature, and the challenge response.
        let (state, established) =
            handshake::handle_received_commit(pending.state, &commit, &signed, callbacks)
                .await
                .map_err(|(_state, err)| InboundError::Forbidden(err))?;

        self.check_rate_limit(&commit.collective_did).await?;
        self.check_replay(&commit.collective_did, "COMMIT", &commit.signature).await?;

        // Operators may have revoked the link since the HELLO.
        let link = self
            .store
            .get_link(pending.link_id)
            .await
            .map_err(store_err)?
            .ok_or_else(|| InboundError::NotFound("Link not found".into()))?;
        if link.status != LinkStatus::Active
            || link.local_tenant_id != recipient_tenant_id
            || link.peer_did != commit.collective_did
        {
            return Err(InboundError::Forbidden("Policy denied federation".into()));
        }

        // Import only the prefixes agreed on the link.
        let imported_prefixes = filter_imported_prefixes(
            &commit.initial_routes,
            &link.peer_cidrs,
            &commit.collective_did,
        );

        let cfp_session_id = state
            .session_id
            .clone()
            .unwrap_or_else(|| established.session_id.clone());

        self.store
            .update_session_established(
                pending.link_id,
                recipient_tenant_id,
                cfp_session_id,
                imported_prefixes,
            )
            .await
            .map_err(store_err)?;

        info!(
            recipient_tenant = %recipient_tenant_id,
            sender_did = %commit.collective_did,
            session_id = %established.session_id,
            "COMMIT processed, session ESTABLISHED"
        );

        Ok(established)
    }

    /// Handles a KEEPALIVE: verifies the session peer's mandatory signature, records receipt, and returns an ack.
    pub async fn handle_keepalive(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<KeepaliveMessage, InboundError> {
        self.check_global_limit().await?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;
        let session_id = wire_str(raw, "sessionId")?;

        let session = self
            .store
            .find_session_by_cfp_id(session_id, recipient_tenant_id)
            .await
            .map_err(store_err)?
            .ok_or_else(|| {
                InboundError::NotFound(format!("No session with CFP ID {session_id}"))
            })?;

        // The session's peer must sign it.
        self.verify_received::<KeepaliveMessage>(&session.peer_did, recipient_did, raw, callbacks)
            .await?;
        let keepalive: KeepaliveMessage = parse_verified(raw)?;
        self.check_rate_limit(&session.peer_did).await?;
        self.check_replay(
            &session.peer_did,
            "KEEPALIVE",
            keepalive.signature.as_deref().unwrap_or_default(),
        )
        .await?;

        if session.status == BrokerSessionStatus::Disconnected {
            return Err(InboundError::Gone("Session revoked".into()));
        }

        self.store
            .update_session_keepalive(session.id)
            .await
            .map_err(store_err)?;

        if session.status == BrokerSessionStatus::Degraded {
            self.store
                .update_session_status(session.id, BrokerSessionStatus::Established, None)
                .await
                .map_err(store_err)?;
        }

        Ok(KeepaliveMessage {
            session_id: keepalive.session_id,
            sequence_number: keepalive.sequence_number,
            timestamp: clock::to_rfc3339(clock::now()),
            signature: None,
        })
    }

    /// Handles a REVOKE: finds the session and tears it down.
    pub async fn handle_revoke(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<(), InboundError> {
        self.check_global_limit().await?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;
        let session_id = wire_str(raw, "sessionId")?;

        let session = self
            .store
            .find_session_by_cfp_id(session_id, recipient_tenant_id)
            .await
            .map_err(store_err)?
            .ok_or_else(|| {
                InboundError::NotFound(format!("No session with CFP ID {session_id}"))
            })?;

        self.verify_received::<RevokeMessage>(&session.peer_did, recipient_did, raw, callbacks)
            .await?;
        let revoke: RevokeMessage = parse_verified(raw)?;
        self.check_rate_limit(&session.peer_did).await?;
        self.check_replay(&session.peer_did, "REVOKE", &revoke.signature).await?;

        info!(
            session_id = %session.id,
            cfp_session_id = %revoke.session_id,
            reason = ?revoke.reason,
            permanent = %revoke.permanent,
            "remote revoke received, tearing down session"
        );

        self.store
            .delete_session(session.id)
            .await
            .map_err(store_err)?;

        Ok(())
    }

    /// Handles a LINK_REQUEST: creates a pending incoming link.
    pub async fn handle_link_request(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<(), InboundError> {
        self.check_global_limit().await?;
        let sender = wire_str(raw, "collectiveDid")?;
        validate_did(sender)?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;

        self.verify_received::<LinkRequestMessage>(sender, recipient_did, raw, callbacks)
            .await?;
        let msg: LinkRequestMessage = parse_verified(raw)?;
        validate_cidrs(&msg.offered_cidrs)?;
        if msg.broker_url.len() > MAX_URL_LEN {
            return Err(InboundError::BadRequest("Broker URL too long".into()));
        }
        if msg.collective_name.len() > MAX_NAME_LEN {
            return Err(InboundError::BadRequest("Collective name too long".into()));
        }
        self.check_rate_limit(&msg.collective_did).await?;
        self.check_replay(&msg.collective_did, "LINK_REQUEST", &msg.message_id).await?;

        let existing = self
            .store
            .find_active_link(recipient_tenant_id, &msg.collective_did)
            .await
            .map_err(store_err)?;
        if existing.is_some() {
            return Err(InboundError::Conflict(format!(
                "Already have an active link with {}",
                msg.collective_did
            )));
        }

        // Resolves the host and rejects private, loopback, CGNAT, ULA, and mapped targets.
        if !is_allowed_broker_url(&msg.broker_url).await {
            return Err(InboundError::BadRequest("Broker URL not allowed".into()));
        }

        // Offered prefixes must not collide with what other peers give us.
        let others = self.other_peer_cidrs(recipient_tenant_id, None).await?;
        check_cidr_conflicts(&msg.offered_cidrs, &[], &others)?;

        // Cap pending requests by expiring the oldest.
        self.store
            .expire_oldest_pending(recipient_tenant_id, MAX_PENDING_PER_COLLECTIVE)
            .await
            .map_err(store_err)?;

        let now = clock::now();
        let link = FederationLink {
            id: LinkId::generate(),
            local_tenant_id: recipient_tenant_id,
            peer_did: msg.collective_did.clone(),
            peer_broker_url: Some(msg.broker_url),
            peer_name: Some(msg.collective_name),
            direction: LinkDirection::Incoming,
            status: LinkStatus::Pending,
            local_cidrs: vec![],
            peer_cidrs: msg.offered_cidrs,
            protocol_version: Some(CFP_VERSION.to_string()),
            message: msg.message,
            signed_request: Some(msg.signature),
            created_at: now,
            updated_at: now,
        };

        self.store
            .create_link(link)
            .await
            .map_err(store_err)?;

        info!(
            recipient_tenant = %recipient_tenant_id,
            sender_did = %msg.collective_did,
            "link request received and stored"
        );

        Ok(())
    }

    /// Handles a LINK_ACCEPT: activates the matching pending outgoing link.
    /// The peer's `accepted_cidrs` become our imports, so they are validated like an offer.
    /// They must be well-formed, have no default routes, and not overlap our shares or other imports.
    pub async fn handle_link_accept(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<(), InboundError> {
        self.check_global_limit().await?;
        let sender = wire_str(raw, "collectiveDid")?;
        validate_did(sender)?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;

        self.verify_received::<LinkAcceptMessage>(sender, recipient_did, raw, callbacks)
            .await?;
        let msg: LinkAcceptMessage = parse_verified(raw)?;
        validate_cidrs(&msg.accepted_cidrs)?;
        if msg.broker_url.len() > MAX_URL_LEN {
            return Err(InboundError::BadRequest("Broker URL too long".into()));
        }
        if msg.collective_name.len() > MAX_NAME_LEN {
            return Err(InboundError::BadRequest("Collective name too long".into()));
        }
        self.check_rate_limit(&msg.collective_did).await?;
        self.check_replay(&msg.collective_did, "LINK_ACCEPT", &msg.message_id).await?;

        let link = self
            .store
            .find_pending_outgoing_link(recipient_tenant_id, &msg.collective_did)
            .await
            .map_err(store_err)?
            .ok_or_else(|| {
                InboundError::NotFound(format!(
                    "No pending outgoing link with {}",
                    msg.collective_did
                ))
            })?;

        if !is_allowed_broker_url(&msg.broker_url).await {
            return Err(InboundError::BadRequest("Broker URL not allowed".into()));
        }

        let others = self.other_peer_cidrs(recipient_tenant_id, Some(link.id)).await?;
        check_cidr_conflicts(&msg.accepted_cidrs, &link.local_cidrs, &others)?;

        self.store
            .update_link_on_accept(
                link.id,
                msg.accepted_cidrs,
                msg.broker_url,
                msg.collective_name,
            )
            .await
            .map_err(store_err)?;

        self.store
            .update_link_status(link.id, LinkStatus::Active)
            .await
            .map_err(store_err)?;

        info!(
            recipient_tenant = %recipient_tenant_id,
            sender_did = %msg.collective_did,
            link_id = %link.id,
            "link accept processed, link now active"
        );

        Ok(())
    }

    /// Handles a LINK_REJECT: marks the matching pending outgoing link rejected.
    pub async fn handle_link_reject(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<(), InboundError> {
        self.check_global_limit().await?;
        let sender = wire_str(raw, "collectiveDid")?;
        validate_did(sender)?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;

        self.verify_received::<LinkRejectMessage>(sender, recipient_did, raw, callbacks)
            .await?;
        let msg: LinkRejectMessage = parse_verified(raw)?;
        self.check_rate_limit(&msg.collective_did).await?;
        self.check_replay(&msg.collective_did, "LINK_REJECT", &msg.message_id).await?;

        let link = self
            .store
            .find_pending_outgoing_link(recipient_tenant_id, &msg.collective_did)
            .await
            .map_err(store_err)?
            .ok_or_else(|| {
                InboundError::NotFound(format!(
                    "No pending outgoing link with {}",
                    msg.collective_did
                ))
            })?;

        self.store
            .update_link_status(link.id, LinkStatus::Rejected)
            .await
            .map_err(store_err)?;

        info!(
            recipient_tenant = %recipient_tenant_id,
            sender_did = %msg.collective_did,
            link_id = %link.id,
            reason = ?msg.reason,
            "link reject processed"
        );

        Ok(())
    }

    /// Handles a LINK_REVOKE: revokes the active link with the peer.
    pub async fn handle_link_revoke(
        &self,
        recipient_tenant_id: TenantId,
        recipient_did: &str,
        raw: &Value,
        callbacks: &dyn HandshakeCallbacks,
    ) -> Result<(), InboundError> {
        self.check_global_limit().await?;
        let sender = wire_str(raw, "collectiveDid")?;
        validate_did(sender)?;
        Self::check_fresh(wire_str(raw, "timestamp")?)?;

        self.verify_received::<LinkRevokeMessage>(sender, recipient_did, raw, callbacks)
            .await?;
        let msg: LinkRevokeMessage = parse_verified(raw)?;
        self.check_rate_limit(&msg.collective_did).await?;
        self.check_replay(&msg.collective_did, "LINK_REVOKE", &msg.message_id).await?;

        let link = self
            .store
            .find_active_link(recipient_tenant_id, &msg.collective_did)
            .await
            .map_err(store_err)?
            .ok_or_else(|| {
                InboundError::NotFound(format!(
                    "No active link with {}",
                    msg.collective_did
                ))
            })?;

        self.store
            .update_link_status(link.id, LinkStatus::Revoked)
            .await
            .map_err(store_err)?;

        let sessions = self
            .store
            .get_sessions_for_link(link.id)
            .await
            .map_err(store_err)?;
        for session in sessions {
            self.store
                .delete_session(session.id)
                .await
                .map_err(store_err)?;
        }

        info!(
            recipient_tenant = %recipient_tenant_id,
            sender_did = %msg.collective_did,
            link_id = %link.id,
            "link revoked by remote peer"
        );

        Ok(())
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::federation_store_memory::FederationMemoryStore;
    use crate::handshake::HandshakeCallbacks;
    use crate::protocol::{Capability, FederationType, RouteAnnouncement};
    use async_trait::async_trait;
    use coord_core::types::{BrokerSession, SessionId};
    use coord_core::CoordError;

    /// The JSON a peer sends for `msg`: its members and the `type` tag.
    fn wire<T: CfpSigned>(msg: &T) -> Value {
        let mut value = serde_json::to_value(msg).unwrap();
        value["type"] = T::MESSAGE_TYPE.into();
        value
    }

    /// Signs "mock-sig", accepts every signature, and allows all policy.
    struct MockCallbacks;

    #[async_trait]
    impl HandshakeCallbacks for MockCallbacks {
        async fn sign(&self, _payload: &str) -> Result<String, CoordError> {
            Ok("mock-sig".to_string())
        }

        async fn verify_signature(
            &self,
            _did: &str,
            _payload: &str,
            _signature: &str,
        ) -> Result<bool, CoordError> {
            Ok(true)
        }

        async fn evaluate_policy(
            &self,
            _remote_did: &str,
            _federation_type: &FederationType,
        ) -> Result<bool, CoordError> {
            Ok(true)
        }

        fn get_local_routes(&self) -> Vec<RouteAnnouncement> {
            vec![]
        }
    }

    fn test_config() -> BrokerConfig {
        BrokerConfig {
            tick_interval: Duration::from_secs(1),
            keepalive_stale: Duration::from_secs(90),
            local_capabilities: vec![Capability::RouteExchange],
            public_url: "https://test.example.com".to_string(),
        }
    }

    fn make_active_link(tenant_id: TenantId, peer_did: &str) -> FederationLink {
        let now = clock::now();
        FederationLink {
            id: LinkId::generate(),
            local_tenant_id: tenant_id,
            peer_did: peer_did.to_string(),
            peer_broker_url: Some("https://peer.example.com".to_string()),
            peer_name: Some("Test Peer".to_string()),
            direction: LinkDirection::Incoming,
            status: LinkStatus::Active,
            local_cidrs: vec!["10.0.0.0/24".to_string()],
            peer_cidrs: vec!["10.1.0.0/24".to_string()],
            protocol_version: Some("1.0.0".to_string()),
            message: None,
            signed_request: None,
            created_at: now,
            updated_at: now,
        }
    }

    fn make_session_for_link(link: &FederationLink) -> BrokerSession {
        let now = clock::now();
        BrokerSession {
            id: SessionId::generate(),
            federation_link_id: link.id,
            local_tenant_id: link.local_tenant_id,
            peer_did: link.peer_did.clone(),
            status: BrokerSessionStatus::Established,
            cfp_session_id: Some("cfp-test-sess".to_string()),
            remote_endpoint: link.peer_broker_url.clone(),
            protocol_version: link.protocol_version.clone(),
            exported_routes: link.local_cidrs.clone(),
            imported_routes: link.peer_cidrs.clone(),
            last_keepalive: Some(now),
            created_at: now,
            updated_at: now,
        }
    }

    #[tokio::test]
    async fn handle_hello_returns_challenge() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let peer_did = "did:web:peer.example.com:collective:test";
        let link = make_active_link(tenant_id, peer_did);
        store.create_link(link).await.unwrap();

        let handler = InboundHandler::new(store, test_config());

        let hello = HelloMessage {
            collective_did: peer_did.to_string(),
            federation_type: FederationType::Peer,
            offered_cidrs: vec!["10.1.0.0/24".to_string()],
            capabilities: vec![Capability::RouteExchange],
            protocol_version: CFP_VERSION.to_string(),
            mesh_id: None,
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        let challenge = handler
            .handle_hello(
                tenant_id,
                "did:web:local.example.com:collective:me",
                &wire(&hello),
                &MockCallbacks,
            )
            .await
            .unwrap();

        assert!(!challenge.nonce.is_empty());
        assert_eq!(challenge.collective_did, "did:web:local.example.com:collective:me");
    }

    #[tokio::test]
    async fn handle_hello_then_commit_returns_established() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let peer_did = "did:web:peer.example.com:collective:test";
        let link = make_active_link(tenant_id, peer_did);
        store.create_link(link.clone()).await.unwrap();

        // update_session_established needs an existing connecting session.
        let session = BrokerSession {
            id: SessionId::generate(),
            federation_link_id: link.id,
            local_tenant_id: tenant_id,
            peer_did: peer_did.to_string(),
            status: BrokerSessionStatus::Connecting,
            cfp_session_id: None,
            remote_endpoint: None,
            protocol_version: None,
            exported_routes: vec![],
            imported_routes: vec![],
            last_keepalive: None,
            created_at: clock::now(),
            updated_at: clock::now(),
        };
        store.create_session_if_missing(session).await.unwrap();

        let handler = InboundHandler::new(store.clone(), test_config());
        let local_did = "did:web:local.example.com:collective:me";

        let hello = HelloMessage {
            collective_did: peer_did.to_string(),
            federation_type: FederationType::Peer,
            offered_cidrs: vec!["10.1.0.0/24".to_string()],
            capabilities: vec![Capability::RouteExchange],
            protocol_version: CFP_VERSION.to_string(),
            mesh_id: None,
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        let challenge = handler
            .handle_hello(tenant_id, local_did, &wire(&hello), &MockCallbacks)
            .await
            .unwrap();

        let commit = CommitMessage {
            collective_did: peer_did.to_string(),
            challenge_nonce: challenge.nonce.clone(),
            challenge_signature: "mock-sig".to_string(),
            initial_routes: vec![],
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        let established = handler
            .handle_commit(tenant_id, local_did, &wire(&commit), &MockCallbacks)
            .await
            .unwrap();

        assert!(!established.session_id.is_empty());
        assert_eq!(established.collective_did, local_did);

        let sessions = store.list_sessions().await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].status, BrokerSessionStatus::Established);
    }

    #[tokio::test]
    async fn handle_keepalive_acks() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let peer_did = "did:web:peer.example.com:collective:test";
        let link = make_active_link(tenant_id, peer_did);
        store.create_link(link.clone()).await.unwrap();

        let session = make_session_for_link(&link);
        store.create_session_if_missing(session.clone()).await.unwrap();

        let handler = InboundHandler::new(store, test_config());

        let keepalive = KeepaliveMessage {
            session_id: "cfp-test-sess".to_string(),
            sequence_number: 42,
            timestamp: clock::to_rfc3339(clock::now()),
            signature: Some("sig".to_string()),
        };

        let ack = handler
            .handle_keepalive(tenant_id, "did:web:local", &wire(&keepalive), &MockCallbacks)
            .await
            .unwrap();

        assert_eq!(ack.session_id, "cfp-test-sess");
        assert_eq!(ack.sequence_number, 42);
    }

    #[tokio::test]
    async fn handle_revoke_tears_down_session() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let peer_did = "did:web:peer.example.com:collective:test";
        let link = make_active_link(tenant_id, peer_did);
        store.create_link(link.clone()).await.unwrap();

        let session = make_session_for_link(&link);
        store.create_session_if_missing(session.clone()).await.unwrap();

        let handler = InboundHandler::new(store.clone(), test_config());

        let revoke = RevokeMessage {
            session_id: "cfp-test-sess".to_string(),
            reason: Some("maintenance".to_string()),
            permanent: false,
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        handler.handle_revoke(tenant_id, "did:web:local", &wire(&revoke), &MockCallbacks).await.unwrap();

        let sessions = store.list_sessions().await.unwrap();
        assert!(sessions.is_empty());
    }

    #[tokio::test]
    async fn handle_link_request_creates_pending_link() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();

        let handler = InboundHandler::new(store.clone(), test_config());

        let msg = LinkRequestMessage {
            message_id: "msg-1".to_string(),
            collective_did: "did:web:requester.example.com:collective:test".to_string(),
            broker_url: "https://93.184.216.34".to_string(),
            collective_name: "Requester Collective".to_string(),
            federation_type: FederationType::Peer,
            offered_cidrs: vec!["10.2.0.0/24".to_string()],
            capabilities: vec![Capability::RouteExchange],
            message: Some("Let's federate!".to_string()),
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        handler
            .handle_link_request(tenant_id, "did:web:local", &wire(&msg), &MockCallbacks)
            .await
            .unwrap();

        let count = store.count_pending_incoming(tenant_id).await.unwrap();
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn handle_link_request_rejects_duplicate() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let peer_did = "did:web:requester.example.com:collective:test";

        let link = make_active_link(tenant_id, peer_did);
        store.create_link(link).await.unwrap();

        let handler = InboundHandler::new(store, test_config());

        let msg = LinkRequestMessage {
            message_id: "msg-1".to_string(),
            collective_did: peer_did.to_string(),
            broker_url: "https://93.184.216.34".to_string(),
            collective_name: "Requester".to_string(),
            federation_type: FederationType::Peer,
            offered_cidrs: vec![],
            capabilities: vec![],
            message: None,
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        let result = handler.handle_link_request(tenant_id, "did:web:local", &wire(&msg), &MockCallbacks).await;
        assert!(result.is_err());
        match result.unwrap_err() {
            InboundError::Conflict(_) => {}
            other => panic!("expected Conflict, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn handle_link_revoke_revokes_link_and_sessions() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let peer_did = "did:web:peer.example.com:collective:test";
        let link = make_active_link(tenant_id, peer_did);
        store.create_link(link.clone()).await.unwrap();

        let session = make_session_for_link(&link);
        store.create_session_if_missing(session).await.unwrap();

        let handler = InboundHandler::new(store.clone(), test_config());

        let msg = LinkRevokeMessage {
            message_id: "msg-revoke".to_string(),
            collective_did: peer_did.to_string(),
            reason: Some("done".to_string()),
            permanent: true,
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now()),
        };

        handler.handle_link_revoke(tenant_id, "did:web:local", &wire(&msg), &MockCallbacks).await.unwrap();

        let link_after = store.get_link(link.id).await.unwrap().unwrap();
        assert_eq!(link_after.status, LinkStatus::Revoked);

        let sessions = store.list_sessions().await.unwrap();
        assert!(sessions.is_empty());
    }

    #[tokio::test]
    async fn handle_hello_rejects_stale_timestamp() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let handler = InboundHandler::new(store, test_config());

        let hello = HelloMessage {
            collective_did: "did:web:peer".to_string(),
            federation_type: FederationType::Peer,
            offered_cidrs: vec![],
            capabilities: vec![],
            protocol_version: CFP_VERSION.to_string(),
            mesh_id: None,
            signature: "sig".to_string(),
            timestamp: clock::to_rfc3339(clock::now() - clock::Duration::seconds(600)),
        };

        let result = handler
            .handle_hello(tenant_id, "did:web:local", &wire(&hello), &MockCallbacks)
            .await;
        assert!(result.is_err());
        match result.unwrap_err() {
            InboundError::BadRequest(msg) => {
                assert!(msg.contains("timestamp"));
            }
            other => panic!("expected BadRequest, got {:?}", other),
        }
    }

    /// Callbacks whose signature check always fails.
    struct RejectingCallbacks;

    #[async_trait]
    impl HandshakeCallbacks for RejectingCallbacks {
        async fn sign(&self, _payload: &str) -> Result<String, CoordError> {
            Ok("sig".to_string())
        }
        async fn verify_signature(&self, _: &str, _: &str, _: &str) -> Result<bool, CoordError> {
            Ok(false)
        }
        async fn evaluate_policy(&self, _: &str, _: &FederationType) -> Result<bool, CoordError> {
            Ok(true)
        }
        fn get_local_routes(&self) -> Vec<RouteAnnouncement> {
            vec![]
        }
    }

    #[tokio::test]
    async fn keepalive_without_signature_is_rejected() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let link = make_active_link(tenant_id, "did:web:peer");
        store.create_link(link.clone()).await.unwrap();
        store
            .create_session_if_missing(make_session_for_link(&link))
            .await
            .unwrap();
        let handler = InboundHandler::new(store, test_config());

        let keepalive = KeepaliveMessage {
            session_id: "cfp-test-sess".to_string(),
            sequence_number: 1,
            timestamp: clock::to_rfc3339(clock::now()),
            signature: None,
        };
        match handler.handle_keepalive(tenant_id, "did:web:local", &wire(&keepalive), &MockCallbacks).await {
            Err(InboundError::Forbidden(_)) => {}
            other => panic!("expected Forbidden, got {other:?}"),
        }
    }

    fn link_request(id: &str, ts: String) -> LinkRequestMessage {
        LinkRequestMessage {
            message_id: id.to_string(),
            collective_did: "did:web:requester".to_string(),
            broker_url: "https://93.184.216.34".to_string(),
            collective_name: "Requester".to_string(),
            federation_type: FederationType::Peer,
            offered_cidrs: vec!["10.2.0.0/24".to_string()],
            capabilities: vec![],
            message: None,
            signature: "sig".to_string(),
            timestamp: ts,
        }
    }

    #[tokio::test]
    async fn forged_messages_do_not_burn_replay_keys_or_rate_budget() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let handler = InboundHandler::new(store.clone(), test_config());
        let ts = clock::to_rfc3339(clock::now());

        // More forged copies than the per-DID budget, all with the real id.
        for _ in 0..(RATE_LIMIT_MAX_HITS + 5) {
            let r = handler
                .handle_link_request(tenant_id, "did:web:local", &wire(&link_request("m-1", ts.clone())), &RejectingCallbacks)
                .await;
            assert!(matches!(r, Err(InboundError::Forbidden(_))), "{r:?}");
        }
        // The genuine message still goes through...
        handler
            .handle_link_request(tenant_id, "did:web:local", &wire(&link_request("m-1", ts.clone())), &MockCallbacks)
            .await
            .unwrap();
        // ...exactly once.
        let r = handler
            .handle_link_request(tenant_id, "did:web:local", &wire(&link_request("m-1", ts)), &MockCallbacks)
            .await;
        assert!(matches!(r, Err(InboundError::Conflict(_))), "{r:?}");
    }

    #[tokio::test]
    async fn link_request_rejects_default_route_and_private_broker() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let handler = InboundHandler::new(store, test_config());

        let mut msg = link_request("m-2", clock::to_rfc3339(clock::now()));
        msg.offered_cidrs = vec!["0.0.0.0/0".into()];
        assert!(matches!(
            handler.handle_link_request(tenant_id, "did:web:local", &wire(&msg), &MockCallbacks).await,
            Err(InboundError::BadRequest(_))
        ));

        let mut msg = link_request("m-3", clock::to_rfc3339(clock::now()));
        msg.broker_url = "https://169.254.169.254".into();
        assert!(matches!(
            handler.handle_link_request(tenant_id, "did:web:local", &wire(&msg), &MockCallbacks).await,
            Err(InboundError::BadRequest(_))
        ));
    }

    fn pending_outgoing(tenant_id: TenantId, peer: &str) -> FederationLink {
        let mut link = make_active_link(tenant_id, peer);
        link.direction = LinkDirection::Outgoing;
        link.status = LinkStatus::Pending;
        link.peer_cidrs = vec![];
        link
    }

    fn link_accept(cidrs: &[&str]) -> LinkAcceptMessage {
        LinkAcceptMessage {
            message_id: format!("acc-{}", cidrs.join(",")),
            in_response_to: "m-1".into(),
            collective_did: "did:web:acceptor".into(),
            broker_url: "https://93.184.216.34".into(),
            collective_name: "Acceptor".into(),
            accepted_cidrs: cidrs.iter().map(|c| c.to_string()).collect(),
            signature: "sig".into(),
            timestamp: clock::to_rfc3339(clock::now()),
        }
    }

    #[tokio::test]
    async fn link_accept_validates_accepted_cidrs() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let link = pending_outgoing(tenant_id, "did:web:acceptor");
        store.create_link(link.clone()).await.unwrap();
        // Another active link already imports 10.9.0.0/16.
        let mut other = make_active_link(tenant_id, "did:web:other");
        other.peer_cidrs = vec!["10.9.0.0/16".into()];
        store.create_link(other).await.unwrap();
        let handler = InboundHandler::new(store.clone(), test_config());

        for bad in [&["0.0.0.0/0"][..], &["::/0"], &["not-a-cidr"], &["10.0.0.0/16"], &["10.9.1.0/24"]] {
            let r = handler
                .handle_link_accept(tenant_id, "did:web:local", &wire(&link_accept(bad)), &MockCallbacks)
                .await;
            assert!(matches!(r, Err(InboundError::BadRequest(_))), "{bad:?}: {r:?}");
        }
        let still = store.get_link(link.id).await.unwrap().unwrap();
        assert_eq!(still.status, LinkStatus::Pending);

        handler
            .handle_link_accept(tenant_id, "did:web:local", &wire(&link_accept(&["10.5.0.0/24"])), &MockCallbacks)
            .await
            .unwrap();
        let active = store.get_link(link.id).await.unwrap().unwrap();
        assert_eq!(active.status, LinkStatus::Active);
        assert_eq!(active.peer_cidrs, vec!["10.5.0.0/24".to_string()]);
    }

    /// Checks signatures against one sender key.
    struct KeyCallbacks(ed25519_dalek::VerifyingKey);

    #[async_trait]
    impl HandshakeCallbacks for KeyCallbacks {
        async fn sign(&self, _payload: &str) -> Result<String, CoordError> {
            Ok("sig".to_string())
        }
        async fn verify_signature(&self, _: &str, payload: &str, sig: &str) -> Result<bool, CoordError> {
            Ok(crate::signing::verify_detached(&self.0, payload, sig))
        }
        async fn evaluate_policy(&self, _: &str, _: &FederationType) -> Result<bool, CoordError> {
            Ok(true)
        }
        fn get_local_routes(&self) -> Vec<RouteAnnouncement> {
            vec![]
        }
    }

    #[tokio::test]
    async fn link_revoke_for_one_recipient_is_refused_at_another() {
        let sender = "did:web:sender";
        let key = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
        let callbacks = KeyCallbacks(key.verifying_key());

        let store = Arc::new(FederationMemoryStore::new());
        let (tenant_b, tenant_c) = (TenantId::generate(), TenantId::generate());
        store.create_link(make_active_link(tenant_b, sender)).await.unwrap();
        store.create_link(make_active_link(tenant_c, sender)).await.unwrap();
        let handler = InboundHandler::new(store.clone(), test_config());

        let mut msg = LinkRevokeMessage {
            message_id: "m-revoke".into(),
            collective_did: sender.into(),
            reason: None,
            permanent: true,
            signature: String::new(),
            timestamp: clock::to_rfc3339(clock::now()),
        };
        msg.signature = crate::signing::sign_detached(
            &key,
            &crate::auth::message_signing_payload(&msg, "did:web:b").unwrap(),
        );

        let replayed = handler
            .handle_link_revoke(tenant_c, "did:web:c", &wire(&msg), &callbacks)
            .await;
        assert!(matches!(replayed, Err(InboundError::Forbidden(_))), "{replayed:?}");
        assert!(store.find_active_link(tenant_c, sender).await.unwrap().is_some());

        handler
            .handle_link_revoke(tenant_b, "did:web:b", &wire(&msg), &callbacks)
            .await
            .unwrap();
        assert!(store.find_active_link(tenant_b, sender).await.unwrap().is_none());
        assert!(store.find_active_link(tenant_c, sender).await.unwrap().is_some());
    }
    /// A LINK_REVOKE from `SENDER` as JSON, signed for `audience` after `edit` changes it.
    fn signed_link_revoke(key: &ed25519_dalek::SigningKey, audience: &str, edit: impl FnOnce(&mut Value)) -> Value {
        let mut msg = serde_json::json!({
            "type": "LINK_REVOKE",
            "messageId": hex::encode(rand::random::<[u8; 8]>()),
            "collectiveDid": SENDER,
            "permanent": true,
            "timestamp": clock::to_rfc3339(clock::now()),
        });
        edit(&mut msg);
        msg["signature"] = crate::signing::sign_detached(key, &signed_payload(&msg, audience).unwrap()).into();
        msg
    }

    const SENDER: &str = "did:web:sender";

    async fn revoke_fixture() -> (ed25519_dalek::SigningKey, KeyCallbacks, Arc<FederationMemoryStore>, TenantId, InboundHandler<FederationMemoryStore>) {
        let key = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
        let callbacks = KeyCallbacks(key.verifying_key());
        let store = Arc::new(FederationMemoryStore::new());
        let tenant = TenantId::generate();
        store.create_link(make_active_link(tenant, SENDER)).await.unwrap();
        let handler = InboundHandler::new(store.clone(), test_config());
        (key, callbacks, store, tenant, handler)
    }

    #[tokio::test]
    async fn a_member_added_after_signing_is_refused() {
        let (key, callbacks, store, tenant, handler) = revoke_fixture().await;
        let signed = signed_link_revoke(&key, "did:web:b", |_| {});

        // Members this crate does not model, and one it does.
        for (member, value) in [("extra", Value::from("x")), ("scope", serde_json::json!({ "all": true })), ("reason", Value::from("added"))] {
            let mut tampered = signed.clone();
            tampered[member] = value;
            let refused = handler.handle_link_revoke(tenant, "did:web:b", &tampered, &callbacks).await;
            assert!(matches!(refused, Err(InboundError::Forbidden(_))), "{member}: {refused:?}");
        }
        assert!(store.find_active_link(tenant, SENDER).await.unwrap().is_some());

        // The refusals recorded nothing: the message as signed still passes.
        handler.handle_link_revoke(tenant, "did:web:b", &signed, &callbacks).await.unwrap();
        assert!(store.find_active_link(tenant, SENDER).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_signed_unknown_member_is_accepted() {
        let (key, callbacks, store, tenant, handler) = revoke_fixture().await;
        let msg = signed_link_revoke(&key, "did:web:b", |m| m["futureMember"] = serde_json::json!([1, "two"]));
        handler.handle_link_revoke(tenant, "did:web:b", &msg, &callbacks).await.unwrap();
        assert!(store.find_active_link(tenant, SENDER).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_wire_aud_member_is_refused() {
        let (key, callbacks, store, tenant, handler) = revoke_fixture().await;

        // Added after signing: the signature itself is valid for this recipient.
        let mut msg = signed_link_revoke(&key, "did:web:b", |_| {});
        msg["aud"] = "did:web:b".into();
        let refused = handler.handle_link_revoke(tenant, "did:web:b", &msg, &callbacks).await;
        assert!(matches!(refused, Err(InboundError::Forbidden(_))), "{refused:?}");

        // Signed with `aud` as an ordinary member: the bytes equal a correct payload, and it is still refused.
        let mut msg = serde_json::json!({
            "type": "LINK_REVOKE",
            "messageId": "m-aud",
            "collectiveDid": SENDER,
            "permanent": true,
            "timestamp": clock::to_rfc3339(clock::now()),
            "aud": "did:web:b",
        });
        msg["signature"] = crate::signing::sign_detached(&key, &crate::canonical::canonicalize(&msg).unwrap()).into();
        let refused = handler.handle_link_revoke(tenant, "did:web:b", &msg, &callbacks).await;
        assert!(matches!(refused, Err(InboundError::Forbidden(_))), "{refused:?}");
        assert!(store.find_active_link(tenant, SENDER).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn the_type_member_must_name_the_endpoint() {
        let (key, callbacks, store, tenant, handler) = revoke_fixture().await;

        // A signed LINK_REJECT has every member a LINK_REVOKE needs here.
        let reject = signed_link_revoke(&key, "did:web:b", |m| m["type"] = "LINK_REJECT".into());
        let refused = handler.handle_link_revoke(tenant, "did:web:b", &reject, &callbacks).await;
        assert!(matches!(refused, Err(InboundError::BadRequest(_))), "{refused:?}");

        let untyped = signed_link_revoke(&key, "did:web:b", |m| { m.as_object_mut().unwrap().remove("type"); });
        let refused = handler.handle_link_revoke(tenant, "did:web:b", &untyped, &callbacks).await;
        assert!(matches!(refused, Err(InboundError::BadRequest(_))), "{refused:?}");
        assert!(store.find_active_link(tenant, SENDER).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn an_unsigned_keepalive_is_refused() {
        let store = Arc::new(FederationMemoryStore::new());
        let tenant_id = TenantId::generate();
        let link = make_active_link(tenant_id, "did:web:peer");
        store.create_link(link.clone()).await.unwrap();
        store.create_session_if_missing(make_session_for_link(&link)).await.unwrap();
        let handler = InboundHandler::new(store, test_config());

        for signature in [None, Some(Value::from("")), Some(Value::Null)] {
            let mut keepalive = serde_json::json!({
                "type": "KEEPALIVE",
                "sessionId": "cfp-test-sess",
                "sequenceNumber": 1,
                "timestamp": clock::to_rfc3339(clock::now()),
            });
            if let Some(signature) = signature {
                keepalive["signature"] = signature;
            }
            let refused = handler.handle_keepalive(tenant_id, "did:web:local", &keepalive, &MockCallbacks).await;
            assert!(matches!(refused, Err(InboundError::Forbidden(_))), "{refused:?}");
        }
    }

    #[tokio::test]
    async fn hello_and_commit_with_unmodelled_signed_members_complete_the_handshake() {
        let key = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
        let callbacks = KeyCallbacks(key.verifying_key());
        let store = Arc::new(FederationMemoryStore::new());
        let tenant = TenantId::generate();
        let link = make_active_link(tenant, SENDER);
        store.create_link(link.clone()).await.unwrap();
        let mut session = make_session_for_link(&link);
        session.status = BrokerSessionStatus::Connecting;
        session.cfp_session_id = None;
        store.create_session_if_missing(session).await.unwrap();
        let handler = InboundHandler::new(store.clone(), test_config());
        let local = "did:web:local";
        let sign = |mut msg: Value| {
            msg["signature"] = crate::signing::sign_detached(&key, &signed_payload(&msg, local).unwrap()).into();
            msg
        };

        let hello = sign(serde_json::json!({
            "type": "HELLO",
            "collectiveDid": SENDER,
            "federationType": "peer",
            "offeredCidrs": ["10.1.0.0/24"],
            "capabilities": ["route-exchange"],
            "protocolVersion": CFP_VERSION,
            "futureMember": { "a": 1 },
            "timestamp": clock::to_rfc3339(clock::now()),
        }));
        let mut tampered = hello.clone();
        tampered["futureMember"] = serde_json::json!({ "a": 2 });
        let refused = handler.handle_hello(tenant, local, &tampered, &callbacks).await;
        assert!(matches!(refused, Err(InboundError::Forbidden(_))), "{refused:?}");
        let challenge = handler.handle_hello(tenant, local, &hello, &callbacks).await.unwrap();

        let commit = sign(serde_json::json!({
            "type": "COMMIT",
            "collectiveDid": SENDER,
            "challengeNonce": challenge.nonce,
            "challengeSignature": crate::signing::sign_detached(
                &key,
                &crate::auth::challenge_response_payload(&challenge.nonce, SENDER, local),
            ),
            "initialRoutes": [],
            "futureMember": true,
            "timestamp": clock::to_rfc3339(clock::now()),
        }));
        handler.handle_commit(tenant, local, &commit, &callbacks).await.unwrap();
        assert_eq!(store.list_sessions().await.unwrap()[0].status, BrokerSessionStatus::Established);
    }
}
