# status-ui Specification

## Purpose
Gives an operator a single read-only overview of which issues and pull requests
the orchestrator is currently driving across the configured repositories.

## Requirements

### Requirement: Read-only status overview

The orchestrator SHALL expose a read-only status overview over HTTP that reports
the active work across every configured repository, and SHALL NOT create, update,
or delete any host resource while serving it.

#### Scenario: Overview covers every configured repository

- **WHEN** the status overview is requested
- **THEN** it reports an entry for every configured repository

#### Scenario: Serving the overview never writes to the host

- **WHEN** the status overview is served
- **THEN** no labels, comments, reviews, or pull requests are created, changed, or removed

#### Scenario: Mutating requests are refused

- **WHEN** a request other than `GET` or `HEAD` is made to the status server
- **THEN** it is refused and no host resource is touched

### Requirement: Status data is served as HTML and JSON

The orchestrator SHALL serve the overview as an HTML page at the root path and
as a machine-readable JSON document at `/status.json`, both derived from the same
snapshot.

#### Scenario: A browser receives the HTML overview

- **WHEN** a browser requests the root path
- **THEN** it receives an HTML page listing the active work per repository

#### Scenario: A client receives the JSON document

- **WHEN** a client requests `/status.json`
- **THEN** it receives the same overview as structured JSON

### Requirement: Active work is derived objectively from provider state

The status overview SHALL enumerate each repository's trigger-labeled issues and
their pull requests, derive each workflow's phase from the lifecycle labels, and
classify it without running a turn or consulting agent output.

#### Scenario: Labeled issue with no pull request is queued

- **WHEN** a trigger-labeled issue has no pull request yet
- **THEN** the overview reports it as queued rather than in flight

#### Scenario: In-flight workflow reports its phase

- **WHEN** a workflow pull request carries a lifecycle label
- **THEN** the overview reports the corresponding phase (`proposing`, `ready`,
  `implementing`, or `failed`)

#### Scenario: Terminal work is not reported as active

- **WHEN** a workflow's pull request has merged and reached the `done` phase
- **THEN** the overview does not report that workflow as active

#### Scenario: Unconfigured repositories are not read

- **WHEN** the overview is served
- **THEN** it reads only the configured repositories

### Requirement: Status listener is opt-in and loopback-bound by default

The status HTTP listener SHALL be disabled by default, SHALL bind to loopback
when enabled without an explicit host, SHALL bind to the configured host when
one is given (including a non-loopback address), and SHALL run only while the
service is polling.

#### Scenario: Disabled by default

- **WHEN** the status configuration is absent or disabled
- **THEN** the orchestrator opens no listener

#### Scenario: Loopback is the default bind address

- **WHEN** the status listener is enabled without an explicit host
- **THEN** it binds to `127.0.0.1`

#### Scenario: An explicit non-loopback host is honored

- **WHEN** the status listener is enabled with an explicit non-loopback host
- **THEN** it binds to that host instead of loopback

#### Scenario: A one-shot run opens no listener

- **WHEN** the service runs a single poll cycle and exits
- **THEN** it starts no status listener

### Requirement: Status reads do not exhaust provider rate limits

The status server SHALL bound how often it reads the provider for a repeated
view, so refreshing the overview cannot exhaust the configured provider rate
limits.

#### Scenario: Repeated requests reuse a snapshot

- **WHEN** the overview is requested repeatedly within the refresh interval
- **THEN** the provider is read at most once for those requests

#### Scenario: Concurrent requests share one snapshot

- **WHEN** several requests arrive while a snapshot is being built
- **THEN** they are served the same snapshot instead of each reading the provider

### Requirement: Status overview never reveals secrets

The status overview and its turn transcript SHALL NOT include credentials,
tokens, or other secret values in the HTML page, the overview JSON document, or
the transcript response.

#### Scenario: Credentials are absent from the output

- **WHEN** the overview is served for a repository that uses a credential
- **THEN** the credential value does not appear in the response

#### Scenario: Credentials are absent from the transcript

- **WHEN** the transcript is served for a turn whose output contains a resolved
  credential value
- **THEN** the credential value does not appear in the transcript response

### Requirement: Live turn transcript is served with the overview

The status UI SHALL serve a read-only transcript of the current agent turn
alongside the overview, covering assistant text, tool calls and results, and
step or status changes, and SHALL keep the last finished turn visible until the
next one starts. Serving the transcript SHALL NOT read the provider or run a
turn.

#### Scenario: A running turn is shown

- **WHEN** a turn is running and the transcript is requested
- **THEN** the response describes the turn's repository, pull request, skill,
  and the entries produced so far

#### Scenario: No turn has run

- **WHEN** the transcript is requested before any turn has run
- **THEN** the response reports that no turn is available rather than failing

#### Scenario: A finished turn remains until the next starts

- **WHEN** a turn finishes and no later turn has started
- **THEN** the transcript reports that turn as finished or failed with its
  entries and end time

#### Scenario: Transcript reads do not read the provider

- **WHEN** the transcript is served
- **THEN** the provider is not read to build it

### Requirement: Transcript is bounded and excludes reasoning

The transcript SHALL be capped in size, SHALL drop the oldest entries when the
cap is reached and SHALL report that earlier output was omitted, and SHALL
exclude the model's reasoning.

#### Scenario: The cap drops the oldest entries

- **WHEN** a turn produces more output than the transcript can hold
- **THEN** the oldest entries are dropped and the response marks the transcript
  as truncated

#### Scenario: Reasoning is not shown

- **WHEN** a turn produces reasoning output alongside its assistant text
- **THEN** the transcript includes the assistant text and omits the reasoning

### Requirement: Transcript reflects new output immediately

The transcript SHALL be served uncached, so entries produced since the previous
request appear even within the overview snapshot's refresh interval.

#### Scenario: New output is not delayed by the overview cache

- **WHEN** the transcript is requested again within the overview's refresh
  interval after new entries were produced
- **THEN** the new entries are included
