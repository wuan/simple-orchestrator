import type { TurnSkill, TurnUsage } from '../domain/types.js';

/**
 * A normalized fragment of a turn's live output. Adapters report this shape so
 * the runner protocol and the status view stay independent of the SDK's event
 * schema, and so the model's reasoning never crosses the boundary.
 */
export type TurnOutput =
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; input: string }
  | { type: 'tool-result'; name: string; ok: boolean; detail?: string }
  | { type: 'status'; text: string }
  | { type: 'usage'; usage: Partial<TurnUsage> };

export type TurnTranscriptStatus = 'running' | 'finished' | 'failed';

/** The single turn a store holds: the active one, or the last one until the next starts. */
export interface TurnTranscript {
  repositoryKey: string;
  pullRequest: number;
  /** Present when the pull request references an issue. */
  issue?: number;
  skill: TurnSkill;
  branch: string;
  /** 1 for the first attempt, incremented when the orchestrator retries. */
  attempt: number;
  startedAt: string;
  endedAt?: string;
  status: TurnTranscriptStatus;
  entries: TurnOutput[];
  /** True when older entries were dropped or truncated to stay within the caps. */
  truncated: boolean;
}

export interface TurnRegistration {
  repositoryKey: string;
  pullRequest: number;
  issue?: number;
  skill: TurnSkill;
  branch: string;
  /** The first attempt number; defaults to 1. */
  attempt?: number;
}

export interface TurnTranscriptStoreOptions {
  /** Maximum entries kept; defaults to {@link DEFAULT_MAX_TRANSCRIPT_ENTRIES}. */
  maxEntries?: number;
  /** Maximum characters kept across entries; defaults to {@link DEFAULT_MAX_TRANSCRIPT_CHARACTERS}. */
  maxCharacters?: number;
  /** Clock used for start and end times, injectable for tests. */
  clock?: () => Date;
}

export const DEFAULT_MAX_TRANSCRIPT_ENTRIES = 200;
export const DEFAULT_MAX_TRANSCRIPT_CHARACTERS = 20_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * Validate and normalize one output entry from an untrusted source such as the
 * container protocol. Unknown shapes return `undefined` so a malformed entry is
 * ignored rather than failing the turn.
 */
export function parseTurnOutput(raw: unknown): TurnOutput | undefined {
  const source = asRecord(raw);
  if (source === undefined) return undefined;
  switch (source['type']) {
    case 'text': {
      const text = source['text'];
      return typeof text === 'string' ? { type: 'text', text } : undefined;
    }
    case 'tool': {
      const name = source['name'];
      const input = source['input'];
      return typeof name === 'string' && typeof input === 'string'
        ? { type: 'tool', name, input }
        : undefined;
    }
    case 'tool-result': {
      const name = source['name'];
      const ok = source['ok'];
      const detail = source['detail'];
      if (typeof name !== 'string' || typeof ok !== 'boolean') return undefined;
      if (detail !== undefined && typeof detail !== 'string') return undefined;
      return { type: 'tool-result', name, ok, ...(detail === undefined ? {} : { detail }) };
    }
    case 'status': {
      const text = source['text'];
      return typeof text === 'string' ? { type: 'status', text } : undefined;
    }
    case 'usage': {
      const usage = asRecord(source['usage']);
      return usage === undefined
        ? undefined
        : { type: 'usage', usage: usage as Partial<TurnUsage> };
    }
    default:
      return undefined;
  }
}

function entryCharacters(entry: TurnOutput): number {
  switch (entry.type) {
    case 'text':
      return entry.text.length;
    case 'tool':
      return entry.name.length + entry.input.length;
    case 'tool-result':
      return entry.name.length + (entry.detail?.length ?? 0);
    case 'status':
      return entry.text.length;
    case 'usage':
      return JSON.stringify(entry.usage).length;
  }
}

function totalCharacters(entries: TurnOutput[]): number {
  return entries.reduce((total, entry) => total + entryCharacters(entry), 0);
}

/** Trim one oversized entry to the character cap, keeping its shape. */
function truncateEntry(entry: TurnOutput, limit: number): TurnOutput {
  switch (entry.type) {
    case 'text':
      return { ...entry, text: entry.text.slice(0, limit) };
    case 'tool': {
      const available = Math.max(0, limit - entry.name.length);
      return { ...entry, input: entry.input.slice(0, available) };
    }
    case 'tool-result': {
      const available = Math.max(0, limit - entry.name.length);
      return { ...entry, detail: entry.detail?.slice(0, available) };
    }
    case 'status':
      return { ...entry, text: entry.text.slice(0, limit) };
    case 'usage':
      return entry;
  }
}

/**
 * Holds one bounded, in-memory transcript for the active turn. Text fragments
 * are coalesced so token-level deltas do not become token-level rows; when the
 * entry or character cap is reached the oldest entries are dropped and the
 * transcript is marked truncated. Nothing survives a process restart.
 */
export class TurnTranscriptStore {
  private current: TurnTranscript | null = null;
  private readonly maxEntries: number;
  private readonly maxCharacters: number;
  private readonly clock: () => Date;

  constructor(options: TurnTranscriptStoreOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_TRANSCRIPT_ENTRIES);
    this.maxCharacters = Math.max(1, options.maxCharacters ?? DEFAULT_MAX_TRANSCRIPT_CHARACTERS);
    this.clock = options.clock ?? (() => new Date());
  }

  /** Start a turn, replacing the previous slot (which may have finished). */
  register(turn: TurnRegistration): void {
    this.current = {
      repositoryKey: turn.repositoryKey,
      pullRequest: turn.pullRequest,
      ...(turn.issue === undefined ? {} : { issue: turn.issue }),
      skill: turn.skill,
      branch: turn.branch,
      attempt: turn.attempt ?? 1,
      startedAt: this.clock().toISOString(),
      status: 'running',
      entries: [],
      truncated: false,
    };
  }

  /**
   * Record a retry: update the attempt number and leave a status entry so two
   * attempts are visibly separated rather than silently merged.
   */
  beginAttempt(attempt: number): void {
    const current = this.current;
    if (current === null || attempt <= current.attempt) return;
    current.attempt = attempt;
    this.append({ type: 'status', text: `Retry attempt ${attempt}` });
  }

  /** Append output, coalescing consecutive text fragments and enforcing the caps. */
  append(output: TurnOutput): void {
    const current = this.current;
    if (current === null) return;
    const last = current.entries.at(-1);
    if (output.type === 'text' && last?.type === 'text') {
      last.text += output.text;
    } else {
      current.entries.push(output);
    }
    this.trim(current);
  }

  /** Finish the active turn; a finished turn remains visible until the next starts. */
  finish(status: 'finished' | 'failed'): void {
    const current = this.current;
    if (current === null) return;
    current.status = status;
    current.endedAt = this.clock().toISOString();
  }

  /** The current slot as a detached copy, or `null` when no turn has run. */
  snapshot(): TurnTranscript | null {
    const current = this.current;
    if (current === null) return null;
    return {
      ...current,
      ...(current.issue === undefined ? {} : { issue: current.issue }),
      entries: current.entries.map((entry) => ({ ...entry })),
    };
  }

  private trim(current: TurnTranscript): void {
    let characters = totalCharacters(current.entries);
    while (current.entries.length > this.maxEntries || characters > this.maxCharacters) {
      if (current.entries.length <= 1) {
        const only = current.entries[0];
        if (only !== undefined && characters > this.maxCharacters) {
          current.entries[0] = truncateEntry(only, this.maxCharacters);
        }
        current.truncated = true;
        return;
      }
      current.entries.shift();
      current.truncated = true;
      characters = totalCharacters(current.entries);
    }
  }
}
