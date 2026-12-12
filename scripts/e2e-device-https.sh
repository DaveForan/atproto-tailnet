#!/usr/bin/env bash
# Real-client test of device-mode HTTPS (ADR-0041): a coordinator, three Tailscale clients in
# containers, a service with a certificate from scripts/service-ca, and a required client certificate.
#
# It checks what the owner's device, another member's device, and a device without a client
# certificate each get. Needs docker (images tailscale/tailscale, caddy:2-alpine, node:22-alpine)
# and openssl. It builds the coordinator image. The coordinator runs in a container: a host
# firewall often stops containers from reaching a process on the host.
# It uses only its own containers and network (names start with atn-e2e).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NET=atn-e2e
T=$(mktemp -d)
FAILED=0

cleanup() {
  [ -n "${KEEP:-}" ] && { echo "KEEP is set: containers stay"; return; }
  docker rm -f atn-e2e-coord atn-e2e-server atn-e2e-laptop atn-e2e-bob atn-e2e-caddy >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$T"
}
trap cleanup EXIT

ok() { echo "OK:   $*"; }
fail() { echo "FAIL: $*"; FAILED=1; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }

echo "=== Build ==="
IMAGE=${COORD_IMAGE:-atn-e2e-coordinator:local}
docker build -q -t "$IMAGE" -f "$REPO/coordinator/Dockerfile" "$REPO/coordinator" >/dev/null

docker rm -f atn-e2e-coord atn-e2e-server atn-e2e-laptop atn-e2e-bob atn-e2e-caddy >/dev/null 2>&1 || true
docker network rm "$NET" >/dev/null 2>&1 || true
docker network create "$NET" >/dev/null
ADMIN_KEY="e2e-$(openssl rand -hex 24)"

echo "=== Coordinator ==="
docker run -d --name atn-e2e-coord --network "$NET" \
  -e COORD_LISTEN=0.0.0.0:9443 -e COORD_ADMIN_KEY="$ADMIN_KEY" -e COORD_STORE_BACKEND=memory -e RUST_LOG=warn "$IMAGE" >/dev/null
COORD_IP=$(docker inspect atn-e2e-coord -f '{{(index .NetworkSettings.Networks "'"$NET"'").IPAddress}}')
BASE="http://$COORD_IP:9443"
# The admin calls run inside the network too.
api() { # method path [json body]
  docker run --rm --network "$NET" -e KEY="$ADMIN_KEY" node:22-alpine node -e '
    const [method, url, body] = process.argv.slice(1);
    fetch(url, { method, body, headers: { authorization: "Bearer " + process.env.KEY, "content-type": "application/json" } })
      .then(async (r) => { const t = await r.text(); if (!r.ok) { console.error(r.status, t); process.exit(1); } console.log(t); })
      .catch((e) => { console.error(String(e.cause || e)); process.exit(1); });' "$1" "$BASE$2" ${3:+"$3"}
}
for _ in $(seq 1 30); do api GET /health >/dev/null 2>&1 && break; sleep 0.5; done
DOMAIN=$(api GET /health | json "d['private_service_domain']")
[ "$DOMAIN" = "svc.internal" ] && ok "health reports the private service domain" || fail "private_service_domain is '$DOMAIN'"

TENANT=$(api POST /api/tenants '{"slug":"e2e-device-https"}' | json "d['id']")
key_for() { api POST /api/preauth-keys "{\"tenant_id\":\"$TENANT\",\"owner\":\"$1\"}" | json "d['key']"; }

client() { # name owner
  docker run -d --name "atn-e2e-$1" --hostname "$1" --network "$NET" \
    --cap-add NET_ADMIN --device /dev/net/tun \
    -e TS_AUTHKEY="$(key_for "$2")" -e TS_USERSPACE=false -e TS_ACCEPT_DNS=true -e TS_STATE_DIR=/tmp/ts \
    -e TS_EXTRA_ARGS="--login-server=$BASE" tailscale/tailscale:latest >/dev/null
}
echo "=== Three Tailscale clients ==="
client server alice
client laptop alice
client bob bob

ip_of() { docker exec "atn-e2e-$1" tailscale ip -4 2>/dev/null | head -1; }
for n in server laptop bob; do
  for _ in $(seq 1 60); do [ -n "$(ip_of "$n")" ] && break; sleep 0.5; done
  [ -n "$(ip_of "$n")" ] && ok "$n joined as $(ip_of "$n")" || { fail "$n did not join"; docker logs "atn-e2e-$n" 2>&1 | tail -5; }
done
SERVER_IP=$(ip_of server)

NODES=$(api GET "/api/tenants/$TENANT/nodes")
# A device that joins with a key waits for its owner (ADR-0039). Admit the three devices.
for pair in $(echo "$NODES" | json "' '.join(str(n['id'])+':'+n['hold'] for n in d['nodes'] if n['hold'] != 'none')"); do
  api PUT "/api/tenants/$TENANT/nodes/${pair%%:*}/hold" "{\"from\":\"${pair##*:}\",\"to\":\"none\"}" >/dev/null
done
SERVER_ID=$(echo "$NODES" | json "[n['id'] for n in d['nodes'] if n.get('hostname','').startswith('server')][0]")

echo "=== The service: certificates from service-ca, Caddy with a required client certificate ==="
CA="$T/ca"
"$REPO/scripts/service-ca" init --dir "$CA" >/dev/null
"$REPO/scripts/service-ca" issue pilot --dir "$CA" >/dev/null
"$REPO/scripts/service-ca" client laptop --dir "$CA" >/dev/null
chmod -R a+rX "$CA"   # test only: the containers read the files as another user
cat >"$T/Caddyfile" <<'CADDY'
{
	auto_https off
	admin off
}
https://pilot.svc.internal:7443 {
	tls /certs/pilot.svc.internal.crt /certs/pilot.svc.internal.key {
		client_auth {
			mode require_and_verify
			trust_pool file /certs/ca.crt
		}
	}
	respond "hello from the device"
}
CADDY
docker run -d --name atn-e2e-caddy --network container:atn-e2e-server \
  -v "$T/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$CA:/certs:ro" caddy:2-alpine >/dev/null
until docker logs atn-e2e-caddy 2>&1 | grep -q "serving initial configuration"; do sleep 0.5; done

api PUT "/api/tenants/$TENANT/dns" "{\"base_domain\":\"ts.example.com\",\"tailnet_label\":\"e2e\",\"records\":[{\"name\":\"pilot\",\"node\":$SERVER_ID,\"owner\":\"alice\",\"port\":7443,\"private\":true}]}" >/dev/null
ok "published pilot as a private service of alice on node $SERVER_ID"
sleep 3

# One probe from inside the network namespace of a client: resolve the name with the Tailscale
# resolver, then open the service. Prints one line: <resolved address or code> <result>.
cat >"$T/probe.mjs" <<'PROBE'
import dns from "node:dns/promises";
import https from "node:https";
import fs from "node:fs";
const [name, port, mode] = process.argv.slice(2);
const resolver = new dns.Resolver({ timeout: 3000, tries: 2 });
resolver.setServers(["100.100.100.100"]);
let addr;
try { addr = (await resolver.resolve4(name))[0]; } catch (e) { console.log(`dns:${e.code}`); process.exit(0); }
const opts = { host: addr, port, servername: name, path: "/", headers: { host: `${name}:${port}` }, timeout: 6000, ca: fs.readFileSync("/certs/ca.crt") };
if (mode === "cert") { opts.cert = fs.readFileSync("/certs/client-laptop.crt"); opts.key = fs.readFileSync("/certs/client-laptop.key"); }
if (mode === "noca") delete opts.ca;
const req = https.request(opts, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { console.log(`${addr} ${res.statusCode} ${b}`); process.exit(0); }); });
req.on("timeout", () => { console.log(`${addr} timeout`); process.exit(0); });
req.on("error", (e) => { console.log(`${addr} error:${e.code || e.message}`); process.exit(0); });
req.end();
PROBE
probe() { # client name mode
  docker run --rm --network "container:atn-e2e-$1" -v "$T/probe.mjs:/probe.mjs:ro" -v "$CA:/certs:ro" node:22-alpine node /probe.mjs "$2" 7443 "$3" 2>&1 | tail -1
}
# A direct connection to an address, with no name lookup.
connect() { # client address
  docker run --rm --network "container:atn-e2e-$1" node:22-alpine node -e '
    const s = require("net").connect({ host: process.argv[1], port: 7443, timeout: 5000 });
    s.on("connect", () => { console.log("connected"); process.exit(0); });
    s.on("timeout", () => { console.log("timeout"); process.exit(0); });
    s.on("error", (e) => { console.log("error:" + e.code); process.exit(0); });' "$2" 2>&1 | tail -1
}

# The first packets start the WireGuard tunnel. Wait for it, so the checks measure access and not start-up.
docker exec atn-e2e-laptop tailscale ping -c 10 --timeout 3s "$SERVER_IP" >/dev/null 2>&1 || true

echo "=== Checks ==="
expect() { # description, got, pattern
  if echo "$2" | grep -Eq "$3"; then ok "$1 ($2)"; else fail "$1: got '$2', want /$3/"; fi
}
expect "the owner's laptop opens the service with its client certificate" "$(probe laptop pilot.svc.internal cert)" "^$SERVER_IP 200 hello from the device$"
expect "the name resolves to the device, not to a gateway" "$(probe laptop pilot.svc.internal cert)" "^$SERVER_IP "
expect "without a client certificate the service refuses the connection" "$(probe laptop pilot.svc.internal none)" "^$SERVER_IP error:"
expect "without the CA installed the client refuses the certificate" "$(probe laptop pilot.svc.internal noca)" "^$SERVER_IP error:(UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)"
expect "an unknown name under the private domain does not exist" "$(probe laptop nope.svc.internal cert)" "^dns:(ENOTFOUND|ENODATA|ESERVFAIL)"
expect "another member's device gets no name" "$(probe bob pilot.svc.internal cert)" "^dns:(ENOTFOUND|ENODATA|ESERVFAIL)"
expect "another member's device cannot connect to the port" "$(connect bob "$SERVER_IP")" "^(timeout|error:)"
expect "the owner's laptop can connect to the port" "$(connect laptop "$SERVER_IP")" "^connected$"
STATUS=$(docker exec atn-e2e-bob tailscale status 2>/dev/null || true)
if echo "$STATUS" | grep -q "$SERVER_IP"; then fail "another member's device sees the server as a peer"; else ok "another member's device does not see the server"; fi

if [ "$FAILED" = 0 ]; then echo "ALL CHECKS PASSED"; else echo "SOME CHECKS FAILED"; echo "--- coordinator log:"; docker logs atn-e2e-coord 2>&1 | tail -20; exit 1; fi
