//! The unit that per-client limits count.

use std::net::IpAddr;

/// One IPv6 host usually owns a whole /64, so the /64 counts as one client.
pub fn client_group(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6((u128::from(v6) & (u128::MAX << 64)).into()),
        },
        v4 => v4,
    }
}

/// How many of `stored` addresses are the same client as `ip`. Text that is no address counts when it is equal.
pub fn count_same_client<'a>(stored: impl Iterator<Item = &'a str>, ip: &str) -> i64 {
    let group = ip.parse::<IpAddr>().ok().map(client_group);
    let same = |other: &str| match group {
        Some(g) => other.parse::<IpAddr>().ok().map(client_group) == Some(g),
        None => other == ip,
    };
    i64::try_from(stored.filter(|s| same(s)).count()).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ipv6_slash_64_is_one_client() {
        let stored = ["2001:db8:1:2::1", "2001:db8:1:2:ffff::9", "2001:db8:1:3::1", "198.51.100.7", "::ffff:198.51.100.7"];
        assert_eq!(count_same_client(stored.iter().copied(), "2001:db8:1:2::5"), 2);
        assert_eq!(count_same_client(stored.iter().copied(), "198.51.100.7"), 2);
        assert_eq!(count_same_client(stored.iter().copied(), "203.0.113.1"), 0);
    }
}
