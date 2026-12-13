# Status memo

Last updated: 2026-12-11. Code at `master` (red-team fixes of ADR-0043, on top of the handle-resolution hardening). CI was red from 2026-11-26 to 2026-12-11 only because `cargo audit` found new advisories; this update fixes them.

## Where we are

The single-instance product runs in production. Federation is off and deferred (ADR-0033).

Production (2026-12-13): all containers run `0bb992c`, deployed with `deploy/deploy.sh`. This includes ADR-0039 to ADR-0044. `DEVICE_SERVICE_DOMAIN=direct.ts.mesotechnics.cloud` is set, with the DNS record `*.direct.ts`. The coordinator reports `private_service_domain: svc.internal` and `device_service_domain: direct.ts.mesotechnics.cloud`. The device-mode service `pilot` (own CA, client certificates) answers through the production tailnet from the userspace Linux client.

Recent work, newest first:

- **Device services with a public certificate, CA in the dashboard, expiry warnings (ADR-0044). Deployed 2026-12-13.** New mode `device-public`: TLS ends on the device with a Let's Encrypt certificate, no setup on viewers; the device sends a signing request (`scripts/service-cert`) and the server runs ACME. On only when the operator sets `DEVICE_SERVICE_DOMAIN` and adds the DNS record `*.<that domain>`. A member can store their CA certificate in the dashboard and download it on each device. The dashboard records certificate end dates and warns 21 days before. A security review found 8 faults; all are fixed. Tested: real Tailscale clients (`scripts/e2e-device-https.sh`), a real ACME server (Pebble) through the production Caddy block. Not tested: the new dashboard screens in a browser, Let's Encrypt itself.
- **Red-team review of trust boundaries (ADR-0043).** Fixes for the same class of fault as ADR-0042: gateway identity headers (no direct access to web services, WebSocket upgrades only, `X-Tailnet-User-Did`), unique and rechecked handles, one machine for each node key, relay connection limits, pinned proxy addresses, a network check on device sign-in, and deployment hardening. The ADR lists the accepted risks.
- **Handle resolution against forged DNS (ADR-0042).** A DNS answer for a handle counts only when the Bluesky API or `.well-known` (both TLS) gives the same DID. New compose service `resolver` (Unbound, DNSSEC validation, recursion from the root) for handle TXT lookups. Sign-in uses the same resolver.
- **Dependency advisories.** snow 0.10.3, serde_json 1.0.157, url 2.5.9. RUSTSEC-2026-0620 (curve25519-dalek AVX-512) is ignored in `coordinator/.cargo/audit.toml`: it needs a nightly build, and we use X25519 only.
- **Relay and gateway stall fix (`cce8b1c`, deployed to the relay 2026-12-05).** Named services no longer stall under concurrent downloads: two-lane client queues in the relay, write and ping timeouts, Reno in the gateway.
- **End-to-end HTTPS for named services (ADR-0041, phase 1).** A web service on the private board can use the `device` mode: TLS ends on the member's device with a certificate from the member's own CA (`scripts/service-ca`), the name is `<name>.svc.internal`, and the relay carries ciphertext only. Optional client certificates stop a device that the coordinator adds. `scripts/e2e-device-https.sh` confirms it with real Linux clients; phones, macOS and browsers are not tested yet.
- **Headscale mode removed (ADR-0040).** The Rust coordinator is the only control plane.
- **Device admission (ADR-0039)** and **the dashboard in 8 pages.**
- Earlier: gateway certificate scope (ADR-0038), OWASP fixes, refactors, comment pass, ADR-0037.

## Deploy (DigitalOcean)

Follow `deploy/digitalocean/AGENT.md`. CLAUDE.md points Claude Code at it. Ask Claude Code: "Deploy this to DigitalOcean following CLAUDE.md."

You need:

- The domain. DNS records for `APP_DOMAIN`, `*.BASE_DOMAIN`, `DERP_DOMAIN` (new and required) and, optionally, `*.svc.BASE_DOMAIN`.
- `OPERATOR_DIDS=did:plc:rfrx5n26phualqc6x54n6myq` (`daveforan.bsky.social`).
- A DigitalOcean API token (scope it to DNS if possible) or the DigitalOcean MCP. Droplet steps still need SSH.
- `ATPROTO_PRIVATE_KEY`, generated on the Droplet (step 8 of the guide).
- A DigitalOcean Cloud Firewall: SSH from your IP only, 80, 443 TCP and UDP, 3478 UDP (STUN).

After the first start: sign in yourself before you share the URL, then connect Claude to `https://<APP_DOMAIN>/mcp`.

## Behaviour changes of the deploys (all applied 2026-12-12)

- Everyone is signed out once (old sessions have no start time).
- Boards are off by default. An admin must turn the board on before public posts work.
- Named HTTPS service addresses move to `<name>.svc.<BASE_DOMAIN>`.
- Compose runs two coordinator containers: `coordinator` (control) and `relay` (DERP, STUN, gateway).
- Next deploy (ADR-0039): devices that exist stay connected. Every device added after it waits: a device added with a key shows on Overview until its owner admits it. "Require device approval" becomes "Approvers also admit new devices". A member can turn off the approval of their own devices (Devices → Access) unless that setting is on. Unattended installs with a key need this one extra step.
- Next deploy: open mode no longer opens anybody's devices by itself. In an open tailnet, each member must choose the open policy for their own devices (Friends & sharing). Until then the devices of different members do not reach each other.
- Next deploy (ADR-0040): drizzle migration `0045_remove_headscale_mode.sql` runs. It is destructive for unused data only: it drops the tables `device_locks` and `device_approvals`, drops the columns `tenants.port`, `api_key`, `container_id`, `embedded_derp_enabled`, `hibernate_after_days`, `last_activity_at`, `ip_allocation`, `plan_name` and `auth_keys.hs_username`, and removes `lock_devices` from stored role permissions. Tailnets, members and devices that exist are not affected.
- Next deploy (ADR-0040): the service refuses to start without `COORDINATOR_URL` and `COORDINATOR_API_KEY` (`docker-compose.coordinator.yml` sets the URL and already requires the key). The `HEADSCALE_*` variables do nothing; remove them from `.env`. `HEADSCALE_NETWORK` is now `FEDERATION_RELAY_NETWORK` and matters only with federation on. API changes: no tenant start/stop, no `device-locks`, no `device-approvals`, no `PUT .../ip-config`, no hibernation setting.

- Next deploy (ADR-0042): a new `resolver` container and `dns` network start. A handle that exists only in DNS, and that the Bluesky API does not know, no longer resolves for invitations; invite by DID.
- Next deploy (ADR-0043, red-team fixes): a `web: true` service is reachable only at its HTTPS name, not at the tailnet address and port. The gateway adds `X-Tailnet-User-Did`; a service must accept connections from the gateway address only (shown on the Services page). Drizzle migrations `0046` (unique handles; of two accounts with one handle, the older shows its DID) and `0047` run. With a custom `EDGE_SUBNET`, set `CADDY_EDGE_IP` to an address in it. Webhooks work on port 443 only. New recovery codes have 20 characters; old codes stay valid. A device with a node key that another machine holds cannot register. The coordinator and relay images move to Alpine 3.24. The coordinator adds the table `coord_retired_node_keys` (migration `019`): a removed device keeps its node key, and another machine cannot register it. Coordinator migration `020` removes duplicate node-key rows, keeps the oldest row of each key, and adds a unique index on the node key. If `FEDERATION_KEY_ENCRYPTION_KEY` is set and the log reports collective keys in an old form, start the app one time with `COLLECTIVE_KEY_UPGRADE=1`, then remove it; until then credentials are not issued.

## Not yet tested live

- ADR-0044 in production: a certificate from Let's Encrypt, the new dashboard screens, the expiry notification.
- A real Bluesky sign-in in production.
- Device-mode HTTPS on macOS, iOS, Android and Windows, and in browsers with DNS over HTTPS or Private DNS. Linux clients pass (`scripts/e2e-device-https.sh`, and the userspace client in production).

## Next steps

1. **Live checks:** a real Bluesky sign-in (the deploy signed everyone out); admission with a real Tailscale client (a key-registered device waits on Overview); an invitation by handle (ADR-0042 path).
2. **Finish the move of `local-pilot`:** install the CA certificate and a client certificate on the phone and the MacBook, open `https://pilot.svc.internal:8788`, then remove the gateway post `local-pilot`.
3. Deploys: `DEPLOY_HOST=<ssh alias> sh deploy/deploy.sh`. SSH to the Droplet needs a temporary firewall rule for this machine's IP. Do not roll the coordinator back while a device-mode service exists.
4. Gateway direct paths (ADR-0029 phase 2): built, off unless `GATEWAY_UDP_LISTEN` is set. No real client has confirmed it. It needs one UDP port open.
5. Resume federation when a second collective needs access (resume criteria in ADR-0033).
6. Waiting on upstream: `crypto_box` on curve25519-dalek 5 (then drop the audit ignore); the @atproto packages still bundle zod 3.
7. Decided: no public exposure of services (ADR-0031 Declined).

## Working notes

- Local dev box quirks: `NODE_ENV=production` is set globally, so use `npm ci --include=dev`. Regenerate `package-lock.json` only with npm 10 in `node:22-alpine` (see CLAUDE.md), or the image build rejects it.
- Drizzle migrations 0018 and later are hand-written. Add the SQL file and the `_journal.json` entry by hand; `drizzle-kit generate` prompts interactively.
- Never edit applied coordinator migrations (`coordinator/migrations*`), even comments: sqlx checks their checksums.
- `cargo fmt` was never applied to the Rust code. Running it rewrites most files, so do it only as its own commit if you want it.
- On this machine, a cleanup removed Docker's unused build cache. The first image build here starts cold.
