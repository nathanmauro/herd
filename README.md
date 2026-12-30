![Herd — Rex, Herdr and T3 Code](docs/herd.svg)

# Herd

**See which coding agent needs you. Answer it from the terminal.**

Herd is a CLI for sessions in **Rex**, **Herdr** and **T3 Code**. You can keep a Codex build
running in one terminal, check on Claude in another and pick up a thread in T3. Each session
stays where you started it.

**The demo needs Node.js 22 or later.** It needs no accounts or agent apps. For live sessions
you also need Rex, Herdr or T3 Code running. The live adapters are tested on macOS. You can use
Claude Code or Codex independently. Set up and sign in to the agent you want to use. Herd needs
no separate account.

```text
HERD   DEMO   /   5 sessions

Rex
  ● working     rex:a71a5001    codex       Atlas / Terrain tiles
  ● needs you   rex:a71a5002    claude      Atlas / Pathfinding

Herdr
  ● working     t14             claude      Relay / Clock drift
  ● done        t19             codex       Relay / Replay tests

T3 Code
  ● running     t3:c0ffee01     thread      Prism / Color profiles
```

## Take it for a spin

With **Node.js 22+**, try [Herd on npm](https://www.npmjs.com/package/@nathanmauro/herd)
without a global install.

```sh
npx @nathanmauro/herd@0.1.2 demo
```

Once downloaded, the demo runs offline. Its five sessions are fictional. Herd reads no session
data or configuration in demo mode and has no npm dependencies.

To keep Herd in a project, run these commands from the project directory.

```sh
npm install --save-dev @nathanmauro/herd
./node_modules/.bin/herd demo
```

The examples below use `herd` for brevity. A project install gives you
`./node_modules/.bin/herd`. Use that path in place of `herd` so you run this copy.
From the root of a source checkout, use `node src/herd.mjs`. No install step is needed.

Run `herd --help` for the command list. To remove the project copy, run
`npm uninstall --save-dev @nathanmauro/herd`. npm keeps its cache and can leave project files
and empty directories. Neither uninstalling nor removing a checkout clears Herd's
[local data](docs/cli.md#local-data), including saved messages.

## Start with the tools you use

Choose one row. The app and its command-line tools are separate from the Herd package.
With the default settings, running `herd` alone asks Herdr for a list.

| Tool    | What Herd talks to                                                          | First command         |
| ------- | --------------------------------------------------------------------------- | --------------------- |
| Rex     | A running Rex server and the `rex` CLI on your path or bundled with Rex.app | `herd overview rex`   |
| Herdr   | Herdr Core through `hc` and the desktop app through `herdr-app`             | `herd overview herdr` |
| T3 Code | The running T3 Code app and its `~/.t3/bin/t3` launcher                     | `herd overview t3`    |

The Rex adapter targets API revision 31. For Herdr, check that `hc ls --json` and
`herdr-app ls` both work. For T3, open the app first. It must support temporary MCP sessions.
Minimum app releases are unverified. See the [CLI guide](docs/cli.md#configuration) for local
tools used to read process and session details. On Rex and Herdr, `herd new` starts Claude Code
by default. Use `herd new . -- codex` to start Codex instead. Check that your chosen command
works in the target terminal first. An opened tab alone doesn't tell you the agent started.

```sh
herd overview                      # Rex and Herdr together
herd overview rex herdr t3 --fresh # Include T3 and bypass the terminal caches
herd --backend rex ls --fresh --json # Detailed rows for one tool
herd --backend rex backend         # Ask what this adapter supports
```

`overview` only lists sessions. It keeps healthy results visible when another tool is down and
exits with code `5`. Add `--json` for a small, predictable [response](docs/cli.md#overview).

Commands that target a session use **one backend per call**. Choose it with `--backend` before the
command. The default is Herdr unless `~/.config/herd/backend` contains `rex`, `herdr` or `t3`.
Herd refuses an address from another backend.

## Follow one conversation

Copy a live address from your own list. For example, if Rex shows `rex:a71a5002`, inspect it with

```sh
herd --backend rex last rex:a71a5002
herd --backend rex read rex:a71a5002 --lines 24
```

Before sending, set `address` and `session` from the **same** fresh row. Use the full session ID.
If it is missing, Herd can't verify the conversation. Tab names can repeat. Replace both example
values below. On Herdr, if a dialog delays delivery, Herd checks the session again when it closes.

```sh
address='rex:a71a5002'
session='replace-with-the-full-session-id'
herd --backend rex send --expect-session "$session" "$address" -- "Which test failed?"
herd --backend rex sends --unconfirmed
```

An accepted message means the agent took the input. It may still be working on the answer.
Herd never automatically resends an unconfirmed message. Check the conversation before you
[retry a send](docs/cli.md#addressing). Naming a target with `resend --to` drops the session check.

## Know what can change

| Operation                                 | Rex                             | Herdr                     | T3 Code             |
| ----------------------------------------- | ------------------------------- | ------------------------- | ------------------- |
| List, read, last exchange                 | Terminal                        | Terminal                  | Thread              |
| Open a session, send a message            | Yes                             | Yes                       | Yes                 |
| Check the expected session before sending | Yes                             | Yes                       | Thread address only |
| Focus                                     | Requires Rex.app Remote Control | Yes                       | —                   |
| Snapshot and restore                      | Yes                             | Yes                       | —                   |
| Tidy                                      | Preview                         | Preview and guarded apply | —                   |
| Mark read, unattended tidy                | —                               | Yes                       | —                   |

Run `herd --backend herdr tidy` for a cleanup plan. An idle tab can still hold important work.
Herd looks for evidence that a session has been superseded, explains what it would keep and
rechecks each candidate before acting. Applying a plan requires a [lineage hook](docs/cli.md#hooks).
[Read the safety checks](docs/cli.md#cleanup) before using `--apply`.

**Local data matters.** Rex and Herdr sends store the message body locally for explicit retries.
Session rows, snapshots and transcripts can contain project names, paths and prompts.
[See what Herd reads and writes](docs/cli.md#local-data) before sharing output.

## Close what you've read

New in `0.1.2`. It needs Herdr, the default backend, and a [lineage hook](docs/cli.md#hooks): a
program that tells Herd which sessions a newer one has replaced. To close only finished sessions,
paste in the guide's [one-line hook](docs/cli.md#unattended-runs), which reports none.

Idle time can't tell Herd which finished sessions to close, because an idle tab can hold an answer
you haven't read. So Herd keeps a read cursor for each session: the newest line of its transcript
that counts as read. A finished session becomes a candidate only when nothing in its transcript is
newer than that.

```sh
herd tidy                  # List each candidate, and why it would close or stay
herd ack t19               # Count the session at address t19 as read
herd tidy --auto           # Close what passes the checks, with nobody watching
herd tidy --auto --every 5 # Repeat 5 minutes after each run; the first closes nothing
```

A plain `tidy` closes nothing, but it does update the read cursor. Add `--settle-hours 4` to an
`--auto` command to take a tab out of Herdr's lists first. Its session keeps running, and the tab
closes after 4 hours with no activity in the session.

`herd ack` moves the cursor by hand. The Herdr app can move it too, because it marks an agent's turn
as seen when its tab is on screen. A glance while the agent is still working counts there, before
there is an answer. So Herd trusts the mark only when one tidy run found the finished turn unseen, a
later run finds it seen, and someone used the keyboard or mouse after the first run. That shows the
tab was on screen after the answer. It doesn't show you read it. A session you watched finish was
never unseen, so it waits for `herd ack`.

A session that counts as read stays open for 30 more minutes. Among other checks, it also stays
while:

- it's pinned or on screen
- its agent has a child process that may be a job. MCP servers Herd knows by name don't count.
- a workflow, background agent or scheduled wakeup is pending (Claude only)
- its last answer ends with a question mark (Claude only)
- its last prompt came from another session through `herd send` (Claude only)

If your hook reports replaced sessions, `--auto` closes those too, once the hook says their work was
handed over and they've been quiet for 30 minutes. It doesn't check that you read their last answer.

Herd can't see text you typed and haven't sent. It closes at most 8 sessions a run and 24 an hour,
and logs each one with its transcript path. For Claude and Codex the log has a resume command too.

I've run this as a service on my own Mac since December 13, 2026, every 5 minutes, with
`--settle-hours 4` since December 17. By the end of December 21 (UTC) it had closed 146 sessions:
72 Claude, 37 Codex and 37 Antigravity. Of those, 126 counted as read from Herdr's mark and 18 from
`herd ack`. The other 2 had been replaced by a newer session. The rules changed while it ran, so
the counts cover more than one version of them.

I don't know how many of the 146 I'd have kept open. The nearest check I have is whether I picked
one back up, which would add a dated line to its transcript after the close. None of the 146 has one.

The [CLI guide](docs/cli.md#read-cursor-and-unattended-runs) goes through the checks in order and
says what each one can't see. The tests are in [tests/tidy.test.mjs](tests/tidy.test.mjs).

## Around Herd

- **Away from your desk?** [Rex App](https://github.com/nathanmauro/rex-app) lets you read and
  answer Rex and Herdr sessions from a phone, tablet or second Mac. It uses its own bridge.
- **Want to see Tidy in motion?** [Salvo](https://github.com/nathanmauro/salvo) turns sessions
  into a solar system. Its offline demo sends old sessions into a black hole.
- **Wondering why `--expect-session` exists?** The field manual's
  [reply race](https://github.com/nathanmauro/agent-field-manual/tree/main/examples/reply-race)
  replays six offline cases where a reply meets a tab that changed owner.
- **Picking up yesterday’s work?** [turnfold](https://github.com/nathanmauro/turnfold) reads the
  commands and output in your transcripts. [Black Box](https://github.com/nathanmauro/black-box)
  keeps the decisions and handoffs you want the next agent to find.

The [Agent Field Manual](https://github.com/nathanmauro/agent-field-manual) explains how I
coordinate agents. Its [sample handoff](https://github.com/nathanmauro/agent-field-manual/blob/main/examples/durable-handoff/handoff.md)
shows what to leave behind when a session ends.

[CLI guide](docs/cli.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE) ·
[Notes and measurements](https://nathanmauro.io)
