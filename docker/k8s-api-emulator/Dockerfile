# Kubernetes API emulator for the TAK Server cluster (tak-infra#254): answers the Lease and Endpoints calls that TAK Server 5.9 makes in cluster
# mode, which ECS has no counterpart for. State is in memory, so exactly one task runs. The certificates are made by the emulator itself on the first
# start and kept in Secrets Manager (pki.py): nothing secret is in the image.
# Dependabot proposes new base images and Python packages (.github/dependabot.yml); a change here changes the content hash of the image asset.
FROM python:3.15-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e
LABEL org.opencontainers.image.description="Kubernetes API emulator for the TAK Server cluster"
LABEL org.opencontainers.image.licenses=AGPL-3.0-only
# TAK has port 443 fixed (Ignite's finder), so the interpreter may bind it without running as root
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcap2-bin \
    && rm -rf /var/lib/apt/lists/* \
    && setcap cap_net_bind_service=+ep "$(readlink -f /usr/local/bin/python3)" \
    && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin emulator
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt && rm /tmp/requirements.txt
COPY emulator.py pki.py /app/
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 10001
EXPOSE 443
CMD ["python3", "/app/emulator.py"]
