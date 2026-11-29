# Proposal

## Why

The status UI answers "what is the orchestrator working on?", but not "what is
the agent doing right now?". A turn can run for many minutes inside an
ephemeral container or the embedded host, and its live output — assistant text,
tool calls, commands, progress — is discarded. The only durable trace is the
summary comment posted after the turn, so an operator cannot tell whether a
slow turn is progressing, stuck, or about to hit a limit until it ends.

## What Changes

- Runtimes report the agent's live transcript for the turn they are running:
  assistant text, tool calls and results, step and status changes, and usage.
  The reporting seam is optional and does not change the structured turn
  result.
- The embedded OpenCode adapter subscribes to the host's session event stream
  for the turn's session and maps the relevant events into transcript entries.
- The container adapter forwards the same entries through the in-container
  runner over its existing newline-delimited JSON protocol.
- The status UI keeps a single bounded, in-memory transcript for the active
  turn (and the last finished turn until the next starts) and serves it at
  `GET /turn.json`, uncached. The HTML overview renders it and refreshes it
  from that route.
- Transcript responses are redacted with the resolved credentials and capped
  in size, dropping the oldest entries when the cap is reached.
- Enabling `status` now exposes the transcript as well; no separate flag is
  added. Documentation states this more explicitly because a transcript is
  more revealing than repository titles.

Out of scope: transcript history, durable storage, reasoning deltas,
authentication or TLS for the listener, and any change to how workflow phases
are derived.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-runtime`: runtimes report a turn's live transcript through an
  optional observer, for both the embedded and containerized adapters, without
  altering the structured result.
- `status-ui`: the status overview includes a bounded, redacted, ephemeral
  transcript of the current turn, served read-only alongside the existing
  snapshot.

## Impact

- `src/runtime/types.ts`, `src/runtime/opencode/client.ts`: a per-turn output
  callback alongside `onUsage`.
- `src/runtime/opencode/sdk-host.ts`: session event subscription and event
  mapping.
- `src/runtime/opencode/container-client.ts`, `src/runner.ts`: one additional
  normalized event in the runner protocol.
- `src/orchestrator/engine.ts`: register and finish the turn around
  `runtime.run`.
- `src/service.ts`, `src/index.ts`: wire one bounded transcript store into the
  pollers and the status server.
- `src/status/server.ts`, `src/status/snapshot.ts` (or a new module): the
  `/turn.json` route, page rendering, redaction, and caps.
- `README.md`, `docs/configuration.md`: state that the status UI can expose a
  live transcript.
- Tests: runtime adapters, runner protocol, engine registration, store bounds,
  server routing, redaction, and container/in-process parity.
