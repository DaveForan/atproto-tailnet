# ADR-0041: End-to-end HTTPS for named services

**Status:** Accepted (phase 1 built 2026-12-11)
**Date:** 2026-12-04
**Priority:** P2
**Depends On:** ADR-0028 (coordinator DNS), ADR-0030 (named services), ADR-0036 (device visibility), ADR-0038 (gateway certificate)
**Related:** ADR-0029 (gateway node), ADR-0031 (public exposure, declined), ADR-0035 (device-bound access), ADR-0039 (device admission)

## Context

A named HTTPS service (ADR-0030) goes through the gateway. The gateway ends
TLS with the wildcard certificate `*.<SERVICE_DOMAIN>` (ADR-0038), reads the
request, and sends it to the device over WireGuard.

Each hop is encrypted. The path is not end-to-end:

- The relay process sees every request and response in plaintext. That
  includes sign-in tokens, session cookies and page content.
- The operator of the server, the hosting provider, and anyone who reads the
  memory of the relay process have the same view.

Some services carry data that the member does not want the coordinator to
read. An example is `local-pilot`: it shows source code, and it accepts
commands that run on the member's machine.

A direct path exists today. A member's devices reach each other on every port
(member view, ADR-0036), so `http://<device address>:<port>` works without the
gateway. WireGuard then runs from device to device, and the relay carries
ciphertext only. This path is plain HTTP. Browsers refuse push notifications,
the microphone, service workers and app install on a plain-HTTP origin. It is
not a full replacement.

The member needs a choice for each service: the convenience of the gateway, or
a path that the coordinator cannot read.

### What "cannot read" must include

The coordinator controls three things: tailnet DNS, the WireGuard keys that
devices receive, and public DNS for `BASE_DOMAIN`.

- With public DNS, it can get a publicly trusted certificate for any name
  under `BASE_DOMAIN`. The gateway already holds one for every name under
  `SERVICE_DOMAIN`.
- So a device certificate for `<name>.<SERVICE_DOMAIN>` is not sufficient. A
  coordinator that turns hostile can resolve the name to the gateway again and
  answer with the wildcard certificate. The browser shows no warning.

The design must hold when the coordinator is hostile, not only when it is
honest and curious.

## Decision

Add a second HTTPS mode for a named service. The member selects the mode for
each service post.

| Mode | Where TLS ends | Coordinator reads the traffic |
|------|----------------|-------------------------------|
| `gateway` (default, ADR-0030) | The gateway | Yes |
| `device` (this ADR) | The member's device | No |

### 1. Names in device mode

A device-mode name is `<name>.<PRIVATE_SERVICE_DOMAIN>`. The default is
`svc.internal`. `COORD_PRIVATE_SERVICE_DOMAIN` sets it.

- The domain must end in `.internal` or `.home.arpa`. These suffixes are
  reserved for private use. No public certificate authority issues for them.
  The coordinator refuses to start with any other value.
- The name resolves to the tailnet address of the device, not to the gateway.
- Each device gets an empty (authoritative) DNS route for the domain, as for
  the service domain (ADR-0028). Unknown names get NXDOMAIN.
- Visibility does not change. A device receives a record only when
  `DnsRecord::visible_to` allows it. A hidden name looks like a name that does
  not exist.

The URL is `https://<name>.<PRIVATE_SERVICE_DOMAIN>:<port>`. The port is the
port of the application. A service on port 443 has no port in its URL.

### 2. Certificates in device mode

The member is the certificate authority. The coordinator and the TS service
never hold a private key for a device-mode name, and never hold the CA key.

- The member creates a CA on one of their devices. The CA key stays on that
  device, mode `0600`.
- The CA certificate carries a name constraint: only names under
  `PRIVATE_SERVICE_DOMAIN` are permitted.
- The member issues one leaf certificate for each service name. The lifetime
  is 397 days at most.
- The member installs the CA certificate on each device that opens the
  service. The member does this by hand, and compares the fingerprint. The
  dashboard does not distribute the CA certificate: a hostile coordinator
  would distribute its own.
- The application, or a local reverse proxy on the device, ends TLS with the
  leaf certificate.
- There is no revocation list. A leaked leaf key is valid until the
  certificate expires. A leaked CA key needs a new CA on every device.

The repository supplies a helper (`scripts/service-ca`) with two commands:
create the CA, and issue a leaf for a name. It prints the expiry date. A
documentation page gives the install steps for macOS, Android, iOS, Windows
and Linux.

### 3. Access rules

A device-mode service gets one rule: the devices of the author reach the
service port of the device.

- In the member view this rule changes nothing. The devices of one owner
  already reach each other on all ports.
- A member who chose the open policy (ADR-0036) is under the ACL policy of
  the tailnet. That policy can block the port. The rule keeps the service
  reachable, as `service_rules` does for gateway mode.
- The gateway gets no rule to the port. It is not in the path, and
  `StoreServices::route` answers 404 for the name.

### 4. Phases

1. **Private board.** Device mode only on the private board. All viewers are
   the author's own devices, so the author installs their own CA on their own
   devices.
2. **Public board.** Each viewer must trust the CA of another member. That
   needs its own decision (see Open questions).
3. **Client certificates.** Optional mutual TLS from the same CA.

This ADR decides phase 1.

### 5. Changes

- **Schema.** `service_posts.tls_mode`: `gateway` (default) or `device`. It
  has meaning only when `web` is true. A migration adds the column.
- **API, MCP tool, dashboard.** A field `tlsMode` on create and update.
  `device` on the public board is refused (400) in phase 1. A change of mode
  is written to the audit log. The board shows the mode and the full URL with
  the port. The form states that the member must supply a certificate.
- **`compileDns`.** A device-mode post compiles to a record with
  `private: true` and the service port.
- **Coordinator.** `DnsRecord` gets `private: bool`. For such a record,
  `dns_view` uses the private service domain, resolves the name to the
  device, and adds the empty route. `service_rules` emits the rule of
  section 3 and no gateway rule. `StoreServices::route` answers 404.
  `/health` reports `private_service_domain`.
- **Tests.** The DNS view of an owner device, of another member's device and
  of the gateway. A gateway request for a device-mode name gets 404.
  `deviceReach` and `compileAccess` still agree.

### 6. Rollout

- `DnsRecord` refuses unknown fields. A coordinator without this change
  refuses a DNS push that contains `private`, and the whole push fails.
- Deploy the coordinator first. The TS service offers device mode only when
  `/health` reports `private_service_domain`, as it does for the gateway
  (`httpsServicesAvailable`).
- Do not roll the coordinator back while a device-mode post exists. An older
  coordinator cannot parse the stored DNS of that tailnet. It then uses an
  empty DNS configuration, and all service names of the tailnet disappear.
  Switch the posts to gateway mode first.

## Consequences

### What the coordinator can still do in device mode

- **See metadata.** Which devices talk, when, and how many bytes. It wrote
  the DNS records, so it knows the names.
- **Deny service.** It can drop packets or remove DNS records.
- **Misdirect.** It can resolve the name to another address or put itself in
  the WireGuard path. It then sees TLS ciphertext only. It cannot present a
  certificate that the browser accepts, so the member sees a certificate
  error.
- **Reach the port.** It can add a node to the tailnet and open the packet
  filter to the service port. It then connects as a client. Device admission
  (ADR-0039) does not stop this: the coordinator enforces admission. The
  application must do its own sign-in. Device mode protects the content of
  the member's traffic. It does not make the packet filter a defence against
  the coordinator.

### What the member gives up in device mode

- **Identity headers.** `X-Tailnet-User` and `X-Tailnet-Device` come from the
  gateway. An application that needs them must use gateway mode.
- **The gateway checks.** The gateway checks access on each request and again
  every 30 seconds on an open connection. In device mode only the packet
  filter decides. The Tailscale filter accepts each TCP packet that is not a
  SYN (`wgengine/filter`), so it checks only the start of a connection. An
  open connection stays open after access ends.
- **The short URL.** The URL has a port, unless the service listens on 443.
- **Zero setup.** The member creates a CA, issues a certificate, configures
  TLS on the device and installs the CA on each viewing device. A new device
  needs the CA before it can open the service.
- **Expiry warnings.** The coordinator is not in the path, so the dashboard
  cannot see the certificate. The member must renew it in time.
- **Other members.** They cannot open the service (phase 1).

### Other effects

- A change of mode changes the URL and the browser origin. Stored data of the
  origin (app install, push subscription, local storage) does not move. The
  member signs in again.
- One post has one mode. A member who wants both paths publishes two posts
  with two names.
- The CA key can sign for any name under the private service domain. A device
  that trusts the CA trusts every such name. A leaked CA key lets the holder
  impersonate the member's device-mode services to the member's devices, if
  the holder is also in the network path.
- Not every platform enforces a name constraint on a root certificate that
  the user installs. On such a platform the CA key can impersonate any site
  to that device. The member must protect the CA key as they protect a
  password manager.
- `svc.internal` can collide with a private zone on a local network. The
  operator can select another private-use domain.
- A device-mode service stays inside the tailnet, as every service does
  (ADR-0031 is declined).
- No change for existing services. `gateway` stays the default.

## Alternatives

1. **Plain HTTP on the device address.** It works today and is end-to-end at
   the WireGuard layer. Refused as the only answer: browsers switch off
   features on a non-HTTPS origin, and a hostile coordinator that enters the
   WireGuard path reads the traffic.
2. **Device certificate under `SERVICE_DOMAIN` from a private CA.** The name
   stays the same in both modes. Refused: the gateway's wildcard certificate
   is valid for the same name, so a hostile coordinator takes the path back
   without a warning.
3. **Publicly trusted certificate on the device.** The device runs ACME and
   the coordinator publishes only the DNS-01 record (the `tailscale cert`
   model; the coordinator has no `set-dns` endpoint today). No CA install on
   viewers, and it suits the public board. Not selected for phase 1: the
   coordinator controls the DNS zone and can get its own certificate for the
   name; each name goes into Certificate Transparency logs, which ADR-0030 and
   ADR-0038 refuse; support for service names (not device names) in stock
   clients is not confirmed.
4. **TLS passthrough at the gateway.** The gateway reads the TLS server name,
   checks the caller, and copies bytes to the device. It keeps the short URL
   and the access check for each connection. Not selected: the device needs
   its own certificate in any case, traffic still crosses the server, and the
   name problem of alternative 2 stays.
5. **Signed node keys (tailnet lock).** Devices sign each other's keys, so
   the coordinator cannot add a node or enter the WireGuard path. This closes
   the "reach the port" item above. It is a larger project and it does not
   replace TLS for browser features. Out of scope.

## Implementation notes (phase 1)

- Coordinator: `DnsRecord.private`, `DnsRecord::served_by_gateway`, `dns_view`
  (private domain), `service_rules` (owner rule, also without a gateway),
  `COORD_PRIVATE_SERVICE_DOMAIN`, `/health` field `private_service_domain`.
- A private record must have a port and an owner, and no device list. The
  coordinator refuses any other private record. Without an owner the name
  would be open to every device.
- The coordinator stores `private` only when it is true. Records of gateway
  services do not change.
- Phase 3 (client certificates) is built as a recipe: `scripts/service-ca
  client <device>` and the Caddy `client_auth` setting in the guide. A service
  that requires a client certificate refuses a node that the coordinator
  adds. A test with a real Caddy confirmed it: no certificate, a certificate
  of another CA, and the server certificate are all refused. The coordinator
  has no part in this.
- `scripts/e2e-device-https.sh` runs the full path with real Tailscale clients
  (Linux, kernel mode, in containers). It confirmed: the owner's device
  resolves the name to the device and opens the service; an unknown name
  does not exist; the device of another member gets no name, no peer and no
  connection; the service refuses a client without the client certificate.
  A userspace client that serves on `localhost` works too (the recipe of the
  guide). Not confirmed yet: macOS, iOS, Android, Windows, and browsers with
  DNS over HTTPS or Android Private DNS.

## Open questions

- **Names on real clients.** Does each stock client accept a DNS route and
  records for a private-use domain? Two settings send lookups past the
  Tailscale resolver, and the name then fails: DNS over HTTPS in the browser,
  and Private DNS on Android. Test both.
- **Public board.** A viewer must trust the author's CA. Which platforms
  enforce the name constraint on a user-installed root? Without enforcement,
  a member's CA can impersonate any site to its viewers. Alternative 3 can be
  the better answer there.
- **Client certificates.** Mutual TLS from the same CA would stop a node that
  the coordinator adds. Is the install effort acceptable on phones?
- **Helper location.** A script in this repository, or a subcommand of a
  future client tool (ADR-0024)?
- **Userspace clients.** A userspace `tailscaled` sends tailnet connections
  to `localhost`. Confirm the reverse-proxy recipe for that case.

## Follow-up

- A real-client test on macOS, Android and one userspace Linux device:
  resolve the name, open the service, confirm that the gateway is not in the
  path.
- Move `local-pilot` to device mode as the first service. It needs TLS on the
  device (in the application or a local proxy) and the new URL as its public
  origin.
- Update the deployment guide (`deploy/digitalocean/AGENT.md`) and the
  service instructions for agents with the new mode.
