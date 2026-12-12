use coord_proto::map::{DnsConfig, DnsExtraRecord, DnsResolver};

/// Suffix of device names without a tenant DNS configuration.
pub const LEGACY_DEVICE_SUFFIX: &str = "mesh.local";

/// Device FQDN: `<label>.<tailnet>.<base_domain>.` with tenant DNS, else `<label>.mesh.local.`.
pub fn device_fqdn(label: &str, dns: &coord_core::TenantDns) -> String {
    match dns.device_suffix() {
        Some(suffix) => format!("{label}.{suffix}."),
        None => format!("{label}.{LEGACY_DEVICE_SUFFIX}."),
    }
}

/// The DNS configuration one device receives (ADR-0028).
/// The split-DNS route needs upstreams. Without them, clients answer NXDOMAIN for every unrecorded name.
/// HTTPS service names are under `service_domain` when it is set (ADR-0038).
/// A private service (ADR-0041) is under `private_domain` and resolves to its device. Without that domain it has no name.
#[allow(clippy::too_many_arguments)]
pub fn dns_view(
    self_id: i64,
    self_owner: Option<&str>,
    self_ip: &str,
    visible_peers: &[coord_core::PeerInfo],
    dns: &coord_core::TenantDns,
    gateway: Option<i64>,
    service_domain: Option<&str>,
    private_domain: Option<&str>,
) -> DnsConfig {
    let Some(base) = dns.base_domain.as_deref() else {
        return DnsConfig { resolvers: Some(vec![]), domains: Some(vec![]), routes: None, proxied: None, extra_records: None };
    };
    // Security: a private name is for the devices of its owner. A machine can get a new owner.
    let owned_by = |node: i64, owner: Option<&str>| -> bool {
        let current = if node == self_id { self_owner } else { visible_peers.iter().find(|p| p.node_id.as_i64() == node).and_then(|p| p.owner.as_deref()) };
        owner.is_some() && current == owner
    };
    // Under the base domain, a private name could take the name of a device.
    let private_domain = private_domain.filter(|d| *d != base && !d.ends_with(&format!(".{base}")) && Some(*d) != service_domain);
    let address_of = |node: i64| -> Option<String> {
        if node == self_id {
            return Some(self_ip.to_string());
        }
        let peer = visible_peers.iter().find(|p| p.node_id.as_i64() == node)?;
        Some(peer.addresses.first()?.split('/').next()?.to_string())
    };
    let records: Vec<DnsExtraRecord> = dns
        .records
        .iter()
        .filter(|r| r.visible_to(self_id, self_owner))
        // An HTTPS service resolves to the gateway. Every other name resolves to its device.
        .filter_map(|r| {
            if r.private && !owned_by(r.node, r.owner.as_deref()) {
                return None;
            }
            if r.private {
                // Security: never under the service domain. The gateway holds a certificate for those names.
                return Some(DnsExtraRecord { name: format!("{}.{}", r.name, private_domain?), value: address_of(r.node)? });
            }
            let node = match (r.port, gateway) {
                (Some(_), Some(gw)) => gw,
                _ => r.node,
            };
            let domain = if r.port.is_some() { service_domain.unwrap_or(base) } else { base };
            Some(DnsExtraRecord { name: format!("{}.{domain}", r.name), value: address_of(node)? })
        })
        .collect();
    // A device sends a lookup to its Tailscale resolver only for a domain in `domains` or `routes`.
    // Service names sit outside the tailnet suffix, so without a route the OS asks public DNS.
    // An empty resolver list makes the client authoritative: unknown service names get NXDOMAIN.
    let mut routes = std::collections::HashMap::new();
    if !dns.upstream.is_empty() {
        let resolvers = dns.upstream.iter().map(|addr| DnsResolver { addr: addr.clone() }).collect();
        routes.insert(base.to_string(), resolvers);
    }
    if let Some(domain) = service_domain.filter(|d| *d != base) {
        routes.entry(domain.to_string()).or_default();
    }
    if let Some(domain) = private_domain {
        routes.entry(domain.to_string()).or_default();
    }
    let routes = (!routes.is_empty()).then_some(routes);
    let suffix = dns.device_suffix();
    DnsConfig {
        resolvers: Some(vec![]),
        domains: Some(suffix.iter().cloned().collect()),
        routes,
        proxied: suffix.is_some().then_some(true),
        extra_records: (!records.is_empty()).then_some(records),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coord_core::{DnsRecord, TenantDns};

    fn dns(upstream: &[&str]) -> TenantDns {
        TenantDns {
            base_domain: Some("ts.example.com".into()),
            tailnet_label: Some("quiet-harbor".into()),
            upstream: upstream.iter().map(|s| s.to_string()).collect(),
            records: vec![DnsRecord { name: "app".into(), node: 1, owner: None, nodes: vec![], port: Some(8080), private: false }],
        }
    }

    #[test]
    fn service_domain_gets_an_authoritative_route() {
        let view = dns_view(1, None, "100.64.0.1", &[], &dns(&[]), Some(7), Some("svc.ts.example.com"), None);
        let routes = view.routes.expect("routes");
        assert_eq!(routes.get("svc.ts.example.com").map(Vec::len), Some(0));
        assert!(!routes.contains_key("ts.example.com"));
    }

    #[test]
    fn upstream_route_and_service_route_coexist() {
        let view = dns_view(1, None, "100.64.0.1", &[], &dns(&["9.9.9.9"]), Some(7), Some("svc.ts.example.com"), None);
        let routes = view.routes.expect("routes");
        assert_eq!(routes["ts.example.com"].len(), 1);
        assert_eq!(routes["svc.ts.example.com"].len(), 0);
    }

    fn private_dns() -> TenantDns {
        let mut d = dns(&[]);
        d.records.push(DnsRecord { name: "pilot".into(), node: 1, owner: Some("alice".into()), nodes: vec![], port: Some(8787), private: true });
        d
    }

    #[test]
    fn a_private_service_resolves_to_its_device_under_the_private_domain() {
        let view = dns_view(1, Some("alice"), "100.64.0.1", &[], &private_dns(), Some(7), Some("svc.ts.example.com"), Some("svc.internal"));
        let records = view.extra_records.unwrap();
        let pilot: Vec<_> = records.iter().filter(|r| r.name.starts_with("pilot.")).collect();
        assert_eq!(pilot.len(), 1);
        assert_eq!((pilot[0].name.as_str(), pilot[0].value.as_str()), ("pilot.svc.internal", "100.64.0.1"));
        assert!(view.routes.unwrap()["svc.internal"].is_empty(), "authoritative: unknown names get NXDOMAIN");
    }

    #[test]
    fn a_private_service_has_no_name_for_other_members_or_without_the_domain() {
        let other = dns_view(2, Some("bob"), "100.64.0.2", &[], &private_dns(), Some(7), Some("svc.ts.example.com"), Some("svc.internal"));
        assert!(other.extra_records.unwrap_or_default().iter().all(|r| !r.name.starts_with("pilot.")));
        let gateway = dns_view(7, None, "100.64.0.7", &[], &private_dns(), Some(7), Some("svc.ts.example.com"), Some("svc.internal"));
        assert!(gateway.extra_records.unwrap_or_default().iter().all(|r| !r.name.starts_with("pilot.")));
        let no_domain = dns_view(1, Some("alice"), "100.64.0.1", &[], &private_dns(), Some(7), Some("svc.ts.example.com"), None);
        assert!(no_domain.extra_records.unwrap_or_default().iter().all(|r| !r.name.starts_with("pilot.")));
    }

    #[test]
    fn a_private_service_has_no_name_on_a_device_with_another_owner_or_under_the_base_domain() {
        let mut moved = private_dns();
        moved.records[1].owner = Some("bob".into());
        let view = dns_view(1, Some("alice"), "100.64.0.1", &[], &moved, Some(7), Some("svc.ts.example.com"), Some("svc.internal"));
        assert!(view.extra_records.unwrap_or_default().iter().all(|r| !r.name.starts_with("pilot.")));
        for bad in ["ts.example.com", "quiet-harbor.ts.example.com", "svc.ts.example.com"] {
            let view = dns_view(1, Some("alice"), "100.64.0.1", &[], &private_dns(), Some(7), Some("svc.ts.example.com"), Some(bad));
            assert!(view.extra_records.unwrap_or_default().iter().all(|r| !r.name.starts_with("pilot.")), "{bad}");
        }
    }

    #[test]
    fn no_service_domain_means_no_route() {
        let view = dns_view(1, None, "100.64.0.1", &[], &dns(&[]), None, None, None);
        assert!(view.routes.is_none());
        let view = dns_view(1, None, "100.64.0.1", &[], &dns(&[]), None, Some("ts.example.com"), None);
        assert!(view.routes.is_none(), "the base domain must never get an empty route");
    }
}
