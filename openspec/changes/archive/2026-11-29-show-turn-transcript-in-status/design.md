# Design

## Context

See `proposal.md` for motivation and the two delta specs for required behavior.
The current state that shapes the approach:

- `AgentRuntime.run` receives a `TurnRequest` and reports usage through
  `onUsage` (`src/runtime/types.ts`). Nothing reports intermediate output.
- `EmbeddedOpenCodeClient` creates one session per turn and keeps only the final
  assistant text and usage (`src/runtime/opencode/sdk-client.ts`). Its host
  interface exposes `createSession`, `runPrompt`, and `close`.
- `createEmbeddedHostFactory` builds that host from `@opencode/sdk`. The SDK
  exposes `event.subscribe({ types, signal })`, an ordered `AsyncIterable` of
  session events including `session.text.delta`, `session.reasoning.delta`,
  `session.tool.called`, `session.tool.success`, `session.tool.failed`,
  `session.step.started`, `session.step.ended`, `session.usage.updated`, and
  `session.idle`.
- `ContainerOpenCodeClient` runs `docker run --rm -i` with the compiled runner
  and reads newline-delimited events (`ready`, `usage`, `result`, `error`) from
  stdout (`src/runtime/opencode/container-client.ts`, `src/runner.ts`).
- The status server serves a provider-derived snapshot at `/` and
  `/status.json`, cached for a short refresh interval (`src/status/server.ts`,
  `src/status/snapshot.ts`). It holds no turn state.
- Turns run one at a time: the poll loop drives repositories sequentially and
  awaits each turn, so one current-turn slot is sufficient.
- Resolved credentials are available to the status server and are redacted from
  every response today (`src/logging.ts`).

## Goals / Non-Goals

**Goals:**

- Show the active turn's assistant text, tool calls and results, step changes,
  and usage on the status page, for both in-process and containerized turns.
- Keep the transcript bounded, ephemeral, and read-only.
- Preserve the existing provider-derived overview and its cache untouched.

**Non-Goals:**

- Transcript history, persistence across restarts, or per-workflow archives.
- Reasoning deltas, raw host or container diagnostics, or `docker logs`.
- Authentication, TLS, or a second listener.
- Any change to phase classification or workflow decisions.

## Decisions

### Report output through a per-turn observer

`TurnRequest` and `OpenCodeSkillRequest` gain an optional
`onOutput(entry: TurnOutput) => void` alongside `onUsage`. The engine passes it
per turn, so a shared runtime instance needs no per-repository state. The
observer is optional: without it, adapters behave exactly as today.

*Alternatives considered.* Emitting on the injected logger would conflate
operator diagnostics with agent output and would not survive the container
boundary. Making output part of the structured result would only report it
after the turn, defeating the purpose.

### Normalize transcript entries at the adapter boundary

Define a small, stable union rather than forwarding raw SDK events:

- `text` - assistant text fragment
- `tool` - tool name and truncated input
- `tool-result` - tool name and success or failure detail
- `status` - step, retry, permission, or limit notice
- `usage` - reported usage

The SDK adapter maps SDK events to this union in one place. The container
runner carries the same union over its protocol, so the host side does not
depend on SDK event shapes. Raw SDK payloads are large and versioned; a
normalized shape keeps the status module and the runner protocol independent of
the SDK's generated types.

*Alternatives considered.* Forwarding raw SDK events would preserve maximum
detail, but it couples the runner protocol and the status UI to the SDK's event
schema and carries much more data than the page needs. Reasoning is excluded at
the mapping step.

### Subscribe to session events inside the host adapter

`createEmbeddedHostFactory` adds an event subscription for the turn's session
before prompting. The pump filters events by `sessionID`, maps them to entries,
and stops on that session's `session.idle`; text deltas arrive before the idle
event, so draining to idle preserves ordering. The turn's abort signal also
stops the subscription, and a failing turn stops it in the same cleanup path.
The pump promise is awaited before returning so trailing entries are not lost.

A host-wide subscription is used because the SDK exposes events globally;
filtering by `sessionID` is sufficient since the adapter creates one session per
turn.

### Extend the runner protocol with one event

The runner adds `{ type: 'output', entry }` to its newline-delimited stdout.
The runner subscribes through the same embedded client and writes each entry;
the host parser validates and forwards it to `request.onOutput`. The compiled
runner is mounted from the orchestrator at run time, so host and container
always share the same protocol version. Entry coalescing happens in the store,
not in the runner, so the protocol stays simple.

*Alternatives considered.* Forwarding raw container stderr was rejected: OpenCode
hosts are silent by default, stderr carries diagnostics rather than the agent
transcript, and it does not exist in the embedded path.

### One bounded, in-memory turn transcript

A small store in `src/runtime/transcript.ts` owns one active slot:

```
TurnTranscript {
  repositoryKey, pullRequest, issue?, skill, branch,
  attempt, startedAt, endedAt?, status: 'running' | 'finished' | 'failed',
  entries: TranscriptEntry[], truncated: boolean
}
```

The store coalesces consecutive `text` fragments into one block so token-level
deltas do not become token-level rows. It caps total characters and entry count;
when the cap is reached it drops the oldest entries and sets `truncated`, which
the status response exposes. Starting a turn replaces the previous slot, so the
last finished turn remains visible until the next starts. Nothing survives a
process restart.

If a turn is retried, the store records the attempt number and keeps a status
entry marking the retry, so two attempts are not silently merged.

*Alternatives considered.* A durable transcript or per-workflow history would
add storage and retention requirements far beyond "current turn". Keeping every
turn's output in memory would grow without bound.

### Register around the turn, not inside the runtime

`WorkflowEngine.runTurn` registers the turn before provisioning and finishes it
in a `finally`, so the page shows the workflow context while the workspace is
being prepared and reports a failure even when the sandbox or push fails before
or after the agent. Entries begin when the runtime reports them.

The store is created in `src/index.ts` (the composition root that starts the
status listener), passed to `createService` as a service option, and forwarded
to the pollers; the same instance is passed to the status server. `src/run.ts`
needs no change because it only builds the runtime.

### Serve the transcript from a separate uncached route

`GET /turn.json` returns the transcript store's current slot. It is served
without the snapshot cache and without provider reads, so new entries appear on
the next request. `/status.json` remains provider-only and cached.

The HTML page renders the transcript section server-side on load and includes a
small inline script that polls `/turn.json` and replaces the section's content.
Polling avoids holding connections open (no SSE) and matches the existing
dependency-free server; only the transcript refreshes, so the overview's
provider cache is not disturbed. HTML escaping and the existing `redact()` are
applied to every entry.

*Alternatives considered.* SSE would lower latency but adds connection
lifecycle, heartbeat, and shutdown handling to a deliberately minimal server.
Including the transcript in `/status.json` would tie it to the provider cache
and force provider reads to refresh output.

### No new configuration switch

The transcript is available whenever `status.enabled` is true, as agreed during
exploration. The docs will state that enabling the status UI now exposes agent
transcripts, not only repository titles, and that the listener remains
unauthenticated and loopback-bound by default. Operators exposing it remotely
must keep it behind a TLS-terminating reverse proxy.

## Risks / Trade-offs

- **[Sensitive output is exposed]** The transcript may include file contents,
  commands, and code the agent read. Mitigation: redact resolved credentials,
  keep the loopback default, document the exposure, and keep no history.
- **[Event volume and memory]** Token-level deltas and large tool outputs can be
  large. Mitigation: coalesce text, truncate tool input and result detail, and
  cap the transcript with explicit truncation.
- **[Dropped trailing events]** Stopping the subscription too early could lose
  the last text. Mitigation: drain to `session.idle` and await the pump before
  returning; abort the subscription on failure and await cleanup.
- **[SDK event drift]** Event names or payloads may change across SDK versions.
  Mitigation: map defensively, ignore unknown event types, and cover the mapping
  with a fake-host test.
- **[Runner protocol chatter]** Forwarding every delta could produce many
  stdout writes. Mitigation: the runner may batch contiguous text fragments
  before writing; the store coalesces regardless.
- **[No output in `--once` or after restart]** The status listener only runs with
  the poll loop, and the store is ephemeral. Accepted: both match the existing
  lifecycle.

## Migration Plan

1. Add the observer seam and the normalized entry model; no behavior changes
   when no observer is supplied.
2. Teach the embedded adapter to subscribe and map events; cover both success
   and failure paths.
3. Extend the runner protocol and the container client; assert in tests that
   container and in-process turns produce the same entries.
4. Add the bounded store, engine registration, and service/index wiring.
5. Add `/turn.json`, the page section, polling, redaction, and tests.
6. Update README and configuration docs with the exposure note.

Rollback is deletion of the feature: the observer is optional, `/turn.json` is
additive, and `/status.json` is unchanged.
