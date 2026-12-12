# ADR-0043: Red-team review of trust boundaries

**Status:** Accepted
**Date:** 2026-12-11
**Priority:** P1
**Depends On:** ADR-0029 (gateway), ADR-0030 (named HTTPS services), ADR-0035 (device lock), ADR-0039 (admission), ADR-0042 (handle resolution)

## Context

ADR-0042 closed one gap: a value from an unauthenticated source (DNS) was used
as identity. A review looked for the same class of fault in the other trust
boundaries: a value that one party can set, and that another party reads as
proof. This ADR records each finding, the decision, and the risks that stay.

## Decision

### Gateway identity headers

A web service reads `X-Tailnet-User` to know the caller.

- **Direct access.** A tailnet peer could connect to the port of the service and
  send the header itself. A post with `web: true` now adds no direct rule: only
  the gateway reaches the port. The reach list marks such a service with
  `gateway: true`. The service must accept connections from the gateway address
  only; the dashboard shows that address (`gatewayAddress` in `/boards/mine`).
- **Upgrade smuggling.** The gateway passed each `Upgrade` request as a raw
  tunnel. An `h2c` upgrade then let the client send requests that the gateway
  did not examine. The gateway now passes only `Upgrade: websocket`. Other
  upgrade requests are ordinary requests, and `HTTP2-Settings` is a hop header.
- **Handles are not stable.** A handle can move to another account. The gateway
  now also sends `X-Tailnet-User-Did`. A service that makes access decisions
  must use the DID.

### Stored handles

`users.handle` fed the header, approval screens and invitations, but it was
written at sign-in only, and two accounts could hold the same handle.

- A unique index on `lower(handle)` (migration `0046`). The account that
  verifies a handle takes it; the account that held it before shows its DID.
- The monitor checks stored handles again after 24 hours (5 accounts for each
  run). A handle that does not verify for 7 days is replaced by the DID.
- The Tailscale display name is `"<name> (<handle>)"`. A display name that
  looks like another person's handle no longer stands alone.

### Coordinator registration and relay

- A node key identifies one machine. Registration refuses a node key that
  another machine holds, and a map request must use the registered key. Before,
  a member could register a second machine with the node key of a peer and
  receive that peer's packets from the relay.
- The relay closes the older connection when a key connects again, and limits
  the connections from one client address (IPv6: one /64).
- A disco key that another device of the tenant uses is ignored.
- The gateway does not count as an open device. In member mode, an open device
  no longer accepts the gateway as a peer source.
- Open devices get a filter with the addresses of the open peers as sources,
  not `*`.
- The per-address sign-in limit counts an IPv6 /64 as one client.

### Client address

`X-Forwarded-For` decides rate limits and the device sign-in network check.
`TRUST_PROXY` and `COORD_TRUSTED_PROXIES` now hold the addresses of Caddy, not
a hop count or a subnet. Caddy has a fixed address on the edge network
(`CADDY_EDGE_IP`). Another container on those networks cannot forge the
client address.

### Device sign-in

A person can be sent a real approval link for a sign-in that an attacker
started. The approval screen now compares the address of the device with the
address of the approver (IPv4 equal, IPv6 same /64). When they differ, the
approver must confirm one more statement.

### Smaller changes

- Webhooks: port 443 only, coarse error text (the test endpoint was a port
  scanner), a delivery id that the signature covers.
- Recovery codes: 20 characters, stored as HMAC with a key from
  `SESSION_SECRET`. Old codes stay valid.
- Collective keys: `v2:` ciphertext bound to the tenant. With an encryption
  key set, the service refuses a plaintext or old key. One start with
  `COLLECTIVE_KEY_UPGRADE=1` stores the old keys again in the new form.
- `/credentials/verify` answers `valid: false` for an issuer that this
  instance does not host.
- DID documents: the `id` must match, the signing key comes from
  `assertionMethod` or `authentication` only.
- The service-auth replay cache is keyed on issuer and token id (migration
  `0047`).
- MCP: the operator scope is offered only to the Claude redirect hosts and
  loopback clients.
- Production refuses to start without `PUBLIC_URL`.
- Federation: each CFP signature covers the DID of its audience. A message for
  one collective does not verify for another. The Rust peer HTTP client
  (`peer_http_client`) follows no redirect, uses no proxy, and connects to
  public addresses only, checked when it connects.

### Deployment

- `scripts/backup.sh` writes with mode 600 and copies an allow-list of files.
- Images: Alpine 3.24 for the coordinator, `cargo build --locked`.
- Caddy runs with no capabilities except `NET_BIND_SERVICE`, a read-only root
  file system and `no-new-privileges`.
- Deploy scripts pass secrets in the environment, not in arguments, and create
  secret files with mode 600.
- A weekly workflow checks that the resolver image validates DNSSEC with the
  current root key.

## Security review (2026-12-11)

Two independent reviews read the changes of this ADR and of ADR-0041. They
found no fault of high severity. These faults are fixed:

- The open filter narrowed only the source `*`. A policy with a wide prefix
  (`100.64.0.0/10`) still let in the gateway and devices that only a rule
  links. Each rule now keeps only the sources that are open devices.
- The gateway of a child tenant counted as an open device.
- A private service (ADR-0041) kept its rule and name when the machine got a
  new owner. The coordinator now checks the owner of the device.
- The private service domain can no longer be the service domain, or a name
  under the base domain.
- `/credentials/verify` answered `valid: true` for an issuer that anyone can
  make.
- The Kubernetes relay had no `COORD_TRUSTED_PROXIES`, so the new connection
  limit counted all clients as one address.
- `scripts/service-ca`: arguments with a line break are refused, and the CA
  permits no IP address names.
- Rust inbound federation verified a copy of the message that kept only the
  known members. It now verifies the bytes it received, refuses a sent `aud`
  member, and reads the message only after the signature is good.

These gaps from the first report are closed too:

- A freed node key stays with its last machine. The store records each node
  key that a removed or rotated machine held (`coord_retired_node_keys`,
  written by database triggers), and registration refuses that key from
  another machine. Rows older than 400 days are removed.
- The store refuses a second row with the same node key (a unique index,
  coordinator migrations 020 for PostgreSQL and 017 for SQLite). The migration
  removes duplicate rows and keeps the oldest machine of each key.
- The Rust handshake verifies a signed reply (CHALLENGE, ESTABLISHED) over the
  JSON as received, for our own DID as the audience, and then parses it.
- Old collective key forms are refused unless the operator marks one start
  for the upgrade (`COLLECTIVE_KEY_UPGRADE=1`).
- A device-mode service can require a client certificate
  (`scripts/service-ca client`). It then refuses a node that the coordinator
  adds to the tailnet.

## Accepted risks

- **The relay database role** can still write its own DERP region and send
  notifications. The relay registers itself; this is inherent in ADR-0027.
- **Gateway endpoint offers** (region, address) are not validated against the
  relay. A wrong offer makes the path slower, not readable.
- **An auth key is used up before the owner-lock check.** A refused
  registration costs the key. This is kept: a key that a locked owner did not
  use on their own machine is possibly stolen, and it must not work again.
- **Caddy admin traffic** uses the same network as the app. The admin listener
  has a fixed address and only the app is on that network.
- **The DNS provider token** can edit the whole zone when the provider has no
  narrower scope. The deploy guides tell the operator to restrict it.
- **Commits are not signed.** This is the choice of the repository owner.
- **`npm audit` is not a CI gate.** The known advisories are in packages that
  the @atproto libraries pin.

## Consequences

- A web service is reachable only at its HTTPS name. A client that used the
  tailnet address and port of a `web: true` service must change to the name.
- An operator with a custom `EDGE_SUBNET` must set `CADDY_EDGE_IP` to an
  address in it.
- A webhook on a port other than 443 stops; move it to 443.
- New recovery codes have a new format. Stored codes continue to work.
- Federation messages from a version before this ADR do not verify. Federation
  is off, and no peer exists.
