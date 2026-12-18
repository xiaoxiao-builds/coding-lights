---
name: coding-lights-platform-parity
description: Add or upgrade a Coding Lights AI tool, investigate a host protocol change, or review operating-system support against the same user paths.
---

# Coding Lights platform integration

Read the relevant [architecture entry](../../ARCHITECTURE.md) and design principles in [README.md](../../README.md). Follow the contribution and privacy rules in [CONTRIBUTING.md](../../CONTRIBUTING.md) and [PRIVACY.md](../../PRIVACY.md).

## Pick the smallest change

- **A host changed.** Check its documented signals and authorized structured evidence against the old behavior. Reproduce the difference with a minimal synthetic event sequence in the affected adapter test. Keep a passing case for the previous format if still supported. A progress update, automatic review or ambiguous approval cannot by itself request attention. Only report a model observed for that invocation.
- **A new tool supplies ordinary lifecycle events.** Prefer the local connector below. Node hosts can reuse the [ordered sender](../../scripts/connectors/reporter.mjs) and supply only their event translation. For an integrated, compiled-in producer, use `lifecycleTools` in [the registry](../../packages/shared/src/tool-descriptor.ts). Both feed the same authenticated `tool_lifecycle` route. Registration alone provides no observations, installation, reliable read receipt or native focus.
- **The host needs distinct evidence.** For a new source, validate ownership and platform in [sources](../../packages/daemon/src/adapters/sources.ts) and [field permissions](../../packages/daemon/src/adapters/payload.ts). Handle ordering and host-specific evidence in the adapter. Reuse the shared transitions and desktop projections. Never fabricate a generic confirmation to fill an evidence gap.

## Check a connector

Use the [bundled connection guide](../../docs/CONNECT.md) for supported signals, approval, setup and removal. The guide must work without a checkout. For source changes, run the [offline check](../../README.md#check-a-signal-without-installing-the-app). Replace `opencode check` with `check` to test the bundled example or `check "$MANIFEST"` for another mapping.

Use a private temporary support directory for source tests. Verify the packaged helper with checkout access denied. Distinguish an in-memory mapping check, an actual host emitting events, and a live installed app.

## Prove the user path

[The event route tests](../../packages/daemon/src/state-store.test.ts) and [desktop tests](../../packages/daemon/src/desktop-snapshot.test.ts) exercise compiled-in lifecycle tools automatically. The [local registration test](../../packages/platform/test/connectors.test.mjs) covers opt-in connectors. Add a separate case for its real producer translating synthetic input. Verify both manual attention and normal progress, a repeated reply after acknowledgement, the next reply, and delegated work with and without a visible parent.

Run from the repository root after editing the registry.

```sh
./run pnpm --filter @coding-lights/shared build
./run pnpm --filter @coding-lights/daemon exec vitest run --no-cache src/state-store.test.ts src/desktop-snapshot.test.ts
```

For a new mapping, use `draft` and, for Node hosts, `sender` in the connection guide. Check the generated callbacks against synthetic host events before requesting permission to connect. Run the producer tests and `./run test`. For Windows, also build the daemon and replay `./run pnpm exec node packages/platform/scripts/verify-windows-daemon-loop.mjs`. Use [the platform checklist](references/platform-feature-checklist.md) for the affected paths. Before authorized installation run the monitoring fixture, then verify the live service after installation.

## Hard boundaries

- Do not claim platform completion while any required user loop remains `Partial` or `Blocked`.
- Do not infer project identity or status from prompt, transcript body, source content, arbitrary titles, or secrets.
- Do not copy shared daemon, state, or UI logic into a platform-specific product tree.
- A click on a specific completed reminder may acknowledge that task only when the native result verifies arrival at the intended session and the current generation matches. A successful open request, window focus or tab title alone is insufficient. Independent original-app viewing may acknowledge without a Coding Lights jump only with exact session/thread, current completion, and reliable local read or visibility evidence. App-level focus or project visibility is insufficient.
- Treat Windows fixture and CI evidence as foundation evidence, not proof of rendered UI, focus, autostart, tray, or installer behavior.

## Output

Mark each relevant path Supported, Partial, Blocked or Not applicable. Cite tests and live evidence separately. State the next concrete gap and any user-visible limits.
