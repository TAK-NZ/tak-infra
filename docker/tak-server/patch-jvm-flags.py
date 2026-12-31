import re

gc = (
    '-XX:G1HeapRegionSize=16m'
    ' -XX:+HeapDumpOnOutOfMemoryError'
    ' -XX:HeapDumpPath=/opt/tak/persistent-config/'
    ' -XX:+ExitOnOutOfMemoryError'
    ' -Xlog:gc*:file=/opt/tak/persistent-config/gc-%p.log:time,uptime:filecount=3,filesize=10m'
)

# Fix for Micrometer CloudWatch SSL failure (API process only).
# Netty's native BoringSSL enforces Extended Key Usage and rejects the TLS
# handshake with CloudWatch because the TAK Server certificate does not have
# clientAuth EKU. Disabling native OpenSSL for the API JVM forces Netty to use
# the JDK JSSE provider, which does not enforce EKU on outbound connections.
#
# This flag must NOT be added to the messaging process. Tried that (to also
# fix the same CloudWatch/EKU error there, since messaging stands up its own
# CloudWatchMeterRegistry too), but messaging also owns SubmissionService's
# CoT input listener (port 8089, stdssl), which builds its TLS server context
# via Netty's OpenSslServerContext and has no JSSE fallback -- disabling
# OpenSSL there makes that listener setup throw UnsatisfiedLinkError,
# crashing the whole messaging process on every startup, which then cascades
# to the api process failing too (it depends on messaging via Ignite). This
# was caught in production as repeated ECS deployment/health-check failures.
# The messaging-side CloudWatch/EKU error is accepted as-is: those metrics
# are lost, but the process stays up. Ignite's own TcpCommunicationSpi is
# unaffected either way since it uses raw NIO, not Netty.
api_ssl_fix = '-Dio.netty.handler.ssl.noOpenSsl=true'
# OCSP for the API port (8443). The messaging process (8089) sets ocsp.enable itself when CoreConfig has
# enableOCSP="true"; the API process, a Tomcat connector, never does, although its certificate path validator honours the
# property (tested on the dev stack: feasibility-studies, folder ocsp-revocation, C9). enrollment-signer.sh writes the file
# when OCSP is on; Java ignores a file that does not exist, so a stack without OCSP is unchanged.
api_ocsp = '-Djava.security.properties=/opt/tak/ocsp-api.security'

# Patch configureInDocker.sh - add GC flags to messaging and API JVM invocations
with open('/opt/tak/configureInDocker.sh', 'r') as f:
    content = f.read()
content = content.replace(
    'java -jar -Xmx${MESSAGING_MAX_HEAP}m',
    'java -jar ' + gc + ' -Xmx${MESSAGING_MAX_HEAP}m'
)
content = content.replace(
    'java -jar -Xmx${API_MAX_HEAP}m',
    'java -jar ' + gc + ' ' + api_ssl_fix + ' ' + api_ocsp + ' -Xmx${API_MAX_HEAP}m'
)
with open('/opt/tak/configureInDocker.sh', 'w') as f:
    f.write(content)

# Patch setenv.sh - use ECS_TASK_MEMORY_MB if set, falling back to /proc/meminfo.
# /proc/meminfo inside a Fargate container reflects host RAM, not the container memory limit,
# which causes heap sizes to be calculated far too large.
with open('/opt/tak/setenv.sh', 'r') as f:
    content = f.read()
content = content.replace(
    "TOTALRAMBYTES=`awk '/MemTotal/ {print $2}' /proc/meminfo`",
    "TOTALRAMBYTES=${ECS_TASK_MEMORY_MB:+$((ECS_TASK_MEMORY_MB * 1024))}\n"
    "TOTALRAMBYTES=${TOTALRAMBYTES:-`awk '/MemTotal/ {print $2}' /proc/meminfo`}"
)
with open('/opt/tak/setenv.sh', 'w') as f:
    f.write(content)

# Let TAK Server connect out with TLS 1.3. The distribution's start scripts limit every Java TLS client that takes the
# default protocols to TLS 1.2, so the single sign-on token request fails against an endpoint that accepts TLS 1.3 only.
# TLS 1.2 stays for servers without 1.3. LDAPS takes its versions from <security><tls context> in CoreConfig.xml
# instead (see the coreconfig templates). The build stops if a new release no longer has the line.
for path in ('/opt/tak/setenv.sh', '/opt/tak/setenv-cluster.sh', '/opt/tak/takserver-plugins.sh'):
    with open(path, 'r') as f:
        content = f.read()
    patched, count = re.subn(r'-Djdk\.tls\.client\.protocols=TLSv1\.2(?=["\s])',
                             '-Djdk.tls.client.protocols=TLSv1.2,TLSv1.3', content)
    if count != 1:
        raise SystemExit(f'{path}: expected one jdk.tls.client.protocols=TLSv1.2, found {count}')
    with open(path, 'w') as f:
        f.write(patched)
