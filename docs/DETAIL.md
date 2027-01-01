# Admin elevation (admin_pwsh)

Run PowerShell as administrator from DSH with **one UAC confirmation**: turn on the elevation switch, approve the single UAC prompt, and every `admin_pwsh` call afterwards runs elevated without further prompts.

## Usage

1. Elevation is **per session and defaults to off**. In the composer tool row (below the conversation, beside the sandbox permission picker), click the **Admin** toggle to enable it for the current session only. Turning it on shows one UAC prompt (PowerShell, published by Microsoft Windows); click **Yes**. While the prompt is pending the toggle reads "UAC…" and can be clicked again to cancel. The on-state tooltip carries the same-user risk notice.
   Alternatively, leave the switch off and let the agent call `admin_pwsh`: the standard approval card (same seam as ordinary command review) asks you to **Allow once**, **Enable for this session**, or **Reject**. Allow-once elevates just that call and reclaims the broker afterwards when no session needs it; enabling flips this session's switch.
2. The `admin_pwsh` tool appears in the agent's tool list. Use it exactly like `pwsh`:

   - `description` / `command` (required), `workdir`, `timeoutMs` (default 120000, cap 600000), `run_in_background`.
   - Foreground commands that outlive their timeout move to background jobs; collect with `job_output`, stop with `job_kill`.
   - Non-zero exits report `[exit code: N]`; a force-killed command settles as `[exit code: 1]`.

3. Turn the toggle off when finished. The broker stops immediately.

`admin_pwsh` has no `sandbox_permissions` / `justification` arguments: broker execution is never confined by the DSH file sandbox. In **read-only** sessions the tool refuses to run. Under **Auto review**, every call is reviewed like any other tool call.

## How it works

- Turning the switch on launches `broker.js` (zero-dependency Node) through `Start-Process -Verb RunAs` — the one UAC prompt. The broker listens on `127.0.0.1` with a random port and a per-launch Bearer token, and executes commands in fresh `pwsh -NoProfile -NonInteractive -Command` processes with the administrator token.
- The Host plugin heartbeats the broker; the broker exits (killing its command process trees) when DSH exits or heartbeats stop for 90 seconds. Turning the switch off shuts it down explicitly.
- Session switches are in-memory and default to off on every host start. The broker lives while any session switch is on or an approved one-shot command is still running, and shuts down when the last need ends. A live broker from the same run is reconnected without a new prompt.
- Commands are audited to `%LOCALAPPDATA%\dsh-auto-uac\audit.log` (timestamp, command, cwd, exit code). The broker token lives only in `%LOCALAPPDATA%\dsh-auto-uac\broker.json` for the current run.

## Security considerations — read before enabling

While the broker runs, it is a **local elevation endpoint**: any process of the same Windows user (including a malicious one) can call it directly, bypassing DSH and its review entirely. Loopback binding and the token keep *other users* out; they do not protect against same-user processes. This is the inherent trade-off of "one UAC, then no prompts" (comparable to gsudo's credentials cache).

- Keep the switch **off by default**; enable it only for tasks that genuinely need administrator privileges, and turn it off afterwards.
- The broker executes arbitrary commands by design (parity with `pwsh` is the feature); there is no command whitelist.
- Auto review still gates each `admin_pwsh` call inside DSH, but it is a model judgment, not a security boundary against direct broker access.

## Limitations

- Windows only (the broker resolves `pwsh` / Windows PowerShell 5.1).
- Output is kept in memory (8 MiB per stream, head dropped beyond that); unlike `pwsh`, no full-output spill file is written — truncation is reported as `[output truncated; full output: (unavailable)]`.
- One broker per Windows user session; a second DSH instance reconnects to the same broker while it is live.
- The broker does not survive DSH exit; long background commands are killed when DSH exits or the switch is turned off.
