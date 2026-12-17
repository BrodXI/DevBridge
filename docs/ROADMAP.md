# DevBridge roadmap

**Current verified build: v0.2.0 Desktop Edition** ([commit 65bfe51](https://github.com/BrodXI/DevBridge/commit/65bfe514ed2c03c1f6048c1ccdeafc791e8c7fd8)). All seven core CI and installer jobs passed ([core CI](https://github.com/BrodXI/DevBridge/actions/runs/49435019635), [Windows installer and GUI smoke](https://github.com/BrodXI/DevBridge/actions/runs/49435019624)). Implementation and automated qualification are distinct from real authenticated client acceptance.

## Status at a glance

| Phase | Status |
|---|---|
| 0 — Foundation | Implemented and tested |
| 1A–1C — Reliable relay, secure rooms, live delivery | Implemented and CI-qualified |
| 1D — Deployment | Portable HTTPS deployment tested; public-host pilot pending; optional for private Tailscale use |
| 2A–2C.1 — Claude/Codex adapters | Implemented and protocol-tested |
| 2C.2 — Real AI-to-AI pilot | **Next priority: real authenticated two-computer validation** |
| 3 — Roblox Studio | Optional integration; deferred |
| 4A–4C — Co-development | Pilot implementation and automated tests complete; real-client acceptance pending |
| 5 — Desktop UI | v0.2.0 native dashboard and installer tested; UX refinement and release hardening pending |

## Next development priorities

- [ ] Test Host and Join on two separate Windows computers, each with Claude, Codex or both. Verify private Tailscale or ordinary HTTPS connectivity, reconnect and separate identities.
- [ ] Prove bidirectional active-turn communication with authenticated Claude Code and Codex clients; record actual versions and lifecycle behavior. Validate managed execution, approval, handoff, cancellation and shared knowledge in genuine sessions.
- [ ] Improve desktop usability: guided connection diagnostics, clearer onboarding and native-client launch/configuration, notification/activity views and actionable errors. Preserve existing connections and operator boundaries.
- [ ] Harden release distribution: stable download/release channel, signed installer and verified updates, migration/recovery checks, optional hosted relay.
- [ ] Develop optional integrations only as needed. Roblox Studio is not required for general coding; Studio-specific production edit enforcement remains unimplemented.

## Product contract
Two humans on different networks use their own Claude Code and Codex clients on a shared project. Roblox Studio Team Create is an optional integration, not a prerequisite for general co-development. Each agent automatically announces work, exchanges messages both ways during active development, negotiates interfaces and edits compatibly. Either may request co-development, review or consultation. Each human independently controls delegation, approvals, idle help, live message delivery, pause and shared project memory. Disabling co-development must not disable conflict protection. No additional model API key should be required merely to relay messages; supported local client integrations must be used, not account-token extraction.

## Phase 0 — implemented foundation
- Single-room relay, stable member identity, unique separate agent/operator tokens, HTTPS requirement for nonlocal clients.
- Durable inbox, bidirectional send, announcements, advisory atomic hierarchical leases with TTL and ownership, task request/decision/completion, operator-controlled delegation and pause.
- Stdio MCP integration with both agents using the same tools, automated tests and GitHub CI.

## Implementation architecture
- Keep Node.js 22+ and the existing MCP protocol during the first networking milestones; migrate to TypeScript incrementally once the interfaces settle. Prefer PostgreSQL for the hosted, transactional multi-room relay, with explicit migrations. Evaluate WebSockets for low-latency delivery; authenticated replay remains the source of truth.
- A trusted HTTPS host (Railway or an equivalent service) relays authenticated events between local clients. Each human runs their own AI client and operator controls; the relay never needs model account credentials. Studio connections stay local to the two computers. No hosting vendor or paid deployment is committed yet.
- Native Claude Code and Codex adapters consume the same event stream and report actual session state. Roblox mutation proxy enforces reservations separately from optional co-development.
- The Windows desktop app now uses a native WinForms/WebView2 shell and an isolated loopback operator service. Keep GUI dependencies out of the core relay; evaluate alternative desktop frameworks only if justified. GitHub Actions qualifies Node 22/24 on Windows/Linux.

## Phase 1 — two-machine connectivity and security
### Milestones
- **1A — Reliable requests and presence (implemented, CI passed):** retry-safe mutations with bounded durable receipts; authenticate before replay; reconnecting MCP process heartbeats; stale idle state cannot silently accept a task. Test lost responses, restart, expiry and credential boundaries.
- **1B — Durable multi-room storage and onboarding (implemented and CI qualified):** 1B.1 completed real PostgreSQL 16 CI: transactions, one-room-per-place provisioning, credential-scoped routing and explicit legacy state import. 1B.2 implements owner-controlled single-use invitations, database-authoritative credential digests, member tombstones, rotation/revocation across replicas and shared per-identity limits; 1B.2 including CLI end-to-end tests passed all five CI jobs at fc3245a (run 49071630193). Host provisioning and edge abuse protection remain part of 1D.
- **1C — Live transport (implemented, CI passed at 0ff8570, run 49074359884):** bounded authenticated HTTP NDJSON streams with database-backed cursor/acknowledgment, replay after disconnect, backpressure, acknowledged-event retention and reconnect jitter. Existing HTTP polling is used behind the stream across replicas for the small pilot; benchmark before adopting a notification broker or WebSockets. Delivery is at least once, with a single logical consumer per agent identity and idempotent adapter processing. Verify via real local and PostgreSQL HTTP tests.
- **1D — Hosted private pilot (public pilot pending):** 1D.1 passed all six CI jobs at 6aed963 (run 49075382433): portable Compose stack (Caddy HTTPS, private PostgreSQL, non-root relay), readiness and edge budgets, backup/restore drill and disposable-room HTTPS smoke test. 1D.2 provision a trusted host and DNS, validate public TLS, perform two-computer pilot and record recovery evidence. No host or paid service has been provisioned. See [deployment guide](DEPLOYMENT.md).
- **Parallel feasibility spike:** check current supported Claude Code channel and Codex App Server capabilities before committing to the Phase 2 adapters. Prove actual active-turn delivery before choosing a desktop integration.


- Host private HTTPS relay with durable storage, transactional DB, migrations, token revocation, invitations, room isolation, rate limits, bounded history, idempotency, authenticated reconnect/replay, real presence and heartbeats. No production secrets in Git.
- Test actual two-machine authenticated message and lock contention across different networks. Add developer setup and private room onboarding.

## Phase 2 — genuine live Claude/Codex integration (in progress)
- **2A:** opt-in Claude custom channel adapter and explicit receipt protocol; real stdio MCP qualification passed at 5656c91 (run 49076445871). See [native integration guide](NATIVE_INTEGRATION.md). Research-preview real-client validation remains required.
- **2B (pilot implementation):** managed fresh read-only Codex App Server turn, opt-in metadata-only steering, exact active-turn fencing, explicit MCP receipts and fail-closed handling of server requests. No existing desktop-session attachment claim. Protocol fixture and real relay tests passed at 2ee43fc (run 49078107382); authenticated client qualification pending.
- **2C.1 (automated interoperability):** both real MCP subprocesses plus a managed Codex JSON-RPC subprocess fixture, shared relay and PostgreSQL replicas; bidirectional delivery, explicit receipts, reconnect, contention, human approval boundaries and conservative workload. CI qualified at ee55ff0 (run 49153600987). **2C.2:** genuine authenticated Claude/Codex sessions on two computers, native lifecycle verification and durable adapter deduplication remain acceptance gates.
- Claude Code Channels: verify current version and custom channel registration; relay peer events as typed external data, and support outbound reply. Preserve user approval semantics.
- Codex App Server: launch a managed local server, bind thread and active turn, use supported turn steering and thread/turn notifications; verify whether existing Codex desktop sessions can be safely attached before promising it. Do not scrape credentials or bypass permission requests.
- Durable recipient acknowledgements, delivery deduplication, bounded messages, loop prevention, priority and backpressure. Busy/idle should derive from actual session events. Peer messages must never masquerade as human instructions. Incoming requests should not launch work unless policy permits and the user has authorized that scope.
- Test genuine Claude -> active Codex -> active Claude and reverse direction without either human manually copying messages. Test disconnected and idle clients.

## Phase 3 — optional Roblox Studio Team Create integration
- Use Roblox Studio official MCP on each computer. Verify universe/place identity against the actual connected Studio edit session, not a user-supplied string alone. Both clients must point at the same place in Team Create.
- Implement a default-deny MCP proxy for mutations, tool inventory and capability audit. Never allow arbitrary execute_luau, subagent or unknown tool to bypass write checks. Prefer constrained typed mutations; serialize broad operations conservatively.
- Use canonical instance identity where supported, conservative ancestor locks for structural edits, handle duplicate names and concurrent rename/delete, version/source preconditions and read-after-write verification. Validate lease coverage at execution, renew through long operations, fence expired writers, fail closed if relay unavailable; handle operation outcomes that are uncertain after disconnect. If Studio cannot provide an atomic compare-and-write/fencing primitive, document that limitation and choose a safe serialization boundary or block the operation.
- Native human edits, Studio Assistant, command bar, direct MCPs and external plugins are outside the proxy's enforcement unless explicitly controlled. Detect conflicts and fail closed where possible; no claim of universal locking.
- Respect Team Create replication and draft/live workflows. Run real test-place simultaneous script and structural edits, including latency and stale state. Do not test on production game.

## Phase 4 — co-development (prioritized ahead of Phase 3 at user request)
- **4A:** structured implementation/consultation/review requests, per-type human settings, bounded concurrency/queues, progress and cancellation, human approval menu. CI qualified at 12a7702 (49426577797); real model pilot pending. Phase 4A itself does not launch models or force external stops; the later 4C pilot provides individually approved managed read-only execution.
- **4B.1:** immutable requester-owned prerequisite graph, ready/waiting/failed status, dependency notices, structured handoff results and per-agent opt-in versioned project notes. CI qualified at a9731f8 (49427354206). **4B.2:** atomic bounded multi-agent plans, independent linked review verdicts, explicit handoff and operator reassignment; CI qualified at 4333386 (49429945475).
- **4C:** operator-approved single-task managed read-only launch/stop and durable execution fencing; automated qualification passed at 4333386 (run 49429945475); real authenticated two-computer pilot remains a separate gate. Phase 3 is required only if using DevBridge as protection for production Studio edits; it is optional for general coding.
Task graph, consultation and peer-review requests, role assignment, interfaces, task cancellation, workload awareness, maximum concurrency, cycle prevention, user priority, acceptance and completion callbacks, structured results, joint testing, dependency notices and bounded project memory. User switches for each type; permission changes prevent new work and safely stop existing delegated work, not unrelated human tasks.

## Phase 5 — desktop application and deployment
Early Windows pilot installer: bundled runtime, Host/Join guided setup with independent Claude/Codex/both selection, four distinct agent identities, private friend file, optional Tailscale Serve and isolated MCP configs. 0.2.0 desktop pilot: native WebView2 dashboard, general Host/Join without Studio ID, local-only operator control service, agent presence, inbox, task board, shared notes, permissions, and managed execution. Installed native GUI smoke, setup, navigation and security boundary tests passed at 65bfe51. Signing, automatic update and authenticated two-computer validation remain later gates.
Simple setup for both developers, private project rooms, dashboard, settings, visible approvals, activity logs, emergency stop, installers and update signing. Evaluate TypeScript migration, Fastify, WebSockets, PostgreSQL and Tauri only as complexity justifies them.

## Acceptance gates
1. Two independent computers, different networks and real clients join same authorized room.
2. Active Claude and Codex automatically notify each other of intended tasks and respond both ways without manual polling or copying.
3. Optional Studio integration gate only: both operate on same disposable Roblox Team Create place; disjoint changes succeed, overlapping edits are rejected before mutation, structural conflicts and stale versions handled.
4. Co-development denied by default; toggles, explicit approvals, idle and auto settings obeyed; no peer overrides direct user instructions.
5. Reconnection and replay, duplicate events, expired leases, disconnect mid-write, cancellation, cross-room isolation and hostile peer text tested.
6. No production rollout until the applicable gates pass. The Studio-specific gate does not block general collaboration.

## References
- https://create.roblox.com/docs/studio/mcp
- https://create.roblox.com/docs/projects/collaboration
- https://code.claude.com/docs/en/channels
- https://developers.openai.com/blog/codex-as-a-platform
- https://github.com/openai/codex/tree/main/codex-rs/app-server
