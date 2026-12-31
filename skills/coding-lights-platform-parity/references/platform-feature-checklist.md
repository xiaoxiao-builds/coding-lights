# Platform Feature Checklist

Use only the sections relevant to the integration or acceptance path. Derive current behavior from canonical project documents and executable evidence; this file stores only reusable review questions.

## Status values

- `Supported`: implemented and verified for the required user path.
- `Partial`: only part of the required path is implemented or verified.
- `Blocked`: the product needs the capability but lacks a reliable signal, API, permission, or deep link.
- `Not applicable`: the platform does not have the concept.

## Review questions

### Identity and lifecycle

- Is project identity derived only from structured cwd, workspace, session, thread, or lifecycle metadata?
- Are generic tool rows, duplicate observations, and disappeared tasks handled correctly?
- Can the adapter distinguish `running`, `idle`, and `inactive` without reading prompt or transcript content?

### Actionable state

- Which authoritative signals prove waiting input, waiting approval, completion confirmation, and failure?
- Can passive activity overwrite an unresolved yellow or red state?
- Does an unchanged polling observation refresh current state without creating diagnostic history?
- Are adapter/source failures visible without blocking the monitored coding tool?

### Jump and acknowledgement

- What is the most precise supported return target: terminal session, desktop thread, app window, or project path?
- Is fallback behavior described honestly?
- For a Coding Lights click, does confirmation require the specific completed task, current generation, and verified arrival at the intended session? Check the window-only and deep-link-only cases separately.
- For direct viewing in the original app, is there exact session/thread and current-completion read or visibility evidence independent of a jump? Can opening another conversation or viewing an old completion leave the new reminder intact?
- Does a new user prompt change the status as new work rather than masquerade as a read confirmation?

### Quota and resource restraint

- Is quota sourced from an explicit structured snapshot rather than inferred text?
- Is quota tool-level metadata rather than a project/task failure?
- Are Coding duration, focus counts, scan/event history, and reminder history absent on disk and in memory?
- Does polling retain only bounded current state, stay silent in normal background operation, and back off when its source fails?

### Privacy and access

- Does the adapter send only the minimum allowlisted metadata?
- Are prompt, reply, transcript body, source code, arbitrary message/raw payloads, credentials, cookies, account data, and private database content excluded?
- Do loopback HTTP/1 routes enforce strict `127.0.0.1` binding, Bearer token, loopback `Host`, and unconditional `Origin` rejection, while desktop UI traffic stays on in-process Tauri IPC?
- Are diagnostics and fixtures safe to share?

### Packaging and platform behavior

- Does installation preserve existing user-owned configuration and fail closed before side effects when preconditions are unmet?
- Are continuous watchers managed through the platform's normal service mechanism?
- Are platform-specific implementations isolated from shared state and UI logic?
- Does the evidence cover rendered UI, focus/jump, autostart, tray, installer, and recovery where those are required?

## Evidence rules

- Cite code plus the narrowest relevant automated test.
- Use fixture evidence for deterministic contracts.
- Use live or real-machine evidence for process, OS UI, focus, autostart, tray, installer, and recovery claims.
- Never promote a status based only on documentation or another operating system.
- Keep unsupported behavior `Partial` or `Blocked` and name one concrete next gap.

## Output

For each in-scope user path, state its status, evidence, and next concrete gap. A compact table is useful for several paths; a narrow bug does not need a full platform release audit. End with changed files, verification results, and remaining user-visible limitations.
