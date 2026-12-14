#!/usr/bin/env bash
# Installs or updates the gateway service. Run as root on the server.
# Never prints the key: it copies only the AGENT_API_KEY line into gateway.env.
set -euo pipefail
cd "$(dirname "$0")/.."
SECRETS=/root/secrets/terminal3-egekey

id egekey-gw >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin egekey-gw

if [ ! -f "$SECRETS/gateway.env" ]; then
  ( umask 077; grep -E '^(export )?AGENT_API_KEY=' "$SECRETS/env" | sed -E 's/^export //; s/="(.*)"$/=\1/' > "$SECRETS/gateway.env" )
fi
chmod 600 "$SECRETS/gateway.env"

[ -d node_modules ] || npm ci --no-audit --no-fund
install -m 644 deploy/egekey-gateway.service /etc/systemd/system/egekey-gateway.service
systemctl daemon-reload
systemctl enable --now egekey-gateway
systemctl restart egekey-gateway
sleep 3
curl -fsS http://127.0.0.1:8796/gateway/health && echo
