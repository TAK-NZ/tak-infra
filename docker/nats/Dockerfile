# NATS server for the TAK Server cluster (#9): the official NATS image with a cluster configuration.
# TAK Server 5.9 uses core NATS only (plain publish and subscribe through io.nats:jnats; no JetStream, no key-value store), so
# there is nothing to persist and the servers need no storage. Dependabot proposes new base images (.github/dependabot.yml); a
# change here changes the content hash of the image asset, so it is rebuilt.
FROM nats:2.15.4-alpine@sha256:fa092d225d8f01cf6a2e8dd0cb51f2dc9457a4cabc47996c18eb1c0bd79aa523
LABEL org.opencontainers.image.description="NATS server for the TAK Server cluster"
LABEL org.opencontainers.image.licenses=Apache-2.0
COPY nats-server.conf /etc/nats/nats-server.conf
COPY entrypoint.sh /usr/local/bin/tak-nats-entrypoint.sh
RUN chmod 755 /usr/local/bin/tak-nats-entrypoint.sh
EXPOSE 4222 6222
ENTRYPOINT ["/usr/local/bin/tak-nats-entrypoint.sh"]
