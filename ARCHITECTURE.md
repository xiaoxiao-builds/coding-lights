# Coding Lights architecture

## 1. Three layers

**Collectors report what they observe. The state core decides who needs attention. The desktop shows that decision and helps the user return to the right session.** Only the core updates session state. Shared contracts and delivery tools support all three layers.

| Area | Module | Implementation path | Responsibility |
| --- | --- | --- | --- |
| Desktop | App and native integration | `apps/desktop` | Display the light, session panel and separate break window. Manage one backend instance, focus the requested session and verify what reached the foreground. |
| Desktop | Break scheduler | `apps/desktop/src-tauri/src/breaks` | Own the local schedule, queue, media and windows. Yield to pending actions and failures. Keep reminders usable without optional media. |
| State core | Local daemon | `packages/daemon` | Track sessions, turns, delegation and view receipts in memory. Aggregate monitor health, authenticate loopback requests, publish snapshots and resolve jump targets. |
| State core | Event adapters | `packages/daemon/src/adapters` | Check which sources may supply each field. Normalize built-in events and local mappings without loading third-party code. |
| Collection | Platform monitors | `packages/platform` | Sample processes, coordinate watchers and send observations over loopback. Recover stale SQLite snapshots on macOS monitor startup. A failed sample cannot clear active work. |
| Collection | Native hook helper | `packages/native-helper` | Handle official hooks, update managed settings safely and report only minimal structured lifecycle events. |
| Collection | Codex adapter | `adapters/codex-desktop` | Monitor lifecycle events independently of optional read receipts, cold-start recovery, titles and quota data. |
| Collection | Grok Build adapter | `adapters/grok-build` | Handle lifecycle events, the managed extension and read-only conversation metadata. |
| Shared | Contracts and pure logic | `packages/shared` | Define schemas, tool descriptors and rules for color, viewing and quotas. The browser entry stays independent of OS and UI code. Only Node consumers import `@coding-lights/shared/private-config`. |
| Delivery | Local integrations | `scripts/connectors` | Validate offline tool mappings and send one-way signals to hardware. See [Connect](docs/CONNECT.md) and [Hardware](docs/HARDWARE.md). |
| Delivery | Platform guides | `packaging` | Document macOS app assembly, installation, recovery and removal. The Windows desktop installer is unimplemented. |
| Delivery | Build and install tools | `scripts` | Support the `./run` entry point, verify bundled runtimes, manage installation transactions and audit public source. |

## 2. Four invariants

1. **Keep concurrent sessions independent.** Identify projects by structured paths or explicit configuration. Never merge different paths because their names match. A user can have seen a reply, owe an answer or approval, and still have work running in the same session. Viewing a reply cannot answer or approve it. When several sessions in one project are yellow, show those awaiting action first.
2. **Keep monitoring independent of optional data and never block the host.** Trust official lifecycle signals and structured process liveness for core status. Titles, precise read receipts, restart recovery and quotas are optional read-only features. If one is disabled or fails, lose only that capability. Monitoring failures must never stall an AI tool.
3. **Show gaps immediately and clear lights only on evidence.** Clearing a reply requires proof that the user reached that turn’s result or that the host marked it read. Bringing a window forward, issuing a deep link or matching a title is insufficient. If the daemon, monitor supervisor or a core lifecycle collector disconnects, degrades or fails to sample, show red immediately. Stale green is misleading.
4. **Keep data local, private and recoverable.** Bind the daemon to authenticated loopback only. Separate display snapshots from internal diagnostics. Never retain conversation bodies, source content, credentials or hidden history. Missing, corrupt or unsafe configuration disables private features. Installers may change only verified product entries and must preserve third-party settings. Roll back failures before the service switch. After switching starts, preserve the interrupted state and recover from receipts.

## 3. Contract sources and verification

- Wire format and tool registration live in `packages/shared/src/wire-schema.ts` and `packages/shared/src/tool-descriptor.ts`. The desktop localizes labels from stable identifiers.
- HTTP and WebSocket behavior lives in `packages/daemon/src/routes.ts` and `packages/daemon/src/websocket.ts`.
- `config/runtime.json` pins Node for packaged apps. See [Privacy](PRIVACY.md), [macOS installation](packaging/macos/README.md) and [Windows status](docs/windows/README.md).
- Run `./run test` for automated coverage. Follow the [platform checklist](skills/coding-lights-platform-parity/SKILL.md) when adding or upgrading a host. Verify installed behavior separately on the target machine.
