# Apache Ignite server node for the TAK Server cluster (#8): the stock Apache binary distribution, as the vendor's
# takserver-ignite image, with a configuration that finds its peers through an AWS Cloud Map DNS name.
#
# IGNITE_VERSION must be the Ignite version of the TAK Server release in cdk.json (takserver.version): the servers and the TAK
# JVMs (Ignite clients) must run the same version. TAK Server 5.9 ships ignite-core-2.18.0.jar in takserver.war.
# `check-ignite-version.sh <takserver zip>` compares them. The SHA-512 is the one Apache publishes next to the distribution
# (https://archive.apache.org/dist/ignite/<version>/apache-ignite-<version>-bin.zip.sha512). Dependabot proposes new base images
# (.github/dependabot.yml); changing this file changes the content hash of the image asset, so it is rebuilt.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS dist
ARG IGNITE_VERSION=2.18.0
ARG IGNITE_SHA512=f1eba2c899e3aa4a3f50f9db9da1342ce6a0009de8e1fb2c9e751cb84346a764fe2385e2753eac1a90e500ff1a7fd531ea1b0251072ba7b57373b63b829a68bd
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl unzip ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSLo /tmp/ignite.zip "https://archive.apache.org/dist/ignite/${IGNITE_VERSION}/apache-ignite-${IGNITE_VERSION}-bin.zip" \
    && echo "${IGNITE_SHA512}  /tmp/ignite.zip" | sha512sum -c - \
    && unzip -q /tmp/ignite.zip -d /opt \
    && mv "/opt/apache-ignite-${IGNITE_VERSION}-bin" /opt/ignite \
    && rm /tmp/ignite.zip
FROM eclipse-temurin:17-jre-noble@sha256:115348f555cbf3025f5e4815e942538d642038a74976b6236cd6130f3b039004
LABEL org.opencontainers.image.description="Apache Ignite server node for the TAK Server cluster"
LABEL org.opencontainers.image.licenses=Apache-2.0
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*
COPY --from=dist /opt/ignite /opt/ignite
ENV IGNITE_HOME=/opt/ignite \
    IGNITE_UPDATE_NOTIFIER=false
COPY server.xml /config/server.xml
COPY entrypoint.sh healthcheck.sh /opt/tak-ignite/
RUN chmod 755 /opt/tak-ignite/entrypoint.sh /opt/tak-ignite/healthcheck.sh
EXPOSE 47100 47500 10800
# tini forwards SIGTERM to the whole process group, so the JVM runs its shutdown hook (a graceful leave from the cluster)
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/tak-ignite/entrypoint.sh"]
