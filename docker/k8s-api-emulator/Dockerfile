# SPIKE (tak-k8s-lease-emulation): a stand-in for the two Kubernetes API calls TAK Server 5.9 makes in cluster mode (Lease list, get, create,
# replace and delete, and the Endpoints of the Ignite service). State is in memory, so exactly one task must run. The certificate and
# key in certs/ are a throwaway pair for Dev (scripts/k8s-api-make-certs.sh), never committed.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
COPY emulator.py /app/emulator.py
COPY certs/server.crt certs/server.key /app/certs/
EXPOSE 443
USER root
CMD ["python3", "-u", "/app/emulator.py"]
