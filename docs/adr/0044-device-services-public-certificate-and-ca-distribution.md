# ADR-0044: Device services with a public certificate, CA distribution and expiry warnings

**Status:** Accepted
**Date:** 2026-12-12
**Priority:** P2
**Depends On:** ADR-0041 (end-to-end HTTPS), ADR-0038 (certificate scope), ADR-0030 (named HTTPS services), ADR-0043 (trust boundaries)

## Context

ADR-0041 phase 1 gave a member a service whose TLS ends on their own device.
Use of the first such service (`pilot`) showed three gaps:

1. **Setup on each viewer.** A viewer must install the CA of the member by
   hand. There is no place to get that file. A member wants an end-to-end
   service with no setup on the viewer.
2. **No place for the CA.** The CA certificate is public data, but the member
   had to carry it to each device.
3. **Silent expiry.** A certificate is valid for 397 days at most. Nothing
   warns before the service stops.

A named service has three possible certificate holders. The holder of the
private key reads the traffic.

| Mode | Key holder | Setup on a viewer | Can the server read the traffic? |
|---|---|---|---|
| `gateway` | The gateway (wildcard) | None | Yes |
| `device-public` (this ADR) | The device | None | Only by an attack that leaves a public record |
| `device` (ADR-0041) | The device, own CA | Install the CA once | No |

## Decision

### 1. Mode `device-public`

`service_posts.tls_mode` gets a third value, `device-public`. It has all the
rules of `device`: private board only, `web: true`, the owner's devices only,
the name resolves to the device, the gateway answers 404, and there are no
`X-Tailnet-*` headers. The differences:

- **Name.** `<name>.<DEVICE_SERVICE_DOMAIN>`. The operator selects a public
  domain (for example `dev.ts.example.com`). The mode is off while the value
  is empty. The domain must not be the service domain or a name under it: the
  gateway holds a wildcard certificate there.
- **Certificate.** A public certificate authority issues it (ACME, RFC 8555).
  The device makes the key and a signing request (CSR). The server runs the
  ACME order with that CSR and answers the HTTP-01 challenge. The server
  returns the certificate chain. The key never leaves the device.
- **Why the server runs ACME.** The device cannot answer the challenge: the
  public name must point to the server, because a tailnet address is not
  reachable from the internet. With a CSR, the device needs only `openssl` and
  `curl` (`scripts/service-cert`).
- **Why HTTP-01 and not DNS-01.** The app gets no DNS provider token. A token
  that edits the zone is a risk that ADR-0043 records; HTTP-01 does not make
  it larger.
- **Public DNS.** The operator adds one wildcard record,
  `*.<DEVICE_SERVICE_DOMAIN>` to the server. Caddy passes only
  `/.well-known/acme-challenge/*` of these names to the app, over HTTP. Inside
  a tailnet the coordinator answers the name with the address of the device.
- **One name in the instance.** A public name has one holder. A
  `device-public` name is unique across all tailnets (409 `name_taken`).
- **A released name stays held.** The holder of a certificate can use it until
  it ends. When a service with a certificate is removed, renamed or changes
  mode, only the same author in the same tailnet can take the name again
  before that end (`device_public_name_holds`).
- **Protected hosts.** The device service domain must not be equal to, or a
  parent of, the host of the app, the control URL or the relay. A name under
  such a host is permitted: the app host can be the registered domain itself. A
  member would get a certificate for that host. The coordinator refuses to
  start (`COORD_RESERVED_HOSTS`), the app turns the mode off, and the
  challenge path answers 404 on the app and control hosts. A tailnet cannot
  take the first label of the domain as its address.
- **Limits.** One order at a time for a service. In 24 hours: 3 requests for a
  service, 6 for a member, 10 for a tailnet. For the instance: 20 requests in
  one hour and 35 certificates in 7 days. The certificate authority has its
  own limits (Let's Encrypt: 50 certificates for a registered domain in a
  week). A process runs 2 orders at a time (503 `certificate_busy`).
- **No database connection during an order.** A claim row marks the order.
  A lock held across the network calls let one member use up the pool.
- **Each certificate is visible.** The author gets a notification for each
  one, so a stolen token or session does not issue in silence.

### 2. What `device-public` does not protect

This mode is weaker than `device`. The member must know this before they
select it, and the form says so.

- **The server can get its own certificate.** The server answers the
  challenge, so a hostile or compromised server can get a certificate for the
  name with its own key. It also controls the names and the peers of the
  tailnet, so it can then take the path. Each certificate is in the public
  Certificate Transparency logs: the attack is possible, but it leaves a
  permanent record. In `device` mode it is not possible.
- **The name is public.** ADR-0030 and ADR-0038 keep service names out of
  Certificate Transparency logs with a wildcard. This mode is the one
  exception: the name of each `device-public` service is in those logs. It is
  reachable only inside the tailnet. A member must not put a secret in the
  name.

Use `device` with a client certificate for a service that runs commands or
shows private data. Use `device-public` when no setup on the viewer is worth
more than protection from the server.

### 3. The CA of a member in the dashboard

A member can store the certificate of their own CA (`scripts/service-ca
init`). The dashboard shows its SHA-256 fingerprint and offers the file to the
member, on each of their devices. Only the member gets it.

- The server stores a CA certificate only when it is a CA with a **critical
  name constraint** that permits only names under the private service domain
  and excludes all IP addresses, and with an extended key usage of TLS server
  and client only. People install this file as a trusted root. A CA without
  these limits could sign for every site, or sign mail and code, so the
  dashboard never hands one out. `scripts/service-ca init` makes such a CA.
- **Not confirmed:** some platforms possibly ignore a name constraint on a
  root that the user installs (Android, for applications that do not use
  Chrome). There, the limit is only as good as the secrecy of the CA key.
- **The fingerprint is the check.** A hostile server could offer another CA.
  The member compares the fingerprint on the device with the one that
  `service-ca init` printed. The dashboard and the guide say so.
- A change needs step-up. Agent tokens cannot read or change it.

### 4. Expiry

- A service in `device` or `device-public` mode can have a recorded
  certificate: end date, fingerprint, issuer. `device-public` records it at
  issue. For `device`, the member gives the public certificate to the
  dashboard.
- The monitor notifies the author 21 days before the end, and again each 7
  days (`service_certificate_expiring`).
- On the device: `scripts/service-ca status` and `scripts/service-cert status`
  list the days that remain (exit status 3 when one is near its end).
  `service-cert request` renews only when fewer than 30 days remain, so a
  timer can run it each day.

## Consequences

- An operator who wants the mode sets `DEVICE_SERVICE_DOMAIN`, adds the
  wildcard DNS record, and can set `ACME_CONTACT_EMAIL`. Without the setting,
  nothing changes.
- Deploy the coordinator before the app, as for ADR-0041. Do not roll the
  coordinator back while a `device-public` service exists.
- The app now makes requests to the certificate authority.
- The server holds an ACME account key (encrypted in the database). A person
  who takes it can revoke the certificates of the instance, and can issue only
  with control of the challenge path.
- The public board is still not possible in either device mode (ADR-0041
  phase 2).

## Alternatives

1. **The device runs ACME, the server publishes a DNS-01 record** (the
   `tailscale cert` model, alternative 3 of ADR-0041). Not selected: the app
   would hold a token that edits the DNS zone, and each device needs an ACME
   client.
2. **TLS-ALPN-01.** The challenge arrives on port 443 of the public name, so
   Caddy would pass raw TLS for these names to the app. Not selected: more
   moving parts than HTTP-01, with the same trust.
3. **A private CA that the server runs for all members.** Refused: the server
   would hold a CA key that the devices trust. That is the gateway model again.
