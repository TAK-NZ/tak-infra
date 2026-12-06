#!/bin/sh
# NATS server task (#9). NATS_ROUTE_HOST is the Cloud Map name of the NATS service (nats.<namespace>): an A record with the address of
# every task. The server solicits a route to that name (it connects to each address it resolves to, and ignores the one that is its
# own), the others do the same, and the cluster becomes a full mesh. Unlike Ignite, a NATS server needs no address of its own in DNS to
# start: it retries its routes until the peers are there. Its own address is advertised to the other servers and to the clients, so that
# they never try the link-local address of the ECS task network.
set -eu
: "${NATS_ROUTE_HOST:?NATS_ROUTE_HOST is not set}"
case "${NATS_ROUTE_HOST}" in
  *[!A-Za-z0-9.-]* | -* | *- | '') echo "NATS - NATS_ROUTE_HOST is not a DNS name: ${NATS_ROUTE_HOST}" >&2; exit 1 ;;
esac
ip="$(hostname -i | awk '{print $1}')"
echo "NATS - own address ${ip}, routes to ${NATS_ROUTE_HOST}:6222"
exec nats-server -c /etc/nats/nats-server.conf \
  --server_name "$(hostname)" \
  --routes "nats-route://${NATS_ROUTE_HOST}:6222" \
  --cluster_advertise "${ip}:6222" \
  --client_advertise "${ip}:4222"
