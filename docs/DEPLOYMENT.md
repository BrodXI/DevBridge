# Private hosted pilot
## Prerequisites and security boundary
A trusted Linux host with Docker Engine and Compose v2, a DNS name pointing at the host, and inbound TCP 80/443. Use a disposable Roblox place for the pilot. This stack is a single-host prototype, not a highly available service. The host administrator can access messages and credentials. Only Caddy publishes ports; PostgreSQL and the relay are private. Do not publish port 8787 or 5432. Keep Docker access restricted. Do not put an additional untrusted proxy in front of Caddy without redesigning trusted IP handling.
The relay uses a bounded per-process request budget (300/minute/source IP, 3,000/minute total, up to 2,048 distinct IPs per window) in addition to database-backed authenticated limits. Caddy overwrites the source-IP header. The relay trusts that header only in this isolated deployment. This mitigates basic abuse; it is not distributed denial-of-service protection. Use a provider firewall and monitoring for public hosting. `/health` is a cheap process check; `/ready` checks PostgreSQL and the room table and returns 503 during failure. Keep monitors infrequent.
## Bootstrap
On the trusted host, use the exact reviewed repository revision:
```bash
npm ci
npm run setup -- 123456789 private-pilot claude codex
```
Substitute the disposable place ID. For existing PostgreSQL rooms retain the original private bootstrap config; do not regenerate it. The non-root container runs as UID 1000; ensure it can read the mounted config without giving other host users access (e.g. chown to UID 1000, mode 0600, using a private directory). Keep a secure copy of the original config. Generate a random database password using a password manager or `openssl rand -hex 32`. Create `.devbridge/deploy.env` with mode 0600 and the following values (replace placeholders; use a URL-safe password or percent-encode it in the URL):
```dotenv
DEVBRIDGE_DOMAIN=relay.example.com
POSTGRES_PASSWORD=REPLACE_WITH_RANDOM_PASSWORD
DATABASE_URL=postgresql://devbridge:REPLACE_WITH_RANDOM_PASSWORD@db:5432/devbridge
```
Do not paste secrets into AI chats. Compose environment variables are visible to Docker administrators; the trusted host assumption applies. For managed PostgreSQL without Compose, set DATABASE_URL or DATABASE_URL_FILE (not both) with provider-required TLS verification and provision an HTTPS gateway. Do not disable certificate checks.
```bash
docker compose --env-file .devbridge/deploy.env -f deploy/compose.yml up -d --build --wait
curl --fail https://relay.example.com/ready
```
Caddy obtains and renews certificates when DNS and ports are correct. The published ports default to TCP 80 and 443 on all IPv4 interfaces. Isolated test environments can set DEVBRIDGE_BIND_ADDRESS, DEVBRIDGE_HTTP_PORT and DEVBRIDGE_HTTPS_PORT; public certificate issuance normally needs the standard ports. Its data volume preserves certificates. NDJSON responses flush every 100ms. No request body, credentials or peer messages are logged by DevBridge. Avoid enabling proxy access logs with sensitive headers. Monitor container health, disk, database backups, 429/503 rates and certificate renewal. Keep image patches current and pin reviewed image digests for a production release.
## Two-computer acceptance test
The hosted pilot is incomplete until two humans on different networks have tested it. Each receives only their own agent/operator credentials through a private channel (or the owner invites a new member using the onboarding CLI). Set DEVBRIDGE_URL to the public HTTPS URL and DEVBRIDGE_AGENT_TOKEN in each local MCP config; keep DEVBRIDGE_OPERATOR_TOKEN in a human-only terminal. Confirm `npm run control -- status` reports the same room and place and the expected self ID on both computers.
Use a disposable room and non-Studio test path. Have Claude send a message to Codex with devbridge_send and Codex reply using the same tool. Check devbridge_inbox from both sides. Attempt an overlapping devbridge_reserve on both clients; exactly one may succeed. Release the winner's reservation. Disconnect one client, send a message from the other, reconnect and verify the inbox. Check the human delegation toggle, pause, and resume; do not execute delegated work without permission. Test live transport using the smoke script below; native model-turn notifications are Phase 2.
From the trusted host or another test machine, use a separate disposable two-member config with no existing tasks, leases, or unread events:
```bash
DEVBRIDGE_URL=https://relay.example.com npm run smoke -- --confirm-disposable .devbridge/config.json
```
The smoke script verifies room identity, concurrent reservations, two-way event streaming, acknowledgments and invalid credential rejection. It sends test events and may leave acknowledged history. Do not run it against a real collaboration room. One-process smoke is not proof of two-network client compatibility.
Record reviewed commit, date, public hostname, TLS verification, both network tests, collision result, disconnect/replay result and any failures (no credentials). Do not claim production readiness until all roadmap acceptance gates pass.
## Backup and recovery drill
On the Linux host:
```bash
bash deploy/backup.sh
```
This writes a private custom-format database archive to .devbridge/backups and validates its archive listing. Back up the original bootstrap config and current operator credentials separately in encrypted storage; the dump contains private messages and credential hashes. Copy backups encrypted off-host and set an appropriate retention policy. Use a regular schedule; the script does not install one.
Test restore to a NEW database, never overwrite the live database:
```bash
# Replace the archive name with the selected backup.
docker compose --env-file .devbridge/deploy.env -f deploy/compose.yml exec -T db createdb -U devbridge devbridge_restore_check
docker compose --env-file .devbridge/deploy.env -f deploy/compose.yml exec -T db pg_restore -U devbridge -d devbridge_restore_check --no-owner --no-acl --exit-on-error < .devbridge/backups/ARCHIVE.dump
```
Validate restored membership, events, cursor and active credentials on an isolated relay pointed at that new database with the matching bootstrap config. Never serve both restored and live copies to real agents. If recovering after failure, stop all writers and decide explicitly which state is authoritative before changing DATABASE_URL; backups can restore credentials that were later revoked, so review/revoke those credentials and reconcile outstanding reservations/tasks before reconnecting. An unplanned restore can lose recent messages and acknowledgments. Preserve the old database for investigation; do not run compose down -v.
## References
- https://docs.docker.com/compose/how-tos/startup-order/
- https://caddyserver.com/docs/caddyfile/directives/reverse_proxy
- https://www.postgresql.org/docs/16/app-pgdump.html
- https://www.postgresql.org/docs/16/app-pgrestore.html
