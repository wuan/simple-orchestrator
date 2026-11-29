import { describe, expect, it } from 'vitest';

import { parseTurnOutput, TurnTranscriptStore } from './transcript.js';

const REGISTRATION = {
  repositoryKey: 'fake:acme/widget',
  pullRequest: 10,
  issue: 1,
  skill: 'propose' as const,
  branch: 'openspec/issue-1',
};

describe('TurnTranscriptStore', () => {
  it('registers a running turn', () => {
    const store = new TurnTranscriptStore({ clock: () => new Date('2026-01-01T00:00:00Z') });
    store.register(REGISTRATION);

    const turn = store.snapshot();
    expect(turn).toMatchObject({
      repositoryKey: 'fake:acme/widget',
      pullRequest: 10,
      issue: 1,
      skill: 'propose',
      branch: 'openspec/issue-1',
      attempt: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
      status: 'running',
      entries: [],
      truncated: false,
    });
    expect(turn?.endedAt).toBeUndefined();
  });

  it('marks a finished turn with its end time', () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const store = new TurnTranscriptStore({ clock: () => now });
    store.register(REGISTRATION);
    store.append({ type: 'text', text: 'done' });
    now = new Date('2026-01-01T00:01:00Z');
    store.finish('finished');

    const turn = store.snapshot();
    expect(turn?.status).toBe('finished');
    expect(turn?.endedAt).toBe('2026-01-01T00:01:00.000Z');
    expect(turn?.entries).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('marks a failed turn and keeps the output produced before the failure', () => {
    const store = new TurnTranscriptStore();
    store.register(REGISTRATION);
    store.append({ type: 'tool', name: 'bash', input: 'npm test' });
    store.append({ type: 'tool-result', name: 'bash', ok: false, detail: 'exit 1' });
    store.finish('failed');

    const turn = store.snapshot();
    expect(turn?.status).toBe('failed');
    expect(turn?.entries).toEqual([
      { type: 'tool', name: 'bash', input: 'npm test' },
      { type: 'tool-result', name: 'bash', ok: false, detail: 'exit 1' },
    ]);
  });

  it('reports unavailable before any turn has run', () => {
    expect(new TurnTranscriptStore().snapshot()).toBeNull();
  });

  it('coalesces consecutive text fragments', () => {
    const store = new TurnTranscriptStore();
    store.register(REGISTRATION);

    store.append({ type: 'text', text: 'hello ' });
    store.append({ type: 'text', text: 'world' });
    store.append({ type: 'tool', name: 'bash', input: 'ls' });
    store.append({ type: 'text', text: 'after the tool' });

    expect(store.snapshot()?.entries).toEqual([
      { type: 'text', text: 'hello world' },
      { type: 'tool', name: 'bash', input: 'ls' },
      { type: 'text', text: 'after the tool' },
    ]);
  });

  it('drops the oldest entries at the entry cap and reports truncation', () => {
    const store = new TurnTranscriptStore({ maxEntries: 3 });
    store.register(REGISTRATION);

    for (const text of ['one', 'two', 'three', 'four']) {
      store.append({ type: 'status', text });
    }

    const turn = store.snapshot();
    expect(turn?.entries).toEqual([
      { type: 'status', text: 'two' },
      { type: 'status', text: 'three' },
      { type: 'status', text: 'four' },
    ]);
    expect(turn?.truncated).toBe(true);
  });

  it('trims the oldest entries at the character cap and reports truncation', () => {
    const store = new TurnTranscriptStore({ maxCharacters: 10 });
    store.register(REGISTRATION);

    store.append({ type: 'status', text: '123456' });
    store.append({ type: 'status', text: 'abcdef' });

    const turn = store.snapshot();
    expect(turn?.entries).toEqual([{ type: 'status', text: 'abcdef' }]);
    expect(turn?.truncated).toBe(true);
  });

  it('truncates a single oversized entry rather than looping', () => {
    const store = new TurnTranscriptStore({ maxCharacters: 5 });
    store.register(REGISTRATION);

    store.append({ type: 'text', text: 'too many characters' });

    expect(store.snapshot()?.entries).toEqual([{ type: 'text', text: 'too m' }]);
    expect(store.snapshot()?.truncated).toBe(true);
  });

  it('records a retry and separates the attempts with a status entry', () => {
    const store = new TurnTranscriptStore();
    store.register(REGISTRATION);
    store.append({ type: 'text', text: 'first attempt' });
    store.beginAttempt(2);
    store.append({ type: 'text', text: 'second attempt' });

    const turn = store.snapshot();
    expect(turn?.attempt).toBe(2);
    expect(turn?.entries).toEqual([
      { type: 'text', text: 'first attempt' },
      { type: 'status', text: 'Retry attempt 2' },
      { type: 'text', text: 'second attempt' },
    ]);
  });

  it('ignores a stale or repeated attempt number', () => {
    const store = new TurnTranscriptStore();
    store.register(REGISTRATION);
    store.beginAttempt(1);
    store.beginAttempt(2);
    store.beginAttempt(1);
    store.beginAttempt(2);

    expect(store.snapshot()?.attempt).toBe(2);
    expect(store.snapshot()?.entries).toEqual([{ type: 'status', text: 'Retry attempt 2' }]);
  });

  it('replaces the previous turn only when the next one starts', () => {
    const store = new TurnTranscriptStore({ clock: () => new Date('2026-01-01T00:00:00Z') });
    store.register(REGISTRATION);
    store.append({ type: 'text', text: 'first' });
    store.finish('finished');

    expect(store.snapshot()?.entries).toEqual([{ type: 'text', text: 'first' }]);

    store.register({ ...REGISTRATION, pullRequest: 11, skill: 'apply' });
    store.append({ type: 'text', text: 'second' });

    const turn = store.snapshot();
    expect(turn?.pullRequest).toBe(11);
    expect(turn?.skill).toBe('apply');
    expect(turn?.status).toBe('running');
    expect(turn?.entries).toEqual([{ type: 'text', text: 'second' }]);
  });
});

describe('parseTurnOutput', () => {
  it('normalizes every supported entry', () => {
    expect(parseTurnOutput({ type: 'text', text: 'hi' })).toEqual({ type: 'text', text: 'hi' });
    expect(parseTurnOutput({ type: 'tool', name: 'bash', input: 'ls' })).toEqual({
      type: 'tool',
      name: 'bash',
      input: 'ls',
    });
    expect(parseTurnOutput({ type: 'tool-result', name: 'bash', ok: true })).toEqual({
      type: 'tool-result',
      name: 'bash',
      ok: true,
    });
    expect(parseTurnOutput({ type: 'status', text: 'step ended' })).toEqual({
      type: 'status',
      text: 'step ended',
    });
    expect(parseTurnOutput({ type: 'usage', usage: { tokens: 3 } })).toEqual({
      type: 'usage',
      usage: { tokens: 3 },
    });
  });

  it('ignores unknown or malformed entries', () => {
    expect(parseTurnOutput(null)).toBeUndefined();
    expect(parseTurnOutput('text')).toBeUndefined();
    expect(parseTurnOutput({ type: 'unknown' })).toBeUndefined();
    expect(parseTurnOutput({ type: 'text', text: 5 })).toBeUndefined();
    expect(parseTurnOutput({ type: 'tool', name: 'bash' })).toBeUndefined();
    expect(parseTurnOutput({ type: 'tool-result', name: 'bash', ok: 'yes' })).toBeUndefined();
    expect(parseTurnOutput({ type: 'usage', usage: 'tokens' })).toBeUndefined();
  });
});
