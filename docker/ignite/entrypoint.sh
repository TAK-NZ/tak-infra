#!/bin/bash
# Ignite server task (#8). Environment:
#   DISCOVERY_HOST         the Cloud Map name of the Ignite service (ignite.<namespace>)
#   FAILURE_DETECTION_MS   failure detection timeout, default 600000
#   HEAP_MB                JVM heap, default 1024
#   DNS_WAIT_SECONDS       how long to wait for the own address in DNS, default 180
# Ignite checks ONCE, when discovery starts, whether the addresses of the IP finder include the node's own address
# (ServerImpl.java, 2.18.0). A node that fails the check never forms a cluster of its own (it can only join one). The Cloud Map
# record of a Fargate task appears 15 to 30 s after the process starts, so two servers started together on an empty cluster would
# both wait for the other for ever. So wait until the name resolves to our own address before Ignite starts
# (feasibility study ignite-cloudmap-discovery, TAK-NZ/feasibility-studies).
set -u
: "${DISCOVERY_HOST:?DISCOVERY_HOST is not set}"
export DISCOVERY_ADDR="${DISCOVERY_HOST}:47500..47600"
export FAILURE_DETECTION_MS="${FAILURE_DETECTION_MS:-600000}"
export JVM_OPTS="-Xms${HEAP_MB:-1024}m -Xmx${HEAP_MB:-1024}m -server -Djava.net.preferIPv4Stack=true -XX:+UseG1GC"
own="$(hostname -i | awk '{print $1}')"
echo "Ignite - own address ${own}, discovery name ${DISCOVERY_HOST}"
waited=0
until getent ahostsv4 "${DISCOVERY_HOST}" | awk '{print $1}' | grep -qx "${own}"; do
  sleep 1
  waited=$((waited + 1))
  if [ "${waited}" -ge "${DNS_WAIT_SECONDS:-180}" ]; then
    echo "Ignite - gave up waiting for ${own} in the DNS answer of ${DISCOVERY_HOST} after ${waited} s; starting anyway (it can only join an existing cluster)"
    break
  fi
done
echo "Ignite - own address ${own} is in DNS after ${waited} s, starting"
# -v: full log on the console (CloudWatch). The default quiet mode prints only the topology lines.
exec /opt/ignite/bin/ignite.sh -v /config/server.xml
