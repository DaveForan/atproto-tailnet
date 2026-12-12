#!/bin/sh
# Builds deploy/resolver and checks that it still validates DNSSEC. The root
# trust anchor is in the pinned base image, so a root key change makes this fail.
#
#   sh scripts/check-resolver-dnssec.sh
set -eu

HERE="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="resolver-dnssec-check"
NAME="resolver-dnssec-check-$$"
# Same base as deploy/resolver/Dockerfile; only for dig.
HELPER="alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f"
SIGNED_ZONE="${SIGNED_ZONE:-ietf.org}"
BOGUS_ZONE="${BOGUS_ZONE:-dnssec-failed.org}"

docker build -q -t "$IMAGE" "$HERE/deploy/resolver" >/dev/null
docker run -d --name "$NAME" --cap-drop ALL --security-opt no-new-privileges:true --read-only "$IMAGE" >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

# The resolver answers 127.0.0.0/8 only, so dig shares its network namespace.
docker run --rm -i --network "container:$NAME" -e SIGNED_ZONE="$SIGNED_ZONE" -e BOGUS_ZONE="$BOGUS_ZONE" "$HELPER" sh -s <<'EOF'
set -eu
apk add --no-cache -q bind-tools
q() { dig +time=5 +tries=2 @127.0.0.1 -p 5353 "$@" 2>/dev/null || true; }
for try in 1 2 3 4 5; do
  signed="$(q +dnssec "$SIGNED_ZONE" SOA)"
  bogus="$(q "$BOGUS_ZONE" A)"
  # With checking disabled the bogus zone must resolve. Thus its SERVFAIL
  # comes from validation, not from a network fault.
  unchecked="$(q +cd "$BOGUS_ZONE" A)"
  if echo "$signed" | grep -q 'status: NOERROR' \
    && echo "$signed" | grep -Eq '^;; flags:[^;]* ad[ ;]' \
    && echo "$bogus" | grep -q 'status: SERVFAIL' \
    && echo "$unchecked" | grep -q 'status: NOERROR'; then
    echo "DNSSEC validation works: $SIGNED_ZONE has the ad flag, $BOGUS_ZONE is SERVFAIL"
    exit 0
  fi
  echo "try $try failed"
  sleep 5
done
echo "DNSSEC validation FAILED. Update the base image of deploy/resolver (package dnssec-root)." >&2
echo "$signed" | grep -E 'status|flags' >&2 || true
echo "$bogus" | grep -E 'status' >&2 || true
echo "$unchecked" | grep -E 'status' >&2 || true
exit 1
EOF
