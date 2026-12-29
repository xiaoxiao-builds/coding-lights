# Connect Another AI Tool on macOS

> Connect additional AI coding tools to Coding Lights on macOS using a declarative event mapping. For physical/virtual light output, see [HARDWARE.md](HARDWARE.md) or run `connect hardware guide`.

## Before you start

Coding Lights ships a self-contained local connector helper inside the installed macOS app (no checkout or Node installation needed):

```sh
CL="/Applications/Coding Lights.app/Contents/Resources/runtime/connect"
"$CL" guide
```

Open Coding Lights once in its permanent location before enabling any connector. After enabling a connector, click **Re-check** inside Coding Lights → **Connection Settings** (or reopen the app)—approved custom connectors run standalone even if none of the four built-in tools are connected. Always test a mapping offline first—offline checks verify state coverage and duplicate/receipt isolation, never real host behavior.

## Connect any AI tool

Any AI agent with hooks, plugins, or event callbacks (such as OpenCode, Windsurf, Cline, Aider, or custom agents) needs two things: a declarative **event mapping** (pure data) and a thin **host handler** that forwards minimal structured events off the host's critical path (never blocking the AI tool).

### Rules and boundaries

- Map only documented, verifiable host signals with an absolute project directory, stable session ID, and ordered delivery—never guess state or project identity from prompts, replies, or window titles.
- Supported states: `presence`, `running`, `idle`, `waiting_input`, `waiting_approval`, `waiting_confirm`, `failed`, `inactive`.
- Identifiers use 1–256 ASCII letters, digits, dots, underscores, colons, or hyphens. Events may be dropped if the app is offline, the queue fills, or the host exits.
- Forward only the allowlisted fields below (one JSON object on stdin, up to 16 KiB) via `"$CL" send "$TOOL_ID" installed`; session and completion IDs are hashed locally before forwarding.

| Field | Meaning |
| --- | --- |
| `event` | Exact event key declared in the mapping |
| `cwd` | Absolute existing project directory from the host |
| `session` | Stable opaque host session ID |
| `completion` | Required only for finished replies (same on retry, new per reply) |
| `tty` | Optional verified macOS terminal device bound to that session |

### Draft, check, enable, and remove

Start from [connector.example.json](../skills/coding-lights-platform-parity/references/connector.example.json) or generate a mapping + Node sender:

```sh
work=$(mktemp -d) || exit 1
MANIFEST="$work/tool.json"
TOOL_ID=sample-cli

printf '%s\n' '{"TurnStarted":"running","ReplyReady":"waiting_confirm","SessionClosed":"inactive"}' |
  "$CL" draft "$TOOL_ID" "Sample CLI" > "$MANIFEST" || exit 1
"$CL" check "$MANIFEST"
"$CL" sender "$MANIFEST" > "$work/sender.mjs"
```

After reviewing the mapping and sender, register the mapping with `"$CL" enable "$MANIFEST" installed` and restart Coding Lights. To disconnect, stop your host handler and run `"$CL" disable "$TOOL_ID" installed`.
