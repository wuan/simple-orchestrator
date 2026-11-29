# Spec Delta

## ADDED Requirements

### Requirement: Live turn transcript is reported

A turn's runtime SHALL report the agent's live transcript - assistant text,
tool calls and results, step and status changes, and usage - through an optional
per-turn observer, for both the embedded and containerized adapters, without
changing the structured turn result. When no observer is supplied, the runtime
SHALL behave as before.

#### Scenario: Embedded adapter reports the transcript

- **WHEN** an in-process turn produces assistant text and tool activity
- **THEN** the runtime reports those entries to the observer in the order the
  agent produced them

#### Scenario: Containerized adapter reports the transcript

- **WHEN** a containerized turn produces assistant text and tool activity
- **THEN** the orchestrator receives the same transcript entries it would
  receive from an in-process turn

#### Scenario: No observer leaves the turn unchanged

- **WHEN** a turn runs without an observer
- **THEN** the turn produces the same structured result as a turn that reports
  its transcript

#### Scenario: Output reported before a failure is retained

- **WHEN** a turn fails after producing transcript entries
- **THEN** the entries already reported remain available to the observer
