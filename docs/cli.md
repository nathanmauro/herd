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

For a remote Herdr address like `machine/t7`, Herd requires `hc get` to return the full
address. If it returns only `t7`, Herd refuses the send. Local transcripts cannot confirm
the remote session or its receipts. Check the conversation on that machine before retrying.

For a script that replies later, retain both the address and the agent session ID.
Pass the latter as `--expect-session` before the address. Use `--` to separate the message
from options. If the expected identity is missing or disagrees, Herd refuses the send. A held
message is checked again before Herd types it: another session refuses it, and one Herd can't read
keeps it waiting. `herd resend` repeats the check unless you name a target with `--to`.
Even when you give the original address, `--to` drops the check and prints a warning.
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
24 hours, and says what it was still waiting for). Herd refuses to resend a held message.
`herd sends --ack <send-id>` cancels a held message. If typing has started, the command tells
you. The message can still arrive, but if a dialog blocks it again, Herd cancels the retry.
While Herd delivers a held message it blocks duplicate sends and retries. If the worker
stops mid-send, the block expires two minutes after delivery started. Herd never retries
automatically in that case. Check the conversation before choosing `herd resend <send-id>`.
T3 checks the latest user message against the returned message ID and text. It keeps no entry in
this log. If it can't confirm a match, check the thread before trying again.

`send --resume` relaunches an agent that has quit. It reads the session ID from the resume line on
screen. On Rex it takes the launch flags from the newest snapshot that has the session, never from the
screen. Without a snapshot the agent starts with your default settings, and the result says so.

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
**Omitting addresses selects every eligible replaced session.** Finished sessions close only by
address or under `--auto`. Each step rechecks the live tab and
its panes, status, foreground process, focus and recent activity. A changed candidate is skipped.

### Read cursor and unattended runs

New in `0.1.2`. These commands need Herdr.

Herd keeps a read cursor per session in `~/.local/state/herd/cursor.jsonl`: the newest transcript
row that counts as read. A session counts as read when its newest content row is at or behind the
cursor. Prompts, answers and tool traffic are content. System, summary, API-request and
permission-mode rows aren't. The cursor moves two ways.

**By hand.** `herd ack <t…>` moves it to the newest row and sets Herdr's own seen mark. It refuses
an address that isn't in the window, a session that is still working or blocked, and one whose
transcript it can't read.

**From Herdr's seen mark.** Herdr bumps a terminal's turn count when a turn starts, so a look while
the agent was still working doesn't count. Herd uses the mark only after one tidy run noted the
finished turn unseen and a later run found it seen, with keyboard or mouse input on the Mac at some
point after the note. The cursor moves only as far as the note, so rows written later stay unread.
A plain `herd tidy` preview writes these notes and moves the cursor too.

The mark has limits:

- It shows the tab was on screen after the answer finished, and that someone used the Mac after
  Herd's note. The input can come hours before the look. Flipping past the tab is enough.
- A session that was on screen at any point after its turn started never has an unseen turn. It
  stays unread until `herd ack`, and no command lists the sessions waiting for one.
- If Herd can't read the Mac's idle time, the mark never counts.

#### What keeps a finished session open

The plan lists a finished session once it counts as read, with the reason it closes or stays. Tidy
goes through these checks in order:

1. **Read for 30 minutes**, from when Herd recorded the cursor. A new prompt or answer makes the
   session unread again.
2. **No running work.** Tidy asks `pgrep` for the direct children of the agent's process, and any
   child is work except the kinds below. A job the agent detached isn't seen. For a Claude session
   it also reads the transcript, and the files beside it, for a live workflow, a running background
   agent or scheduled work.
3. **Your own prompt.** The last prompt must be in the last 8 MB of the transcript. A Claude
   session whose last prompt another session sent with `herd send` stays open, however old the
   prompt is, because the result belongs to the sender. Tidy can't tell the sender in a Codex or
   Antigravity transcript.
4. **No open question.** A Claude session stays when its last answer ends with a question mark.
5. **No older generation open** in the same lineage.
6. **The checks a replaced session gets.** The agent is still the terminal's foreground process,
   and the session isn't pinned, on screen or named by the protect hook. A pin or a process list
   that tidy can't read counts against closing.

Three kinds of child process aren't work: Claude Code's git watcher, two helpers Codex starts for
itself and its computer use client, and MCP servers. Tidy goes by the name of the program, script,
module or package a child runs: `npx mcp-remote`, `uvx mcp-server-git`, `node mcp-server.mjs`,
`python -m mcp_server_git`, `npx @modelcontextprotocol/server-filesystem` and
`docker run -i mcp/github` are servers. Both `mcp run` and `mcp dev` can run user scripts
and count as work.
A folder name or an argument doesn't count, so a job in
`/code/weather-mcp` is work. Anything tidy can't place is work too. That includes real servers such as
`node ./mcp/server.mjs`, which hold their session open, and any command line that runs over several
lines.

A workflow or background agent is live when it has no end record and wrote a file in the last 15
minutes. Scheduled work is a wakeup whose delay plus 10 minutes hasn't passed, a monitor started in
the last hour, or any call to CronCreate, RemoteTrigger or a tool with "subscribe" in its name,
cancelled or not. Tidy looks for these in the last 8 MB of the transcript.

Tidy doesn't see text typed into a session and not sent.

#### Unattended runs

`herd tidy --auto` applies the plan with nobody reading it back. It closes two kinds of session:

- finished sessions that pass the checks above
- replaced sessions whose lineage record says they handed over and that haven't moved for 30
  minutes. Whether you read the last answer isn't checked, and neither is running work unless the
  record says the session is holding some.

It never acts on tabs that are old by name only, on working or needs-you sessions, or on agents
that exited. It closes at most 8 sessions per run, the least recently active first, and 24 in any 60
minutes, counted from `closed.jsonl`. If it can't read that file it closes none.

Like `--apply`, it needs a [lineage hook](#hooks). To close only finished sessions, use one that
reports no lineage. Put this in `~/.config/herd/hooks.json`:

```json
{ "lineage": ["/bin/sh", "-c", "echo '{}'"] }
```

With that hook `--auto` never closes a session as replaced. It also lets a bare `herd tidy --apply`
close tabs named `old→` on their name alone, so pass addresses to `--apply`.

A run that can't read the lineage hook, the protect hook or which tab is on screen prints a
`stopped:` line and closes nothing.

Right before each close, tidy reads the window again. It skips the session if its tab, panes,
status, foreground program or session changed, if it is on screen, or if it got a new prompt. For a
finished session it repeats the read and running-work checks. It doesn't read the pin or the hooks
again.

No command previews exactly what `--auto` will do. A plain `herd tidy` leaves out the limits and
the extra checks on replaced sessions. To close one read session yourself, name it:
`herd tidy --apply t19`. A bare `--apply` leaves read sessions alone.

`--every N` runs it again N minutes after each run ends, from 1 to 1440, each time in a fresh
process with a 5-minute timeout. Serve it with a process manager so it outlives your shell. The
first run only looks. So does a run that starts more than two intervals after the previous one
started, which is what happens after a sleep. The 30 minutes and the settle hours keep counting
while the Mac sleeps, so a tab can close one interval after you wake it.

#### Settle first

`herd tidy --auto --settle-hours N` settles what `--auto` would close (Herdr's `tab.settle`: out of
the lists, still running, back when shown or when an agent needs you). A tab closes once it is N
hours since tidy logged the settle and since the session last moved, if it is settled then and still
passes every check.

- A session that shares its tab with a pane that stays is left open.
- A tab you bring back stays in the lists until its session moves again.
- A tab you settled by hand is closed the same way. Its clock starts at the first `--auto
--settle-hours` run that finds it passing. Plain `--auto` doesn't wait for a settled tab.
- Settles don't count against the hourly limit, so one run can settle 8 sessions and close 8.

`herd tidy --settle-hours N` without `--auto` previews.

#### The logs

Tidy appends each close it makes to `~/.local/state/herd/closed.jsonl` with the session id, the
transcript path and how it came to count as read. Finished sessions have their working directory
too. Claude and Codex entries carry a resume command, `claude --resume <session>` or
`codex resume <session>`. Run it from that directory. Antigravity entries have no command. Settles
go to `settled.jsonl` beside it. `herd close` writes to neither. A close doesn't
delete the transcript, and `herd search` finds it while it is a plain `.jsonl` file. Codex can later
compress its own to `.jsonl.zst`, which search doesn't read and the logged path doesn't name.

`herd snapshot` saves resumable metadata. `herd restore` previews the launch commands.
`restore --apply` opens sessions. Review the saved paths and launch arguments first and
only use snapshots you trust. The backend chooses where sessions open. Without `--from FILE`,
restore reads the newest Herdr snapshot, even when opening in Rex. To restore a Rex snapshot,
use the `--from` command printed when you saved it.

On Rex, Herd refuses a session or window name that starts with a dash, because `rex` would read it as
an option. That includes a folder name `herd new` would use for the session, so pass `--space`.
`send --resume` opens a window with such a name unnamed instead.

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
`~/.local/state/herd` also holds the read cursor and tidy's close and settle logs. All three have
session ids. The logs add space and tab names, and the close log has transcript paths and working
directories. Herd never trims these files.
Text output leaves out control characters, so a tab name or a transcript can't send your terminal an
escape sequence. `--json` output keeps every string whole and writes those characters as `\u` escapes.
`overview` leaves paths, arguments and transcript text out of its five session fields.
Space and tab titles can still identify a project.

`search` uses ripgrep (`rg`) to search local transcripts. A slash-delimited query is a regular
expression. `recent` also asks T3 for recent threads when the local app is available.
Ordinary T3 listings use a temporary MCP session. Herd requests revocation when done.
The separate `herd t3 auth` consent flow is for interrupts that require an additional grant.
`herd t3 auth revoke` deletes that grant once T3 confirms. Otherwise it fails and keeps the file, so you
can try again.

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
