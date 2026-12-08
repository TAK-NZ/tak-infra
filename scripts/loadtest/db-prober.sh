#!/bin/bash
# Runs inside a TAK task (one-off ECS task with the TAK task definition, command bash -c): inserts a row into the table ha_probe of the
# TAK database through the cluster endpoint twice a second for DURATION seconds and prints one line per try, so that the gap of a
# failover shows in CloudWatch Logs. Drops the table at the end.
DURATION="${DURATION:-600}"
DB_HOST=$(echo "$PostgresURL" | sed -E 's#^jdbc:postgresql://([^:/]+).*#\1#')
DB_PORT=$(echo "$PostgresURL" | sed -nE 's#^jdbc:postgresql://[^:/]+:([0-9]+)/.*#\1#p')
DB_NAME=$(echo "$PostgresURL" | sed -E 's#^jdbc:postgresql://[^/]+/([^?]+).*#\1#')
q() { PGCONNECT_TIMEOUT=2 PGPASSWORD="$PostgresPassword" timeout 5 psql -qtA -h "$DB_HOST" -p "${DB_PORT:-5432}" -U "$PostgresUsername" -d "$DB_NAME" -c "$1" 2>&1 | tail -1; }
q "CREATE TABLE IF NOT EXISTS ha_probe(t timestamptz)" > /dev/null
end=$(( $(date +%s) + DURATION ))
while [ "$(date +%s)" -lt "$end" ]; do
  r=$(q "INSERT INTO ha_probe VALUES (now()); SELECT 'ok ' || inet_server_addr()" | tr -d '\n')
  echo "$(date -u +%H:%M:%S.%3N) ${r:-no-output}"
  sleep 0.5
done
q "DROP TABLE IF EXISTS ha_probe" > /dev/null
echo "prober done"
