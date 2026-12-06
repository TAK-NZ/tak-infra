#!/bin/bash
# ECS health check of the Ignite server task (#8): the JVM answers the thin client handshake on port 10800.
# A TCP connect alone is not enough: the kernel accepts connections for a frozen JVM (SIGSTOP, hung host), and a frozen server
# blocks every join until the failure detection timeout. A frozen JVM sends no reply, so this fails and ECS replaces the task.
# Handshake request: int32 length (8), byte 1 (handshake), protocol version 1.0.0 as three int16, byte 2 (client type: thin client).
# Version 1.0.0 because newer protocol versions (1.7.0) add a feature bit set that the server then waits for. The server answers with
# 5 bytes (length 1, success flag 1) when its JVM is alive and the client connector runs.
# While ignite-server.sh waits for its Cloud Map record the JVM is not started yet and the task counts as healthy: ECS adds the
# record to DNS only for a healthy container, and the record is what the script waits for (see ignite-server.sh).
[[ -e "${IGNITE_WAIT_MARKER:-/tmp/ignite-waiting-for-dns}" ]] && exit 0
{ exec 3<>/dev/tcp/127.0.0.1/"${IGNITE_CLIENT_PORT:-10800}"; } 2> /dev/null || exit 1
printf '\x08\x00\x00\x00\x01\x01\x00\x00\x00\x00\x00\x02' >&3
reply="$(timeout 5 head -c 5 <&3 | od -An -tx1 | tr -d ' \n')"
exec 3>&-
[ "${#reply}" -eq 10 ]
