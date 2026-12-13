# Contributing to Herd

A useful change usually starts with a small reproducible transcript or a pair of fake terminal
responses. Use fictional messages, paths and identifiers. Keep actual session data, tokens,
snapshots and local configuration out of issues and patches.

## Run the checks

Use Node.js 22 or newer, npm and ripgrep on macOS. No package installation or running agent
is required. The replay harness gives each CLI process a scratch home and fake adapters.

```sh
node src/herd.mjs demo
npm test
npm run test:package
```

The package check packs the source, inspects the file list and installs the tarball offline
in a temporary project. It invokes the installed executable outside the checkout.

## Where to start

- [Command selection](src/backend.mjs) validates the backend and target. [Dispatch](src/commands.mjs)
  selects the implementation. A missing capability must leave every other backend alone.
- [Overview](src/overview.mjs) projects each source into five display fields. Its offline demo
  uses the same projection. Keep private fields out of both the text and JSON views.
- [Fleet](src/fleet.mjs) plans cleanup from plain data. [Tidy](src/tidy.mjs) gets the live facts
  and rechecks the plan before each action.
- [Outbox](src/outbox.mjs) matches receipts. Keep transport, queueing and acceptance distinct.
  A single intake can confirm at most one send.

For an adapter change, add a replay that checks both the result and the calls made. For
refusals, assert the absence of writes. For new output, include a case that runs without color.

Herdr replay fixtures are generated. Regenerate them only for an intentional output change
and review every changed line.

```sh
UPDATE_GOLDEN=1 node --test tests/replay-herdr.test.mjs
git diff -- tests/fixtures/replay
```
