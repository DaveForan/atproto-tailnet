//! The gateway sends to a device that holds a relay connection, as a real device does (ADR-0029).
//! The gateway is in the relay's process and hands over a full TCP window at once.
//! The relay queue of the device must not turn such a burst into a stalled connection.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use coord_derp::frame::*;
use coord_derp::{AllowAll, DerpConfig, DerpServer, Scope};
use coord_gateway::netstack::{Accepted, NetStack};
use coord_gateway::tunnel::{public_key, Devices, Tailnet};
use crypto_box::aead::Aead;
use crypto_box::{PublicKey, SalsaBox, SecretKey};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const GATEWAY: Ipv4Addr = Ipv4Addr::new(100, 64, 0, 1);
const DEVICE: Ipv4Addr = Ipv4Addr::new(100, 64, 0, 2);
/// The size of the page script that stalled in production.
const BODY: usize = 432_064;

struct Fixed(Vec<([u8; 32], Ipv4Addr)>);

#[async_trait::async_trait]
impl Devices for Fixed {
    async fn addr_of(&self, key: &[u8; 32]) -> Option<Ipv4Addr> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, a)| *a)
    }
    async fn key_of(&self, addr: Ipv4Addr) -> Option<[u8; 32]> {
        self.0.iter().find(|(_, a)| *a == addr).map(|(k, _)| *k)
    }
}

/// The scope that `AllowAll` gives to a relay connection.
fn scope() -> Scope {
    Scope { tenant: [0; 16], parent: None }
}

/// A device that reaches `relay` through a relay connection, with the client side of the protocol.
/// Its WireGuard and TCP are a second instance of the gateway's code, because both are symmetric.
async fn remote_device(relay: &Arc<DerpServer>, secret: [u8; 32], gateway_key: [u8; 32], devices: Arc<Fixed>) -> NetStack {
    let key = public_key(&secret);
    // A private switch joins the device's stack to its end of the relay connection.
    let switch = Arc::new(DerpServer::new([8; 32], Arc::new(AllowAll), DerpConfig::default()));
    let stack = Tailnet::spawn(secret, DEVICE, switch.attach_local(key, scope()), devices);
    let wire = Arc::new(switch.attach_local(gateway_key, scope()));

    let (mut io, served) = tokio::io::duplex(256 << 10);
    let relay = relay.clone();
    tokio::spawn(async move {
        let _ = relay.serve_conn(served).await;
    });

    let (ty, _) = read_header(&mut io).await.unwrap();
    assert_eq!(ty, FRAME_SERVER_KEY);
    let mut magic = [0u8; 8];
    io.read_exact(&mut magic).await.unwrap();
    let mut relay_key = [0u8; 32];
    io.read_exact(&mut relay_key).await.unwrap();
    let sealed_box = SalsaBox::new(&PublicKey::from(relay_key), &SecretKey::from(secret));
    let nonce = [5u8; 24];
    let sealed = sealed_box
        .encrypt(crypto_box::Nonce::from_slice(&nonce), &br#"{"version":2,"CanAckPings":true}"#[..])
        .unwrap();
    write_frame(&mut io, FRAME_CLIENT_INFO, &[&key, &nonce, &sealed]).await.unwrap();
    let (ty, len) = read_header(&mut io).await.unwrap();
    assert_eq!(ty, FRAME_SERVER_INFO);
    discard(&mut io, len).await.unwrap();

    let (mut from_relay, mut to_relay) = tokio::io::split(io);
    let up = wire.clone();
    tokio::spawn(async move {
        while let Some((_, packet)) = up.recv().await {
            if write_frame(&mut to_relay, FRAME_SEND_PACKET, &[&gateway_key, &packet]).await.is_err() {
                return;
            }
        }
    });
    tokio::spawn(async move {
        loop {
            let Ok((ty, len)) = read_header(&mut from_relay).await else { return };
            let mut body = vec![0u8; len as usize];
            if from_relay.read_exact(&mut body).await.is_err() {
                return;
            }
            match ty {
                FRAME_RECV_PACKET => wire.send(key, Bytes::copy_from_slice(&body[KEY_LEN..])),
                FRAME_PING => {} // this client never answers: the test is shorter than the idle limit
                _ => {}
            }
        }
    });
    stack
}

async fn downloads_through(relay: Arc<DerpServer>, connections: usize) -> Vec<usize> {
    let (gw_secret, dev_secret) = ([11u8; 32], [22u8; 32]);
    let devices = || Arc::new(Fixed(vec![(public_key(&gw_secret), GATEWAY), (public_key(&dev_secret), DEVICE)]));
    let gateway = Tailnet::spawn(gw_secret, GATEWAY, relay.attach_local(public_key(&gw_secret), scope()), devices());
    let device = remote_device(&relay, dev_secret, public_key(&gw_secret), devices()).await;

    let mut incoming = gateway.listen(443).await.unwrap();
    tokio::spawn(async move {
        while let Some(Accepted { mut stream, .. }) = incoming.recv().await {
            tokio::spawn(async move {
                let _ = stream.write_all(&vec![7u8; BODY]).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    let mut readers = Vec::new();
    for _ in 0..connections {
        let device = device.clone();
        readers.push(tokio::spawn(async move {
            let mut stream = device.connect(SocketAddrV4::new(GATEWAY, 443)).await.unwrap();
            let mut body = Vec::new();
            // A stalled download ends here, with the bytes that arrived.
            let _ = tokio::time::timeout(Duration::from_secs(12), stream.read_to_end(&mut body)).await;
            body.len()
        }));
    }
    let mut sizes = Vec::new();
    for reader in readers {
        sizes.push(reader.await.unwrap());
    }
    sizes
}

/// One scheduler thread: the relay's writer cannot run while the gateway hands over its windows.
#[tokio::test]
async fn the_windows_of_six_downloads_fit_the_relay_queue_without_loss() {
    let relay = Arc::new(DerpServer::new([9; 32], Arc::new(AllowAll), DerpConfig::default()));
    let sizes = downloads_through(relay.clone(), 6).await;
    assert_eq!(sizes, vec![BODY; 6]);
    assert_eq!(relay.drops().from_local, 0);
}

#[tokio::test]
async fn downloads_complete_when_the_relay_queue_overflows() {
    let config = DerpConfig { local_sender_queue_depth: 48, ..DerpConfig::default() };
    let relay = Arc::new(DerpServer::new([9; 32], Arc::new(AllowAll), config));
    let sizes = downloads_through(relay.clone(), 6).await;
    assert_eq!(sizes, vec![BODY; 6]);
    assert!(relay.drops().from_local > 0, "the test must fill the queue");
}
