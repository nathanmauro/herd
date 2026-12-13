# Herd CLI

```text
herd [--backend rex|herdr|t3] <command> [options]
herd overview [rex herdr t3] [--fresh] [--json]
herd demo [--json]
```

`herd --help` lists the common commands. `herd --backend rex backend` prints the full
capability table without requiring a running server. Run it with `herdr` or `t3` to compare.

## Overview

`herd overview` reads Rex and Herdr in that order. Specify any subset to choose the sources
and their display order. `herd overview rex t3` includes the latest top-level T3 threads
alongside the active Rex agents. Add `--fresh` to bypass the ten-second terminal caches.

The JSON form is designed for small clients. Every source contains either `sessions` or `error`.
A successful empty list means the backend answered and had no matching sessions. If a source
fails, keep the other results and check exit code `5`. Run `herd --backend <name> ls`
for the underlying diagnostic.

```json
{
  "demo": false,
  "sources": [
    {
      "backend": "rex",
      "sessions": [
        {
          "address": "rex:a71a5002",
          "status": "blocked",
          "agent": "claude",
          "space": "Atlas",
          "title": "Pathfinding"
        }
      ]
    },
    { "backend": "herdr", "error": "backend unavailable" }
  ]
}
```

The human view calls a blocked session **needs you**. Scripts should use the status field.
Treat unknown status as unknown. For example, this pipeline prints the addresses waiting for
input in the offline demo, using `jq`.

```sh
herd demo --json |
  jq -r '.sources[] | .sessions[]? | select(.status == "blocked") | .address'
```

## Addressing

An address identifies a terminal or thread. The `session` field in a terminal's detailed
`ls --json` row identifies the agent conversation currently running there. A terminal can
outlive several conversations.

| Source  | Example address | Meaning                                                              |
| ------- | --------------- | -------------------------------------------------------------------- |
| Rex     | `rex:a71a5002`  | Unique prefix of a block ID. Full `rex:block:<uuid>` also works.     |
| Herdr   | `t14`           | Core terminal. `hc:t14` is equivalent.                               |
| T3 Code | `t3:c0ffee01`   | Thread ID or unambiguous short ID. Prefer the full ID from overview. |

For a script that replies later, retain both the address and the agent session ID.
Pass the latter as `--expect-session` before the address. Use `--` to separate the message
from options. If the expected identity is missing or disagrees, Herd refuses the send.
T3 threads have their own identity and reject this terminal-only option.

```sh
herd --backend herdr ls --fresh --json
herd --backend herdr get "$address" --json
herd --backend herdr send --expect-session "$session" "$address" -- "$message"
```

`herd sends --unconfirmed` follows deliveries on Rex and Herdr. `sent` means transport
was attempted, `queued` means input is waiting and `accepted` means a matching intake was
observed. A timeout can leave a delivery uncertain. Check the conversation before choosing
`herd resend <send-id>`. T3 checks the thread directly and keeps no entry in this log.

## Cleanup

```sh
herd --backend herdr tidy --json
herd --backend rex tidy
herd --backend herdr close "$address" --dry
```

**Tidy previews by default.** An old session is a predecessor in a chain of replacements.
Herd keeps the newest open generation. The report separates proposed actions, skipped
sessions, idle agents and tabs whose agents have already exited. A preview can return a
nonzero status with a useful JSON report. Inspect `stopped`, `warnings` and `counts`.

Rex offers a preview because the server cannot establish which tab the desktop app is
showing. T3 has no terminal cleanup command.

Herdr can apply a plan when running inside a known Herdr terminal with reliable focus and
lineage information. The optional `context-guard` integration supplies that lineage. It is
external to this repository. With no provider, Herd can recognize legacy `old→` and `hold→`
names for review and refuses to apply the plan.

- `terminals --json` must return an object keyed by terminal address. A record identifies the
  live `session`, its `lineage`, integer `generation` and `state`.
- For held work, `status --session <id> --json` must report the session and its in-flight work.
  Herd protects a tab when that evidence is incomplete.
- When configured, Bosun's active voice session is protected too.

Apply only after reviewing the plan. Pass the exact addresses you reviewed after `--apply`.
**Omitting addresses selects every eligible candidate.** Each step rechecks the live tab and
its panes, status, foreground process, focus and recent activity. A changed candidate is skipped.

`herd snapshot` saves resumable metadata. `herd restore` previews the launch commands.
`restore --apply` opens sessions. Review the saved paths and launch arguments first and
only use snapshots you trust.

## Local data

| Location                             | Purpose                                                      |
| ------------------------------------ | ------------------------------------------------------------ |
| `~/.config/herd/backend`             | Optional one-word default for single-backend commands        |
| `~/.cache/herd`                      | Session rows and the transcript index                        |
| `~/.local/state/herd`                | Send records, full sent texts, snapshots and restore journal |
| `~/.claude`, `~/.codex`, `~/.gemini` | Existing agent transcripts read for history and receipts     |
| `~/.config/t3d/grant.json`           | Optional T3 consent grant created by `herd t3 auth`          |

Keep these files and raw command output private. A local send log can include the entire
message. Snapshots and detailed terminal inspections may include launch arguments.
`overview` leaves paths, arguments and transcript text out of its five session fields.
Space and tab titles can still identify a project.

`search` uses ripgrep (`rg`) to search local transcripts. A slash-delimited query is a regular
expression. `recent` also asks T3 for recent threads when the local app is available.
Ordinary T3 listings use a temporary MCP session. Herd requests revocation when done.
The separate `herd t3 auth` consent flow is for interrupts that require an additional grant.

## Configuration

All overrides are optional. Use absolute paths for executables and directories.

| Variable                           | Purpose                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| `HERD_REX_BIN`, `HERD_REX_SERVER`  | Choose a Rex binary or server. Herd disables Rex autostart.                  |
| `T3CODE_HOME`, `T3_BIN`            | Override the T3 home or launcher                                             |
| `HERD_ROWS_MS`                     | Set the row cache lifetime in milliseconds. Zero always reads fresh.         |
| `HERD_CACHE_DIR`, `HERD_STATE_DIR` | Isolate cache and state, useful for testing a second checkout                |
| `HERD_TRANSCRIPT_ROOTS`            | JSON array of agent home directories                                         |
| `HERD_NO_VERIFY=1`                 | Skip background receipt checks during unrelated commands                     |
| `HERD_GUARD_CLI`, `HERD_BOSUN_BIN` | Override the optional lineage and voice integrations                         |
| `HERD_SPAWN_GUARD`                 | Select a launch policy for `new`. A missing configured policy blocks launch. |
| `NO_COLOR`                         | Disable color in the overview                                                |

Local process inspection on macOS uses `lsof`, `sqlite3` and a small Python 3 helper for
Rex argument boundaries. Incomplete process information can limit identity checks and restore.

## Exit codes

| Code | Meaning                                                          |
| ---- | ---------------------------------------------------------------- |
| 0    | Command completed. For sends, check the reported delivery state. |
| 1    | Operation failed or a safety check stopped the plan              |
| 2    | Invalid invocation or configuration                              |
| 3    | Operation unsupported on this backend                            |
| 4    | Operation not yet implemented for this backend                   |
| 5    | Backend unavailable or overview incomplete                       |
| 6    | Address belongs to another backend                               |

Use [the replay tests](../tests) for examples of full command responses and the underlying
adapter calls.
