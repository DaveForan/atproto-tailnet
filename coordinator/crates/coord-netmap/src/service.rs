use std::sync::Arc;

use coord_acl::AclEngine;
use coord_acl::PolicyEngine;

use coord_core::keys::{format_machine_key, format_node_key};
use coord_core::{MachineKey, TenantId};
use coord_core::clock;
use coord_proto::map::{DerpMap, FilterRule, MapNode, MapResponse, UserProfile};
use coord_store::Store;

use crate::{
    device_fqdn, dns_view, member_view, service_rules, user_id_for, DerpRegistry, GatewayRegistry, IdentityRegistry,
};

pub struct NetmapService {
    store: Arc<Store>,
    acl: Arc<PolicyEngine>,
    derp: Arc<DerpRegistry>,
    identity: Arc<IdentityRegistry>,
    gateways: Arc<GatewayRegistry>,
}

impl NetmapService {
    pub fn new(store: Arc<Store>, acl: Arc<PolicyEngine>, derp: Arc<DerpRegistry>) -> Self {
        Self::with_identity(store, acl, derp, Arc::new(IdentityRegistry::new()))
    }

    pub fn with_identity(
        store: Arc<Store>,
        acl: Arc<PolicyEngine>,
        derp: Arc<DerpRegistry>,
        identity: Arc<IdentityRegistry>,
    ) -> Self {
        Self { store, acl, derp, identity, gateways: Arc::new(GatewayRegistry::new()) }
    }

    /// Use this registry of gateway nodes (ADR-0029).
    pub fn with_gateways(mut self, gateways: Arc<GatewayRegistry>) -> Self {
        self.gateways = gateways;
        self
    }

    /// One profile per distinct owner (self first), for MapResponse.UserProfiles.
    fn profiles_for<'a>(
        &self,
        tenant: TenantId,
        owners: impl IntoIterator<Item = Option<&'a str>>,
    ) -> Vec<UserProfile> {
        let mut seen = std::collections::HashSet::new();
        owners
            .into_iter()
            .filter(|o| seen.insert(user_id_for(*o)))
            .map(|o| self.identity.profile(tenant, o))
            .collect()
    }

    pub async fn build_snapshot(
        &self,
        machine_key: &[u8; 32],
    ) -> Result<MapResponse, Box<dyn std::error::Error + Send + Sync>> {
        let node_id = self
            .store
            .get_node_by_machine_key(machine_key)
            .await
            .ok_or("node not registered")?;

        let detail = self
            .store
            .get_node_info(node_id)
            .await
            .ok_or("node info not found")?;

        let tenant_id = detail.tenant_id;
        let ipv4 = detail.ipv4;
        let (self_addresses, self_allowed, self_primary) = coord_core::node_route_sets(
            &ipv4.to_string(),
            &detail.attrs.advertised_routes,
            &detail.attrs.approved_routes,
        );

        let node_key_str = format_key_bytes(&detail.info.node_key);

        // Security: a device that waits for admission gets its own node and nothing else.
        // No peers, no names, and an empty filter that blocks all traffic.
        if detail.attrs.hold.is_held() {
            let label = node_label(&detail.info.hostname, node_id.as_i64());
            let owner = detail.attrs.owner.as_deref();
            return Ok(MapResponse {
                node: Some(MapNode {
                    id: node_id.as_i64(),
                    stable_id: detail.stable_id,
                    name: label.clone(),
                    user: user_id_for(owner),
                    key: node_key_str,
                    machine: format_machine_key(&MachineKey(*machine_key)),
                    disco_key: None,
                    addresses: self_addresses,
                    allowed_ips: vec![],
                    primary_routes: vec![],
                    endpoints: vec![],
                    derp: None,
                    home_derp: None,
                    hostinfo: minimal_hostinfo(&label),
                    online: Some(true),
                    last_seen: None,
                    machine_authorized: Some(false),
                    key_expiry: None,
                }),
                peers: None,
                peers_changed: None,
                peers_removed: None,
                derp_map: None,
                dns_config: None,
                packet_filter: Some(vec![]),
                domain: Some(self.identity.domain(tenant_id)),
                user_profiles: Some(self.profiles_for(tenant_id, std::iter::once(owner))),
                keep_alive: None,
                control_time: Some(clock::to_rfc3339(clock::now())),
            });
        }

        let dns = self.store.get_tenant_dns(tenant_id).await;
        let access = self.store.get_tenant_access(tenant_id).await;
        // Security: only the owner puts a device under the tenant's open policy (ADR-0036).
        // Every other device keeps the member view, whatever the tenant's mode is.
        let gateway = self.gateways.get(tenant_id);
        // Security: the gateway has no owner, but it is never an open device.
        // Its key is in the relay process (ADR-0038), so it gets only the service rules.
        // The gateway of a child tenant has the same key holder, so no gateway is open.
        let open = |id: i64, owner: Option<&str>| Some(id) != gateway && !self.gateways.is_gateway(id) && access.is_open_for(owner);
        let self_open = open(node_id.as_i64(), detail.attrs.owner.as_deref());
        let children = self.store.get_child_tenants(tenant_id).await;
        // The member view is tenant-scoped: child tenants' devices never show through it.
        let all_peers = if children.is_empty() || !self_open {
            self.store.get_peers(tenant_id, node_id).await
        } else {
            self.store.get_peers_with_children(tenant_id, node_id).await
        };
        // HTTPS services open only two paths: viewers to the gateway, and the gateway to the published port.
        // These rules hold in both modes, so an ACL policy cannot block a published service.
        let mut rules = access.rules.clone();
        let everyone: Vec<i64> = all_peers.iter().map(|p| p.node_id.as_i64()).chain([node_id.as_i64()]).filter(|id| Some(*id) != gateway).collect();
        let self_owner_now = detail.attrs.owner.as_deref();
        let owner_of = |id: i64| -> Option<&str> {
            if id == node_id.as_i64() {
                return self_owner_now;
            }
            all_peers.iter().find(|p| p.node_id.as_i64() == id)?.owner.as_deref()
        };
        rules.extend(service_rules(&dns, gateway, &everyone, &owner_of));
        let view = member_view(node_id.as_i64(), detail.attrs.owner.as_deref(), &ipv4.to_string(), &all_peers, &rules);
        let (peers, packet_filter): (Vec<coord_core::PeerInfo>, Vec<FilterRule>) = if self_open {
            // An open device sees the other open devices, and the devices that the rules link it to.
            let linked: std::collections::HashSet<i64> = view.peers.iter().map(|p| p.node_id.as_i64()).collect();
            let peers = all_peers
                .iter()
                .filter(|p| open(p.node_id.as_i64(), p.owner.as_deref()) || linked.contains(&p.node_id.as_i64()))
                .cloned()
                .collect();
            // The tenant's ACL policy, or allow-all, for open peers only. Then what the rules open.
            // A peer that a rule links gets the ports of that rule, not the open policy.
            let open_sources: Vec<String> = all_peers
                .iter()
                .filter(|p| open(p.node_id.as_i64(), p.owner.as_deref()))
                .flat_map(|p| p.allowed_ips.iter().filter(|ip| !is_default_route(ip)).cloned())
                .collect();
            let mut filter = open_sources_only(self.acl.filter_rules_for_node(tenant_id, node_id, &ipv4.to_string()), &open_sources);
            filter.extend(view.filter);
            (peers, filter)
        } else {
            // An empty list blocks everything.
            (view.peers.into_iter().cloned().collect(), view.filter)
        };
        let derp_map = self.derp.map_for(tenant_id);
        let default_region = derp_map.regions.keys().min().copied().unwrap_or(1);
        // Each device's reported home relay, when this map has it.
        // Peers send through the device's home relay, so relays need no inter-region link (ADR-0034).
        let mut ids: Vec<coord_core::NodeId> = peers.iter().map(|p| p.node_id).collect();
        ids.push(node_id);
        let reported = self.store.home_relays(&ids).await;
        let region_of = |id: coord_core::NodeId| home_region_for(reported.get(&id).copied(), &derp_map, default_region);
        let home_region = region_of(node_id);
        let peer_nodes: Vec<MapNode> = peers
            .iter()
            .map(|p| peer_info_to_map_node(p, region_of(p.node_id), &dns))
            .collect();
        let self_owner = detail.attrs.owner.as_deref();
        let user_profiles = self.profiles_for(
            tenant_id,
            std::iter::once(self_owner).chain(peers.iter().map(|p| p.owner.as_deref())),
        );
        let domain = self.identity.domain(tenant_id);

        let self_node = MapNode {
            id: node_id.as_i64(),
            stable_id: detail.stable_id,
            name: device_fqdn(&node_label(&detail.info.hostname, node_id.as_i64()), &dns),
            user: user_id_for(self_owner),
            key: node_key_str,
            machine: format_machine_key(&MachineKey(*machine_key)),
            disco_key: None,
            addresses: self_addresses,
            allowed_ips: self_allowed,
            primary_routes: self_primary,
            endpoints: vec![],
            derp: Some(format!("127.3.3.40:{}", home_region)),
            home_derp: Some(home_region),
            hostinfo: minimal_hostinfo(&node_label(&detail.info.hostname, node_id.as_i64())),
            online: Some(true),
            last_seen: None,
            machine_authorized: Some(true),
            key_expiry: None,
        };

        Ok(MapResponse {
            node: Some(self_node),
            peers: if peer_nodes.is_empty() {
                None
            } else {
                Some(peer_nodes)
            },
            peers_changed: None,
            peers_removed: None,
            derp_map: Some(derp_map),
            dns_config: Some(dns_view(node_id.as_i64(), self_owner, &ipv4.to_string(), &peers, &dns, gateway, self.gateways.service_domain(), self.gateways.private_service_domain(), self.gateways.device_service_domain())),
            packet_filter: Some(packet_filter),
            domain: Some(domain),
            user_profiles: Some(user_profiles),
            keep_alive: None,
            control_time: Some(clock::to_rfc3339(clock::now())),
        })
    }

}

/// Re-sanitise at render time as defence in depth, for admin renames and old rows.
/// A peer never receives a dotted name that spoofs another FQDN.
fn node_label(hostname: &str, node_id: i64) -> String {
    coord_core::sanitize::node_dns_label(hostname, node_id)
}

/// Tailscale clients dereference `Node.Hostinfo` unconditionally. A nil Hostinfo panics the LocalAPI.
fn minimal_hostinfo(hostname: &str) -> Option<coord_proto::register::Hostinfo> {
    Some(coord_proto::register::Hostinfo {
        hostname: Some(hostname.to_string()),
        os: None,
        ipn_version: None,
        backend_log_id: None,
        request_tags: None,
        routable_ips: None,
        net_info: None,
    })
}

fn format_key_bytes(key: &[u8]) -> String {
    if key.len() == 32 {
        let mut k = [0u8; 32];
        k.copy_from_slice(key);
        format_node_key(&k)
    } else {
        hex::encode(key)
    }
}

/// The home relay region to tell peers: the reported one if this map has it, else the default.
pub fn home_region_for(reported: Option<i32>, map: &DerpMap, default_region: i32) -> i32 {
    reported.filter(|r| map.regions.contains_key(r)).unwrap_or(default_region)
}

fn peer_info_to_map_node(p: &coord_core::PeerInfo, home_region: i32, dns: &coord_core::TenantDns) -> MapNode {
    let peer_key = format_key_bytes(&p.node_key);
    let machine_key_str = if p.machine_key.len() == 32 {
        format_machine_key(&MachineKey(p.machine_key.clone().try_into().unwrap()))
    } else {
        String::new()
    };
    let derp_region = home_region;

    MapNode {
        id: p.node_id.as_i64(),
        stable_id: format!("peer-{}", p.node_id.as_i64()),
        name: device_fqdn(&node_label(&p.hostname, p.node_id.as_i64()), dns),
        user: user_id_for(p.owner.as_deref()),
        key: peer_key,
        machine: machine_key_str,
        disco_key: p.disco_key.clone(),
        addresses: p.addresses.clone(),
        allowed_ips: p.allowed_ips.clone(),
        primary_routes: p.primary_routes.clone(),
        endpoints: p.endpoints.clone(),
        derp: Some(format!("127.3.3.40:{}", derp_region)),
        home_derp: Some(derp_region),
        hostinfo: minimal_hostinfo(&node_label(&p.hostname, p.node_id.as_i64())),
        online: Some(p.online),
        last_seen: p.last_seen.map(clock::to_rfc3339),
        machine_authorized: Some(true),
        key_expiry: None,
    }
}

fn is_default_route(prefix: &str) -> bool {
    prefix == "0.0.0.0/0" || prefix == "::/0"
}

/// Address and prefix length of `10.0.0.0/8` or `10.0.0.1`.
fn parse_prefix(s: &str) -> Option<(std::net::IpAddr, u8)> {
    let (addr, len) = match s.split_once('/') {
        Some((a, l)) => (a.parse::<std::net::IpAddr>().ok()?, l.parse::<u8>().ok()?),
        None => {
            let a = s.parse::<std::net::IpAddr>().ok()?;
            (a, if a.is_ipv4() { 32 } else { 128 })
        }
    };
    (len <= if addr.is_ipv4() { 32 } else { 128 }).then_some((addr, len))
}

/// True when the prefix `inner` is inside the prefix `outer`.
fn prefix_contains(outer: &str, inner: &str) -> bool {
    let (Some((o, olen)), Some((i, ilen))) = (parse_prefix(outer), parse_prefix(inner)) else { return false };
    let bits = |a: std::net::IpAddr| match a {
        std::net::IpAddr::V4(v) => (u32::from(v) as u128) << 96,
        std::net::IpAddr::V6(v) => u128::from(v),
    };
    if o.is_ipv4() != i.is_ipv4() || olen > ilen {
        return false;
    }
    let mask = if olen == 0 { 0 } else { u128::MAX << (128 - olen as u32) };
    bits(o) & mask == bits(i) & mask
}

/// Keeps, for each rule, only the prefixes in `sources` that the sources of the rule cover.
/// Security: the policy of the tenant applies to open devices only. A source of `*` or of a wide
/// prefix must not let in the gateway, or a device that only a rule links.
/// A rule with no source left is dropped.
fn open_sources_only(filter: Vec<FilterRule>, sources: &[String]) -> Vec<FilterRule> {
    filter
        .into_iter()
        .filter_map(|mut rule| {
            let covered = |open: &String| rule.src_ips.iter().any(|s| s == "*" || prefix_contains(s, open));
            let mut kept: Vec<String> = sources.iter().filter(|o| covered(o)).cloned().collect();
            // A narrow source inside the route of an open device stays as it is.
            let inside = |s: &String| !kept.iter().any(|k| prefix_contains(s, k)) && sources.iter().any(|open| prefix_contains(open, s));
            let narrow: Vec<String> = rule.src_ips.iter().filter(|s| inside(s)).cloned().collect();
            kept.extend(narrow);
            rule.src_ips = kept;
            (!rule.src_ips.is_empty()).then_some(rule)
        })
        .collect()
}

#[cfg(test)]
mod open_sources_tests {
    use super::*;
    use coord_proto::map::{NetPortRange, PortRange};

    fn rule(src: &[&str]) -> FilterRule {
        FilterRule {
            src_ips: src.iter().map(|s| s.to_string()).collect(),
            dst_ports: vec![NetPortRange { ip: "100.64.0.1".into(), ports: PortRange { first: 22, last: 22 } }],
            ip_proto: None,
        }
    }

    fn narrowed(src: &[&str]) -> Vec<String> {
        // Open devices: 100.64.0.2 and 100.64.0.3, which also routes 192.168.1.0/24. Not open: 100.64.0.9.
        let open: Vec<String> = ["100.64.0.2/32", "100.64.0.3/32", "192.168.1.0/24", "fd7a::3/128"].iter().map(|s| s.to_string()).collect();
        open_sources_only(vec![rule(src)], &open).into_iter().flat_map(|r| r.src_ips).collect()
    }

    #[test]
    fn a_wide_source_lets_in_open_devices_only() {
        for wide in ["*", "100.64.0.0/10", "0.0.0.0/0"] {
            let got = narrowed(&[wide]);
            assert!(got.contains(&"100.64.0.2/32".to_string()) && got.contains(&"100.64.0.3/32".to_string()), "{wide}: {got:?}");
            assert!(!got.iter().any(|s| s == wide || s.starts_with("100.64.0.9")), "{wide}: {got:?}");
        }
        assert_eq!(narrowed(&["::/0"]), vec!["fd7a::3/128"]);
    }

    #[test]
    fn a_source_that_is_not_an_open_device_is_dropped() {
        assert!(narrowed(&["100.64.0.9"]).is_empty());
        assert!(narrowed(&["100.64.0.9/32", "10.0.0.0/8", "not an address"]).is_empty());
    }

    #[test]
    fn a_narrow_source_of_an_open_device_stays() {
        assert_eq!(narrowed(&["100.64.0.2"]), vec!["100.64.0.2/32"]);
        assert_eq!(narrowed(&["192.168.1.5"]), vec!["192.168.1.5"]);
        assert_eq!(narrowed(&["192.168.0.0/16"]), vec!["192.168.1.0/24"]);
    }
}
