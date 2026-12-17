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
observed. `held` means a Herdr target had a dialog open, such as a question picker: nothing
was typed, and a background drainer types the message once the dialog closes (it fails after
24 hours). Never resend a held message. A timeout can leave a delivery uncertain. Check the
conversation before choosing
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
lineage information. A [lineage hook](#hooks) supplies that lineage. With no hook, Herd can
recognize legacy `old→` and `hold→` names for review and refuses to apply the plan. A
[protect hook](#hooks) can name sessions in use, and `close` and `tidy` leave those open.

Apply only after reviewing the plan. Pass the exact addresses you reviewed after `--apply`.
**Omitting addresses selects every eligible candidate.** Each step rechecks the live tab and
its panes, status, foreground process, focus and recent activity. A changed candidate is skipped.

### Read cursor and unattended runs

Herd keeps a read cursor per session in `~/.local/state/herd/cursor.jsonl`: the newest
transcript row the user has seen. A session is read when nothing in its transcript is newer.
The cursor moves when `herd ack <t…>` says the user has taken a result in, or when Herdr's
seen mark provably came after the answer: Herdr bumps a terminal's turn count when a turn
starts, so a look while it was still working doesn't count. Herd counts the mark only after it
saw that finished turn unseen, or while the tab is on screen.

The plan lists finished sessions the user has read. One read for 30 minutes, quiet for 15, with
no child process or live workflow, passes the same checks as an old session.

`herd tidy --auto` applies the plan without a read-back: replaced sessions whose lineage record
says they handed over, and finished sessions read for 30 minutes. It never acts on old tabs
known by name only, unread, working or needs-you sessions, or agents that exited. It closes at
most 8 per run. `--every N` repeats it every N minutes, each run in a fresh process; serve it
with a process manager rather than a shell. Every close goes to
`~/.local/state/herd/closed.jsonl` with its session id and transcript, so `herd search` finds
it and `claude --resume <session>` reopens it.

`herd tidy --auto --settle-hours N` settles first: whatever `--auto` would close is settled
instead (Herdr's `tab.settle`: out of the lists, still running, back when shown or when an agent
needs you). A tab closes only after it has stayed settled, with nothing moving in it, for N
hours. A tab tidy settled that the user brings back stays in the lists until it moves again. A
tab settled by hand starts its clock when tidy first sees it. Settles go to
`~/.local/state/herd/settled.jsonl`; closes still go to `closed.jsonl` and count against the
hourly limit, settles don't. `herd tidy --settle-hours N` without `--auto` previews.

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

| Variable                           | Purpose                                                              |
| ---------------------------------- | -------------------------------------------------------------------- |
| `HERD_REX_BIN`, `HERD_REX_SERVER`  | Choose a Rex binary or server. Herd disables Rex autostart.          |
| `T3CODE_HOME`, `T3_BIN`            | Override the T3 home or launcher                                     |
| `HERD_ROWS_MS`                     | Set the row cache lifetime in milliseconds. Zero always reads fresh. |
| `HERD_CACHE_DIR`, `HERD_STATE_DIR` | Isolate cache and state, useful for testing a second checkout        |
| `HERD_TRANSCRIPT_ROOTS`            | JSON array of agent home directories                                 |
| `HERD_NO_VERIFY=1`                 | Skip background receipt checks during unrelated commands             |
| `HERD_LINEAGE_HOOK`                | Path of the lineage hook; overrides `hooks.json`                     |
| `HERD_PROTECT_HOOK`                | Path of the protect hook; overrides `hooks.json`                     |
| `HERD_SPAWN_GUARD`                 | Path of the spawn guard hook; overrides `hooks.json`                 |
| `NO_COLOR`                         | Disable color in the overview                                        |

Local process inspection on macOS uses `lsof`, `sqlite3` and a small Python 3 helper for
Rex argument boundaries. Incomplete process information can limit identity checks and restore.

## Hooks

Hooks are optional programs Herd asks before it closes or opens tabs. None ship with Herd,
and none run unless you configure them. Set each one by env var, or in
`~/.config/herd/hooks.json`:

```json
{
  "lineage": "/usr/local/bin/my-lineage",
  "protect": ["/usr/local/bin/my-voice", "status", "--json"],
  "spawnGuard": "/usr/local/bin/my-launch-policy"
}
```

A hook is an absolute path, or an argv array whose first item is one. Herd appends its
request to that argv. A configured hook that is missing, not absolute or fails makes the
command that needs it stop, and nothing is closed or opened. The env var wins over the file.

| Hook         | Herd runs                      | It must print                                                       |
| ------------ | ------------------------------ | ------------------------------------------------------------------- |
| `lineage`    | `terminals --json`             | An object keyed by terminal address (below)                         |
| `lineage`    | `status --session <id> --json` | `{ "session": … }` with the held work still in flight (below)       |
| `protect`    | the argv as configured         | `{ "phase": "on", "session": { "pane_id", "session_id" } }`         |
| `spawnGuard` | `--check '<tab.new command>'`  | Anything to allow; a line starting `BLOCK:` refuses with its reason |

- A `terminals --json` record names the live `session`, its `lineage`, an integer `generation`
  and a `state`. Herd keeps the newest generation of each lineage open; `state: "holding"`
  marks a tab kept alive for work its successor waits on.
- For held work, `status --session <id> --json` must report the session and its in-flight
  items. Herd protects a tab when that evidence is incomplete.
- The protect hook's `phase` is `on`, `off` or `failed`. Under `on`, `pane_id` is the Herdr
  terminal or `rex:block:<uuid>`, and Herd leaves that pane and session open. Any other phase
  stops `close` and `tidy`.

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
