# Tasks

## 1. Transcript model and bounded store

- [x] 1.1 Add the normalized transcript entry types and a `TurnTranscriptStore` in `src/runtime/transcript.ts` with register, append, and finish operations; verify unit tests cover the running, finished, and failed states.
- [x] 1.2 Coalesce consecutive text fragments, cap entries and total characters, drop the oldest entries at the cap, and expose a truncation flag; verify tests cover coalescing and truncation.
- [x] 1.3 Record the attempt number, mark a retry between attempts, and keep the last finished turn until the next starts; verify tests cover retry separation and replacement.

## 2. Runtime observer seam and embedded adapter

- [x] 2.1 Add an optional `onOutput` callback to `TurnRequest` and `OpenCodeSkillRequest` and thread it through `OpenCodeRuntime` and `LimitedRuntime`; verify a fake-runtime test shows entries reach the caller and that omitting the callback changes nothing.
- [x] 2.2 Extend the embedded host interface and `runPrompt` with an output callback, subscribe to session events, map text, tool, status, and usage events to normalized entries, exclude reasoning, and drain to `session.idle`; verify fake-host tests cover ordering, reasoning exclusion, and abort cleanup.
- [x] 2.3 Pass the turn's output callback from `EmbeddedOpenCodeClient.runSkill` into `runPrompt`; verify a client test reports entries and still returns the existing structured result.

## 3. Container protocol and parity

- [x] 3.1 Add an `output` event to the runner protocol and write normalized entries from the runner; verify `src/runner.test.ts` covers successful and failing turns that emit output.
- [x] 3.2 Parse `output` events in `ContainerOpenCodeClient.runTurn`, forward valid entries to `request.onOutput`, and ignore malformed transcript events without failing the turn; verify container-client tests cover forwarding, malformed entries, and abort.
- [x] 3.3 Verify containerized and in-process adapters produce the same entry sequence for the same scripted turn.

## 4. Engine registration and service wiring

- [x] 4.1 Register the turn at the start of `WorkflowEngine.runTurn` and finish it in a `finally`, passing `onOutput` into the runtime; verify engine tests cover registration, a failed turn after output, and a failure before the runtime starts.
- [x] 4.2 Create one store in `src/index.ts`, pass it through `createService` to every poller, and give the same instance to the status server; verify service and index tests show the store is shared and that `--once` still opens no listener.
- [x] 4.3 Verify the transcript is absent when no turn has run and when the status listener is disabled.

## 5. Status route, page, and documentation

- [x] 5.1 Serve `GET /turn.json` from the store without the snapshot cache and without provider reads, keeping `HEAD` support and the existing method refusal; verify server tests cover new entries appearing immediately, an empty store, and a non-GET request.
- [x] 5.2 Render a transcript section on the HTML overview, escape every rendered entry, and refresh it by polling `/turn.json`; verify server tests cover escaping and the rendered section for running and finished turns.
- [x] 5.3 Apply the resolved-credential redaction and the truncation marker to transcript responses; verify tests place a credential in output and assert the redaction marker instead.
- [x] 5.4 Document in `README.md` and `docs/configuration.md` that enabling the status UI also exposes the live transcript, that it is ephemeral and bounded, and that the listener remains unauthenticated; verify the documented route and behavior match the implementation.

## 6. Integration checks

- [x] 6.1 Run `npm run verify` and confirm formatting, lint, typecheck, tests, and OpenSpec validation pass.
- [x] 6.2 Start the service with the status UI enabled and a running turn, open `/`, and confirm the transcript updates while the turn runs and is labelled finished or failed afterwards.

## Workflow follow-up

- Archive the change after the project's review requirements are satisfied.
- Verify the archived result.
