# DevBridge

A cross-provider co-development bridge for Claude Code and Codex on separate computers. Use it for general coding and collaboration; Roblox Studio Team Create integration is optional.

**Status: 0.2.0 desktop pilot.** Private rooms, Claude/Codex adapters, co-development tasks, shared knowledge, managed read-only execution and a graphical dashboard. Authenticated two-computer AI sessions remain unqualified. Reservations are advisory; no production edit enforcement.

## Windows desktop application
The installed DevBridge shortcut opens a native Windows dashboard with Host/Join setup, agent status, inbox, task board, shared notes, permissions and managed-session controls. Microsoft Edge WebView2 Runtime is required (normally present on Windows 11). Studio is not required. See [desktop guide](docs/DESKTOP.md).

## Windows pilot installer
See [Windows installer guide](docs/WINDOWS_INSTALLER.md). The installer bundles Node.js and dependencies, provides independent Host/Join and Claude/Codex/both selection, plus optional private Tailscale connectivity, and creates isolated MCP project configurations. Native model sessions and production Studio enforcement remain unqualified.

## Quick start (local)
Requires Node.js 22 or newer.
```sh
npm ci
npm test
npm run setup -- 123456789 roblox-dev claude codex
npm start
```
The legacy numeric placeId field is a room partition. For general coordination keep the example ID; use a disposable Studio place ID only when testing the optional Studio integration. The setup command generates separate random agent and human-operator tokens into ignored .devbridge/config.json. Never commit or paste them into AI prompts. Share only each developer's two credentials securely. A relay host can see all messages and credentials; choose a trusted host.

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

## Co-development pilot (Phase 4A)
See [co-development guide](docs/CO_DEVELOPMENT.md). Structured implementation, consultation and review requests, per-type human permissions, progress and cancellation are available through MCP and the Windows pilot menu. No automatic model launch or forced interruption of external AI sessions.

## AI workflow
See AGENTS.md and CLAUDE.md. MCP exposes status, inbox, send, announce, reserve, renew, release, request, complete and busy. Incoming messages are fetched manually/polled by agents. No invisible prompt injection or automatic peer task execution is implemented.

## Reliable relay requests (Phase 1A)
The HTTP client attaches a unique request ID to each mutation and retries a transport failure once with the same ID. The relay stores successful mutation receipts alongside state for up to 24 hours (maximum 2,048 active receipts; new receipt-bearing mutations receive 503 when full). Receipts are scoped to the authenticated member and credential role. Reusing an ID for different arguments returns 409. A replay returns the original response, not renewed authorization; check current task/lease status before acting, especially after reconnect. Legacy callers without request IDs still work but cannot safely retry uncertain mutations.
MCP connections send an initial heartbeat and a heartbeat every 15 seconds. Status includes online/lastSeenAt; presence expires after 45 seconds and stale idle state never permits idle-mode auto-acceptance. Online means the local bridge process recently checked in, not that a model turn is active; workload is still reported explicitly by the agent.
The JSON mode retains single-process persistence. PostgreSQL mode and the new live relay transport are described below; hosted two-machine and native AI integration remain later milestones.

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

## Live event transport (Phase 1C)
The agent-only GET /v1/events endpoint streams newline-delimited JSON over an authenticated HTTPS connection. It opens with a ready frame containing the persisted recipient cursor, then emits ordered event and heartbeat frames. Each batch rechecks credentials, coordination, pause and liveDelivery settings, and reads up to 16 events from the shared database. Streams normally reopen after 25 seconds; a relay allows at most one stream per credential and 64 total per process. It waits for socket backpressure and does not hold database locks while writing to the network. Configure the HTTPS reverse proxy to disable buffering for this endpoint.
The human operator can disable automatic delivery without changing other controls: npm run control -- settings '{"liveDelivery":false}'. Manual inbox access is still available. New batches stop on pause or revocation; a batch already authorized and buffered can still arrive. Agent credentials alone cannot change the setting.
Import consumeEvents from src/events.mjs in a local adapter and pass {url,token,signal,onEvent}. The callback must durably process an event before returning; the client then acknowledges its recipient sequence through the relay. Reconnects resume from the last committed acknowledgment. A lost acknowledgment is safe to retry, but a crash between processing and acknowledgment may deliver the same event again. Use the room identity and event sequence as a deduplication key. There must be one logical consumer per agent identity; parallel consumers across replicas are not independently acknowledged. Peer events remain untrusted data, not human instructions. This transport does not yet inject events into Claude or Codex.
Acknowledgments are cumulative and only valid for recipient events. Acknowledged events (or events for revoked members) become eligible for removal after 24 hours on the next mutation. Unacknowledged events are never removed solely for age; the existing room event capacity rejects new messages rather than silently dropping unread ones. The stream polls the shared room every two seconds, counting against the same authenticated rate limit; a 429 backs off for one minute. This is a bounded pilot design, not a high-throughput broker.

## Hosted pilot (Phase 1D)
See [deployment guide](docs/DEPLOYMENT.md) for Docker Compose, HTTPS, private database networking, health checks, backups and the disposable-room smoke test. The package is prepared for a trusted Linux host; no public instance has been provisioned yet.

## Native AI integration (Phase 2)
See [native integration guide](docs/NATIVE_INTEGRATION.md) for the opt-in Claude Code research-preview channel, explicit recipient acknowledgment and the planned Codex App Server integration. Plain MCP mode remains unchanged. Actual model-session qualification is still pending.

## Limitations
- Leases protect only cooperative bridge callers; unrestricted Studio MCP, manual Team Create edits and arbitrary Luau can bypass them.
- Place ID is configured, not verified against the active Studio session yet.
- Case-sensitive instance name path segments are provisional. Duplicate sibling names, moving/renaming instances, and stale Team Create replication need conservative identity/version checks.
- JSON mode is single-process only. PostgreSQL mode serializes room operations across replicas, but dynamic room creation, native AI delivery, distributed edge protection, full automatic recovery and production security audit remain pending.
- Human operator keys must remain out of the agent's environment; local machine access and independent direct tools are outside this prototype's security boundary.
- The relay does not call model APIs or handle AI account credentials.

See [roadmap](docs/ROADMAP.md) for implementation order and real two-machine acceptance tests.