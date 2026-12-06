#!/bin/bash
# Writes TAKIgniteConfig.xml (#8). Called by start-tak.sh before any TAK Server JVM starts.
#
# Without TAK_IGNITE_HOST (the single-node stack) the file is the example file of the TAK Server release: standalone mode, the
# messaging JVM is the Ignite server and the other JVMs are its clients.
# With TAK_IGNITE_HOST (cluster mode, `cluster.enabled`) every TAK JVM is an Ignite client of the Ignite server service: clusterEnabled,
# no Kubernetes IP finder, and igniteHost is the Cloud Map name that resolves to every Ignite server (TcpDiscoveryVmIpFinder at
# <igniteHost>:47500..47600, IgniteConfigurationHolder.getIgniteConfiguration).
#
# Usage: write-ignite-config.sh [target file] [example file]   (defaults: /opt/tak/TAKIgniteConfig.xml, /opt/tak/TAKIgniteConfig.example.xml)
set -euo pipefail
target="${1:-/opt/tak/TAKIgniteConfig.xml}"
example="${2:-/opt/tak/TAKIgniteConfig.example.xml}"
host="${TAK_IGNITE_HOST:-}"
if [[ -z "${host}" ]]; then
  cp "${example}" "${target}"
  exit 0
fi
# A DNS name only: it goes into an XML attribute and into the address of the IP finder
if [[ ! "${host}" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$ ]]; then
  echo "write-ignite-config: TAK_IGNITE_HOST is not a DNS name: ${host}" >&2
  exit 1
fi
cat > "${target}" <<XML
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<TAKIgniteConfiguration xmlns="http://bbn.com/marti/xml/config" clusterEnabled="true" clusterKubernetes="false" igniteHost="${host}"/>
XML
