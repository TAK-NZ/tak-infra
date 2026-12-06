#!/bin/bash
# Tests for docker-container/scripts/ignite-healthcheck.sh (#8). A small Python server stands in for the thin client connector of
# Ignite: one that answers the handshake, one that accepts the connection and never answers (a frozen JVM), and no listener at all.
# Needs bash, python3 and coreutils. Run from the repository root:  test/Ignite/test-ignite-healthcheck.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${REPO_ROOT}/docker-container/scripts/ignite-healthcheck.sh"
WORK="$(mktemp -d)"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [[ -n "${p}" ]] && kill "${p}" 2> /dev/null; done; find "${WORK}" -delete 2> /dev/null; }
trap cleanup EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
cat > "${WORK}/server.py" <<'PY'
import socket, sys, threading
mode, port = sys.argv[1], int(sys.argv[2])
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port)); s.listen(5)
open(sys.argv[3], "w").write("ready")
def serve(c):
    data = b""
    while len(data) < 12:
        chunk = c.recv(64)
        if not chunk: return
        data += chunk
    open(sys.argv[3] + ".request", "wb").write(data)
    if mode == "answer": c.sendall(bytes([1, 0, 0, 0, 1]))
    else: threading.Event().wait(30)   # frozen: accepts, never answers
while True:
    c, _ = s.accept(); threading.Thread(target=serve, args=(c,), daemon=True).start()
PY
start_server() { # mode port
  rm -f "${WORK}/ready"
  python3 "${WORK}/server.py" "$1" "$2" "${WORK}/ready" &
  PIDS+=("$!")
  for _ in $(seq 1 50); do [[ -e "${WORK}/ready" ]] && return; sleep 0.1; done
}
check() { env -i PATH="${PATH}" IGNITE_CLIENT_PORT="$1" IGNITE_WAIT_MARKER="${WORK}/marker" "${SCRIPT}"; }
echo "== a server that answers the handshake"
start_server answer 28801
check 28801; assert_eq "healthy" "$?" "0"
assert_eq "the request is the thin client handshake 1.0.0" "$(od -An -tx1 "${WORK}/ready.request" | tr -d ' \n')" "080000000101000000000002"
echo "== a frozen server: accepts the connection, never answers"
start_server frozen 28802
start=$(date +%s); check 28802; rc=$?; took=$(( $(date +%s) - start ))
assert_eq "unhealthy" "${rc}" "1"
[[ "${took}" -ge 4 && "${took}" -le 9 ]] && pass "gives up after about 5 s (${took} s)" || fail "gives up after about 5 s" "took ${took} s"
echo "== nothing listens"
check 28803; assert_eq "unhealthy" "$?" "1"
echo "== the script waits for its DNS record (marker file): healthy although nothing listens"
: > "${WORK}/marker"
check 28803; assert_eq "healthy while the marker exists" "$?" "0"
rm -f "${WORK}/marker"
check 28803; assert_eq "unhealthy again when the marker is gone" "$?" "1"
echo
echo "passed ${PASS}, failed ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
