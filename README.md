![Herd — Rex, Herdr and T3 Code](docs/herd.svg)

# Herd

**See which coding agent needs you. Answer it from the terminal.**

Herd is a CLI for sessions in **Rex**, **Herdr** and **T3 Code**. You can keep a Codex build
running in one terminal, check on Claude in another and pick up a thread in T3. Each session
stays where you started it.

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
npx @nathanmauro/herd@0.1.1 demo
```

Once downloaded, the demo runs offline. Its five sessions are fictional. Herd reads no session
data or configuration in demo mode and has no npm dependencies.

To keep Herd in a project, run these commands from the project directory.

```sh
npm install --save-dev @nathanmauro/herd
./node_modules/.bin/herd demo
```

The examples below use `herd` for brevity. If you already have a command by that name,
use `./node_modules/.bin/herd` explicitly. From a source checkout, use `node src/herd.mjs`.

## Start with the tools you use

Live adapters are developed and tested on **macOS**. You only need the backend you want to use.

| Tool    | What Herd talks to                                                          | First command         |
| ------- | --------------------------------------------------------------------------- | --------------------- |
| Rex     | A running Rex server and the `rex` CLI on your path or bundled with Rex.app | `herd overview rex`   |
| Herdr   | Herdr Core through `hc` and the desktop app through `herdr-app`             | `herd overview herdr` |
| T3 Code | The running T3 Code app and its `~/.t3/bin/t3` launcher                     | `herd overview t3`    |

```sh
herd overview                      # Rex and Herdr together
herd overview rex herdr t3 --fresh # Include T3 and bypass the terminal caches
herd --backend rex ls --json       # Detailed rows for one tool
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

Before sending, check the `session` field in a fresh `ls --json` row. You can require that same
agent session to still own the terminal when Herd checks it for delivery.

```sh
herd --backend rex send --expect-session "$session" "$address" -- "Which test failed?"
herd --backend rex sends --unconfirmed
```

An accepted message means the agent took the input. It may still be working on the answer.
Herd never automatically resends an unconfirmed message.

## Know what can change

| Operation                                 | Rex                             | Herdr                     | T3 Code             |
| ----------------------------------------- | ------------------------------- | ------------------------- | ------------------- |
| List, read, last exchange                 | Terminal                        | Terminal                  | Thread              |
| Open a session, send a message            | Yes                             | Yes                       | Yes                 |
| Check the expected session before sending | Yes                             | Yes                       | Thread address only |
| Focus                                     | Requires Rex.app Remote Control | Yes                       | —                   |
| Snapshot and restore                      | Yes                             | Yes                       | —                   |
| Tidy                                      | Preview                         | Preview and guarded apply | —                   |

Run `herd --backend herdr tidy` for a cleanup plan. An idle tab can still hold important work.
Herd looks for evidence that a session has been superseded, explains what it would keep and
rechecks each candidate before acting. Applying a plan requires a [lineage hook](docs/cli.md#hooks).
[Read the safety checks](docs/cli.md#cleanup) before using `--apply`.

**Local data matters.** Rex and Herdr sends store the message body locally for explicit retries.
Session rows, snapshots and transcripts can contain project names, paths and prompts.
[See what Herd reads and writes](docs/cli.md#local-data) before sharing output.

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
