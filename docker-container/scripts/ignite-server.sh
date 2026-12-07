#!/bin/bash
# Ignite server node of the TAK Server cluster (#8): runs in the Ignite ECS service from the TAK Server image.
#
# Why the TAK image and not the Apache Ignite distribution: the TAK JVMs put classes of their own into the cache configuration
# (IgniteCacheHolder$ProfileNodeFilter in 5.9) and the server must load them, and the TAK classes are Java 25 class files. The jars
# of takserver.war also pin the Ignite version (ignite-core 2.18.0 in 5.9), so servers and clients cannot differ.
#
# Environment:
#   DISCOVERY_HOST         the Cloud Map name of the Ignite service (ignite.<namespace>)
#   FAILURE_DETECTION_MS   failure detection timeout, default 600000 (TAK's default)
#   HEAP_MB                JVM heap, default 1024
#   DATA_REGION_MB         maximum size of the default (off-heap) data region in MiB; unset keeps Ignite's default of 20% of the RAM
#   METRICS_LOG_SECONDS    how often Ignite logs its metrics (including the data region fill); unset or 0 keeps the log quiet
#   DNS_WAIT_SECONDS       how long to wait for the own address in DNS, default 180
#   IGNITE_TAK_PROFILE     optional: value of the node attribute `tak-profile` (see IgniteCacheHolder$ProfileNodeFilter)
#   IGNITE_SERVER_XML      where to write the generated configuration (default /tmp/ignite-server.xml; for the tests)
#   IGNITE_WAIT_MARKER     file that exists while the script waits for DNS (default /tmp/ignite-waiting-for-dns; read by ignite-healthcheck.sh)
#
# Ignite checks ONCE, when discovery starts, whether the addresses of the IP finder include the node's own address (ServerImpl.java,
# 2.18.0). A node that fails the check never forms a cluster of its own (it can only join one). The Cloud Map record of a Fargate
# task appears 15 to 30 s after the process starts, so two servers started together on an empty cluster would both wait for the
# other for ever. So wait until the name resolves to our own address before Ignite starts (feasibility study
# ignite-cloudmap-discovery, TAK-NZ/feasibility-studies).
set -u
: "${DISCOVERY_HOST:?DISCOVERY_HOST is not set}"
if [[ ! "${DISCOVERY_HOST}" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$ ]]; then
  echo "Ignite - DISCOVERY_HOST is not a DNS name: ${DISCOVERY_HOST}" >&2
  exit 1
fi
failure_ms="${FAILURE_DETECTION_MS:-600000}"
heap_mb="${HEAP_MB:-1024}"
region_mb="${DATA_REGION_MB:-}"
metrics_s="${METRICS_LOG_SECONDS:-0}"
for n in "${failure_ms}" "${heap_mb}" "${metrics_s}" ${region_mb:+"${region_mb}"}; do
  [[ "${n}" =~ ^[0-9]+$ ]] || { echo "Ignite - not a number: ${n}" >&2; exit 1; }
done
profile="${IGNITE_TAK_PROFILE:-}"
if [[ -n "${profile}" && ! "${profile}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Ignite - IGNITE_TAK_PROFILE is not a plain name: ${profile}" >&2
  exit 1
fi
xml="${IGNITE_SERVER_XML:-/tmp/ignite-server.xml}"
data_storage=""
if [[ -n "${region_mb}" ]]; then
  # Every TAK client puts entries into the caches of the servers (about 60 KB per connected client, measured in #127). The default
  # region of 20% of the RAM filled at about 27,000 clients with 8 GiB, and Ignite stops the node on IgniteOutOfMemoryException.
  data_storage="    <property name=\"dataStorageConfiguration\"><bean class=\"org.apache.ignite.configuration.DataStorageConfiguration\"><property name=\"defaultDataRegionConfiguration\"><bean class=\"org.apache.ignite.configuration.DataRegionConfiguration\"><property name=\"name\" value=\"default\"/><property name=\"maxSize\" value=\"$((region_mb * 1024 * 1024))\"/></bean></property></bean></property>"
fi
attributes=""
if [[ -n "${profile}" ]]; then
  attributes="    <property name=\"userAttributes\"><map><entry key=\"tak-profile\" value=\"${profile}\"/></map></property>"
fi
# Discovery as TAK configures its clients in cluster mode (IgniteConfigurationHolder.getIgniteConfiguration): TcpDiscoveryVmIpFinder
# with <host>:47500..47600 and a local discovery port of 47500 with a range of 100
cat > "${xml}" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<beans xmlns="http://www.springframework.org/schema/beans" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
       xsi:schemaLocation="http://www.springframework.org/schema/beans http://www.springframework.org/schema/beans/spring-beans.xsd">
  <bean class="org.apache.ignite.configuration.IgniteConfiguration">
    <property name="failureDetectionTimeout" value="${failure_ms}"/>
    <property name="metricsLogFrequency" value="$((metrics_s * 1000))"/>
${data_storage}
${attributes}
    <property name="discoverySpi">
      <bean class="org.apache.ignite.spi.discovery.tcp.TcpDiscoverySpi">
        <property name="localPort" value="47500"/>
        <property name="localPortRange" value="100"/>
        <property name="ipFinder">
          <bean class="org.apache.ignite.spi.discovery.tcp.ipfinder.vm.TcpDiscoveryVmIpFinder">
            <property name="addresses"><list><value>${DISCOVERY_HOST}:47500..47600</value></list></property>
          </bean>
        </property>
      </bean>
    </property>
  </bean>
</beans>
XML
[[ "${IGNITE_SERVER_XML_ONLY:-}" == "1" ]] && exit 0
# The ECS health check of this task passes while this file exists (ignite-healthcheck.sh): ECS gives the Cloud Map record of a task with
# a container health check only when the container is healthy, and the record is what this script waits for. Without the marker the
# wait never ends (the JVM, which the health check asks, is not started yet).
marker="${IGNITE_WAIT_MARKER:-/tmp/ignite-waiting-for-dns}"
: > "${marker}"
own="$(hostname -i | awk '{print $1}')"
echo "Ignite - own address ${own}, discovery name ${DISCOVERY_HOST}${profile:+, tak-profile ${profile}}"
waited=0
until getent ahostsv4 "${DISCOVERY_HOST}" | awk '{print $1}' | grep -qx "${own}"; do
  sleep 1
  waited=$((waited + 1))
  if [ "${waited}" -ge "${DNS_WAIT_SECONDS:-180}" ]; then
    echo "Ignite - gave up waiting for ${own} in the DNS answer of ${DISCOVERY_HOST} after ${waited} s; starting anyway (it can only join an existing cluster)"
    break
  fi
done
rm -f "${marker}"
echo "Ignite - own address ${own} is in DNS after ${waited} s, starting"
cd /opt/tak || exit 1
# The TAK jars come with takserver.war (Spring Boot PropertiesLauncher, the way every TAK JVM starts); the main class is the Ignite
# command line starter. IGNITE_QUIET=false: the full log goes to the console (CloudWatch).
exec java -server -Xms"${heap_mb}m" -Xmx"${heap_mb}m" -XX:+UseG1GC -XX:+ExitOnOutOfMemoryError \
  -Dloader.path=WEB-INF/lib-provided,WEB-INF/lib,WEB-INF/classes \
  -Dloader.main=org.apache.ignite.startup.cmdline.CommandLineStartup \
  -Djava.net.preferIPv4Stack=true -Djava.io.tmpdir=/tmp -DIGNITE_QUIET=false -DIGNITE_UPDATE_NOTIFIER=false \
  -DIGNITE_WORK_DIR=/tmp/ignite-work -jar takserver.war "${xml}"
