# Connect a Physical or Virtual Light

> Publish Coding Lights' aggregate light color over stdout so a separate receiver can drive a USB lamp, keyboard LED, or DIY controller without bundling device drivers or sharing daemon credentials. Physical devices have not been tested yet.

## Try the virtual light offline

Inside an installed macOS app (no running daemon, credentials, or hardware needed):

```sh
CL="$HOME/Applications/Coding Lights.app/Contents/Resources/runtime/connect"
"$CL" hardware guide
"$CL" hardware demo
```

From a source checkout (after building `shared` and `daemon`):

```sh
./run pnpm exec node scripts/connect.mjs hardware demo
```

Use `"$CL" hardware simulate` to inspect the raw JSON-line stream.

## Signal protocol

Each stdout line is one UTF-8 JSON object replacing the previous state:

```json
{"version":1,"simulated":true,"signal":"yellow","expires_at_ms":1700000003000}
```

| Field | Meaning |
| --- | --- |
| `version` | Integer `1`; turn off on any unknown version |
| `simulated` | `true` for offline simulations (live drivers should reject simulated frames) |
| `signal` | `red` (problem), `yellow` (needs human), `green` (normal), or `offline` (unreliable) |
| `expires_at_ms` | Absolute Unix ms deadline (~1s cadence, 3s TTL per frame) |

Priority is `red > yellow > green`. This stream carries only the aggregate color—never credentials, paths, or conversation IDs.

## Connect a live receiver

Start from [examples/hardware/indicator.mjs](../examples/hardware/indicator.mjs) (or any language reading stdin lines). Every receiver must **fail dark**: start off, reject unknown versions or expired frames, and turn off on `offline`, broken input, EOF, or shutdown. Devices without an onboard hardware timeout may keep their last color if the computer sleeps or crashes.

Preview the live stream from an installed macOS app, then replace the right side of the pipe with your approved receiver executable:

```sh
"$CL" hardware watch installed | "$CL" hardware preview
```

Press `Control-C` to stop. The helper installs no background service or persistent settings.
