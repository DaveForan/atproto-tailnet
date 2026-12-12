# ADR-0042: Handle resolution against forged DNS

**Status:** Accepted
**Date:** 2026-12-11
**Priority:** P1
**Depends On:** ADR-0003 (auth strategy), ADR-0025 (operators and invitations)

## Context

A handle resolves to a DID by one of three paths:

1. DNS: the TXT record `_atproto.<handle>`.
2. HTTPS: `https://<handle>/.well-known/atproto-did`.
3. The Bluesky public API (`com.atproto.identity.resolveHandle`), over HTTPS.

The service resolves handles for invitations, for tailnet creators, for the
display of handles, and for sign-in. An admin who invites `alice.example.com`
expects the invitation to go to Alice's DID.

The DNS path has no protection. The Droplet asks its provider's resolver over
plain UDP and accepts the answer. A forged answer (on-path attacker or cache
poisoning) maps the handle to the attacker's DID. The attacker then receives
the invitation. Sign-in itself is safe: accounts are keyed by DID, and the
OAuth server proves the DID.

DNSSEC validation refuses a forged answer only for a signed zone. Most handle
domains are not signed, for example every `*.bsky.social` handle. A rule that
requires DNSSEC breaks most handles.

## Decision

1. **Validating resolver.** The compose stack runs `resolver`: Unbound on
   Alpine (`deploy/resolver/`). It recurses from the root, so the provider's
   resolver is not in the path. It validates DNSSEC with the root trust
   anchors of the `dnssec-root` package. A bogus answer for a signed zone is
   SERVFAIL. Only the app reaches it, on the `dns` network. The app sends
   TXT lookups for handles there (`HANDLE_DNS_SERVERS`). Other lookups use
   Docker's resolver.
2. **A DNS answer needs a TLS confirmation.** `resolveHandleToDid` accepts a
   DID from DNS only when the Bluesky API or `.well-known` gives the same DID.
   Otherwise it refuses the handle and logs a warning. A DID from
   `.well-known` or the Bluesky API needs no confirmation: TLS protects it.
3. **One path.** The OAuth client uses `resolveHandleToDid` for sign-in too.

## Consequences

- A forged DNS answer cannot change who receives an invitation. The attacker
  must also forge a TLS-protected answer.
- A handle that exists only in DNS, and that the Bluesky API does not know
  yet, does not resolve. The admin invites by DID instead. The error says so.
- When the resolver is down, DNS lookups fail, and resolution continues on the
  TLS paths.
- The root trust anchors are in the image. A future root key rollover needs a
  rebuilt image. The KSK-2024 rollover (October 2026) broke validation in
  Alpine 3.21, which has only KSK-2017. The image uses Alpine 3.22.
- Deployments without compose (Kubernetes) leave `HANDLE_DNS_SERVERS` empty.
  They use the system resolver and keep the TLS confirmation.
