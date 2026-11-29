# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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
