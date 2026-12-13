# DevBridge

An experimental cross-provider coordination layer for Claude Code and Codex developing the same Roblox Studio Team Create place from separate computers.

**Status: 0.1.0 coordination prototype. Not safe as the only protection for production Studio edits.** It supports private room provisioning and agent identities, persistent messages, intended-edit announcements, hierarchical advisory leases, and permission-controlled help requests through actual stdio MCP tools. Push delivery into active AI sessions and an enforced Roblox MCP proxy are not implemented yet.

## Quick start (local)
Requires Node.js 22 or newer.
```sh
npm ci
npm test
npm run setup -- 123456789 roblox-dev claude codex
npm start
```
Replace the example place ID with the real Team Create place ID. The setup command generates separate random agent and human-operator tokens into ignored .devbridge/config.json. Never commit or paste them into AI prompts. Share only each developer's two credentials securely. A relay host can see all messages and credentials; choose a trusted host.

## Connect agents
Add a local stdio MCP server named devbridge in each client using command node and an absolute argument path to src/mcp.mjs in that developer's clone. Pass DEVBRIDGE_URL and DEVBRIDGE_AGENT_TOKEN in the client MCP environment. Do not put the operator token in the AI's environment. Keep the existing Studio MCP for now only in a disposable test place. The relay accepts remote clients over HTTPS only; local HTTP is restricted to loopback by the client. For a remote pilot, deploy one relay instance behind a trusted TLS reverse proxy with durable storage and private access. No deployment is provisioned by this repo yet.

## Human controls
Use a separate terminal/environment for DEVBRIDGE_OPERATOR_TOKEN. The control CLI takes an operation and optional JSON argument. Examples (bash):
```sh
npm run control -- status
npm run control -- settings '{"delegation":"ask"}'
npm run control -- decide '{"task":"TASK_ID","accept":true}'
npm run control -- settings '{"delegation":"disabled"}'
npm run control -- settings '{"paused":true}'
```
PowerShell users can call the same CLI with JSON passed as an argument, using their shell's quoting rules. Coordination defaults on, delegation disabled, busy true, pause false. Delegation modes: disabled, ask (human approves), idle (accept only if agent reports idle, otherwise ask), auto (auto-accept). Disable/pause rejects outstanding incoming requests and marks accepted tasks declined; it cannot terminate AI work yet. Direct messages are peer collaboration data, not authorized human instructions.

## AI workflow
See AGENTS.md and CLAUDE.md. MCP exposes status, inbox, send, announce, reserve, renew, release, request, complete and busy. Incoming messages are fetched manually/polled by agents. No invisible prompt injection or automatic peer task execution is implemented.

## Reliable relay requests (Phase 1A)
The HTTP client attaches a unique request ID to each mutation and retries a transport failure once with the same ID. The relay stores successful mutation receipts alongside state for up to 24 hours (maximum 2,048 active receipts; new receipt-bearing mutations receive 503 when full). Receipts are scoped to the authenticated member and credential role. Reusing an ID for different arguments returns 409. A replay returns the original response, not renewed authorization; check current task/lease status before acting, especially after reconnect. Legacy callers without request IDs still work but cannot safely retry uncertain mutations.
MCP connections send an initial heartbeat and a heartbeat every 15 seconds. Status includes online/lastSeenAt; presence expires after 45 seconds and stale idle state never permits idle-mode auto-acceptance. Online means the local bridge process recently checked in, not that a model turn is active; workload is still reported explicitly by the agent.
The JSON mode retains single-process persistence. PostgreSQL mode is described below; live event delivery and a hosted two-machine pilot remain later milestones.

## PostgreSQL relay (Phase 1B.1)
Set DATABASE_URL to a dedicated PostgreSQL database connection string in the host environment (keep it out of Git and AI prompts). Start with npm start. The relay creates its versioned table on startup. Single-room setup output is still accepted; for multiple rooms use a private config file containing {"rooms":[ ...room configurations... ]} and point DEVBRIDGE_CONFIG at it. Room IDs, Roblox place IDs and all agent/operator credentials must be unique across configured rooms; credentials determine room identity without a client-supplied room selector. Each place belongs to exactly one room per database. All replicas serving a room must use identical bootstrap configuration; mismatched provisioning fails closed. Dynamic membership is maintained in PostgreSQL.
The database holds room snapshots, including events, reservations and retry receipts, with one transaction and a row lock per operation. This is an initial pilot design, not a high-throughput event store. Bootstrap credentials remain in private host configuration. The v2 database stores only credential digests and makes their active/revoked state authoritative. Use a trusted database with appropriate TLS and access controls; do not expose the PostgreSQL port publicly.
For an explicit one-time import of a stopped JSON relay, back up the original state and set DEVBRIDGE_IMPORT_STATE to its state.json path while starting the PostgreSQL relay with the same single-room config. Import refuses an existing destination or mismatched room/place/membership. Remove the import variable after success; never run the old JSON relay in parallel.
Run npm test normally for local tests. To include PostgreSQL integration tests, set DEVBRIDGE_TEST_DATABASE_URL to a dedicated disposable test database. GitHub CI also runs these against PostgreSQL 16. Remote deployment is still pending.

## Private onboarding (Phase 1B.2, PostgreSQL only)
Stop older relay replicas before upgrading. The v2 migration seeds SHA-256 credential digests from the original configuration once; the old relay rejects migrated room fingerprints. Keep the original private bootstrap config unchanged across restarts. The lexicographically first bootstrap member ID is the room owner; only that member's operator can invite or revoke members. Each operator can rotate their own agent/operator pair. Never pass operator credentials to an AI client.
Use a private human terminal with DEVBRIDGE_URL and DEVBRIDGE_OPERATOR_TOKEN in its environment. The onboard CLI writes generated secrets to new local files (or reuses a matching saved file for recovery); it never prints the secrets. Keep files in .devbridge or another private, ignored location. On Windows, restrict access using the directory's OS ACLs; POSIX files use mode 0600.
```sh
npm run onboard -- invite friend .devbridge/friend-invite.json
npm run onboard -- join .devbridge/friend-invite.json .devbridge/friend-credentials.json
npm run onboard -- rotate .devbridge/new-credentials.json
npm run onboard -- revoke friend
npm run onboard -- cancel_invite friend
```
Share only the invitation file privately with its intended recipient. The join command runs on their computer (no operator token needed); the generated credential file stays with them. Create the parent directory first. Invitations expire in one hour by default (API supports 60 seconds–24 hours), and can be used only once. New members start with delegation disabled and no historical private inbox. Rotation replaces both credentials atomically; update local client configuration after verifying the saved file. Revocation disables both credentials, closes pending/accepted tasks and retains edit reservations until expiry; it cannot stop already-running native Studio work. Revoked names are permanent tombstones and the prototype supports 32 total identities per room including tombstones. The owner cannot revoke itself; owner transfer and recovery are not yet implemented.
Authenticated requests are limited to 120 per minute per room/member/credential role, across replicas, including rejected operations. A 429 requires waiting until the next minute. This does not replace edge-level limits for invalid credentials or volumetric abuse. Credential and invitation digests are retained as tombstones to prevent reuse; database retention and operational recovery need a later policy.

## Limitations
- Leases protect only cooperative bridge callers; unrestricted Studio MCP, manual Team Create edits and arbitrary Luau can bypass them.
- Place ID is configured, not verified against the active Studio session yet.
- Case-sensitive instance name path segments are provisional. Duplicate sibling names, moving/renaming instances, and stale Team Create replication need conservative identity/version checks.
- JSON mode is single-process only. PostgreSQL mode serializes room operations across replicas, but dynamic room creation, live event delivery, edge rate limiting, TLS termination, full automatic recovery and production security audit remain pending.
- Human operator keys must remain out of the agent's environment; local machine access and independent direct tools are outside this prototype's security boundary.
- The relay does not call model APIs or handle AI account credentials.

See [roadmap](docs/ROADMAP.md) for implementation order and real two-machine acceptance tests.