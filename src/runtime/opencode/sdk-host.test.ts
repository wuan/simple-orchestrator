import { describe, expect, it } from 'vitest';

import type { TurnUsage } from '../../domain/types.js';
import type { TurnOutput } from '../transcript.js';
import type { SessionModel } from './sdk-client.js';
import {
  assertTurnSucceeded,
  createEmbeddedHostFactory,
  extractUsage,
  finalAssistantText,
  parseModelRef,
  providerConfig,
  type SdkLoader,
} from './sdk-host.js';

interface RecordedCall {
  sessionID: string;
  text?: string;
  signal?: AbortSignal;
}
interface FakePart {
  type?: string;
  text?: string;
}
interface FakeMessage {
  type?: string;
  content?: ReadonlyArray<FakePart>;
  model?: { providerID?: string; id?: string; variant?: string };
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
  finish?: string;
  outcome?: string;
  error?: { message?: string };
}
type Transcript = ReadonlyArray<FakeMessage>;

interface FakeEvent {
  type?: string;
  data?: Record<string, unknown>;
}

function fakeSdk(transcripts: Transcript[], eventScripts: FakeEvent[][] = []) {
  const calls = {
    createOptions: [] as unknown[],
    sessions: [] as {
      location: { directory: string };
      title?: string;
      model?: SessionModel;
      agent?: string;
    }[],
    prompts: [] as RecordedCall[],
    waits: [] as RecordedCall[],
    contexts: [] as RecordedCall[],
    subscriptions: [] as { types?: string[]; signal?: AbortSignal }[],
    closed: 0,
  };
  const loader: SdkLoader = async () => ({
    OpenCode: {
      async create(options?: unknown) {
        calls.createOptions.push(options);
        return {
          sessions: {
            create: (input: {
              location: { directory: string };
              title?: string;
              model?: SessionModel;
              agent?: string;
            }) => {
              calls.sessions.push(input);
              return Promise.resolve({ id: 'session-1' });
            },
            prompt: (
              input: { sessionID: string; text: string },
              requestOptions?: { signal?: AbortSignal },
            ) => {
              calls.prompts.push({ ...input, signal: requestOptions?.signal });
              return Promise.resolve(undefined);
            },
            wait: (input: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) => {
              calls.waits.push({ ...input, signal: requestOptions?.signal });
              return Promise.resolve(undefined);
            },
            context: (input: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) => {
              calls.contexts.push({ ...input, signal: requestOptions?.signal });
              return Promise.resolve(transcripts.shift() ?? []);
            },
          },
          events: {
            subscribe(input: { types?: string[]; signal?: AbortSignal }) {
              calls.subscriptions.push(input);
              return (async function* () {
                input.signal?.throwIfAborted();
                for (const event of eventScripts.shift() ?? []) {
                  input.signal?.throwIfAborted();
                  yield event;
                }
                // Hold the stream open until the turn aborts it, so a turn
                // without an idle event exercises the cleanup path.
                if (input.signal !== undefined) {
                  await new Promise<void>((_resolve, reject) => {
                    input.signal?.addEventListener(
                      'abort',
                      () => reject(new DOMException('aborted', 'AbortError')),
                      { once: true },
                    );
                  });
                }
              })();
            },
          },
          close: () => {
            calls.closed += 1;
            return Promise.resolve();
          },
        };
      },
    },
  });
  return { loader, calls };
}

describe('providerConfig', () => {
  it('returns undefined when neither an endpoint nor a variable is set', () => {
    expect(providerConfig('greenpt')).toBeUndefined();
    expect(providerConfig('greenpt', {})).toBeUndefined();
  });

  it('sets only the endpoint when no variable is configured', () => {
    expect(providerConfig('greenpt', { apiEndpoint: 'https://llm.example.com/v1' })).toBe(
      JSON.stringify({
        provider: { greenpt: { options: { baseURL: 'https://llm.example.com/v1' } } },
      }),
    );
  });

  it('sets only the credential variable when no endpoint is configured', () => {
    expect(providerConfig('greenpt', { apiKeyEnv: 'LLM_API_KEY' })).toBe(
      JSON.stringify({ provider: { greenpt: { env: ['LLM_API_KEY'] } } }),
    );
  });

  it('sets both the endpoint and the credential variable', () => {
    expect(
      providerConfig('greenpt', {
        apiEndpoint: 'https://llm.example.com/v1',
        apiKeyEnv: 'ACME_API_KEY',
      }),
    ).toBe(
      JSON.stringify({
        provider: {
          greenpt: {
            options: { baseURL: 'https://llm.example.com/v1' },
            env: ['ACME_API_KEY'],
          },
        },
      }),
    );
  });
});

describe('parseModelRef', () => {
  it('parses provider/model and provider/model#variant', () => {
    expect(parseModelRef('greenpt/deepseek-v4.1-flash')).toEqual({
      providerID: 'greenpt',
      id: 'deepseek-v4.1-flash',
    });
    expect(parseModelRef('anthropic/claude#fast')).toEqual({
      providerID: 'anthropic',
      id: 'claude',
      variant: 'fast',
    });
  });

  it('rejects a spec without a usable provider or model', () => {
    expect(parseModelRef('nomodel')).toBeUndefined();
    expect(parseModelRef('/model')).toBeUndefined();
    expect(parseModelRef('provider/')).toBeUndefined();
    expect(parseModelRef('provider/model#')).toBeUndefined();
  });
});

describe('assertTurnSucceeded', () => {
  it('passes a clean assistant turn', () => {
    expect(() =>
      assertTurnSucceeded([
        { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'ok' }] },
      ]),
    ).not.toThrow();
  });

  it('throws with the provider message when the assistant errored', () => {
    expect(() =>
      assertTurnSucceeded([
        {
          type: 'assistant',
          finish: 'error',
          content: [],
          error: { message: 'free tier blocked' },
        },
      ]),
    ).toThrowError(/free tier blocked/);
  });

  it('throws when the session ended in failure', () => {
    expect(() =>
      assertTurnSucceeded([
        { type: 'idle', outcome: 'failed', error: { message: 'model unavailable' } },
      ]),
    ).toThrowError(/model unavailable/);
  });
});

describe('finalAssistantText', () => {
  it('joins the text parts of the last assistant message', () => {
    const text = finalAssistantText([
      { type: 'assistant', content: [{ type: 'text', text: 'older' }] },
      {
        type: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'hello ' },
          { type: 'text', text: 'world' },
        ],
      },
    ]);
    expect(text).toBe('hello world');
  });

  it('ignores non-assistant messages and empty assistant text', () => {
    expect(
      finalAssistantText([
        { type: 'assistant', content: [{ type: 'text', text: 'first' }] },
        { type: 'user', content: [{ type: 'text', text: 'prompt' }] },
        { type: 'assistant', content: [{ type: 'reasoning', text: 'only thinking' }] },
      ]),
    ).toBe('first');
  });

  it('returns an empty string when there is no assistant text', () => {
    expect(finalAssistantText([])).toBe('');
  });
});

describe('extractUsage', () => {
  it('takes the model from the last assistant message', () => {
    const usage = extractUsage([
      { type: 'user', content: [{ type: 'text', text: 'prompt' }] },
      { type: 'assistant', model: { providerID: 'greenpt', id: 'older' } },
      {
        type: 'assistant',
        model: { providerID: 'greenpt', id: 'deepseek-v4.1-flash', variant: 'fast' },
      },
    ]);
    expect(usage?.model).toBe('greenpt/deepseek-v4.1-flash#fast');
  });

  it('sums every token bucket across the assistant messages and keeps the total', () => {
    const usage = extractUsage([
      {
        type: 'assistant',
        model: { providerID: 'greenpt', id: 'model' },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
      },
      {
        type: 'assistant',
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
      },
    ]);
    expect(usage).toEqual({
      model: 'greenpt/model',
      input: 11,
      output: 7,
      reasoning: 5,
      cacheRead: 7,
      cacheWrite: 6,
      tokens: 36,
    });
  });

  it('returns undefined for a session with no assistant messages', () => {
    expect(extractUsage([])).toBeUndefined();
    expect(
      extractUsage([{ type: 'user', content: [{ type: 'text', text: 'prompt' }] }]),
    ).toBeUndefined();
  });

  it('reports the model without token counts when the messages carry none', () => {
    expect(
      extractUsage([{ type: 'assistant', model: { providerID: 'greenpt', id: 'model' } }]),
    ).toEqual({ model: 'greenpt/model' });
  });
});

describe('createEmbeddedHostFactory', () => {
  it('points the host at the configured OpenCode database', async () => {
    const { loader, calls } = fakeSdk([[]]);
    await createEmbeddedHostFactory({ database: '/data/opencode.db' }, loader)();

    expect(calls.createOptions).toEqual([{ database: { path: '/data/opencode.db' } }]);
  });

  it('applies the provider endpoint and credential variable as inline config', async () => {
    const { loader, calls } = fakeSdk([[]]);
    await createEmbeddedHostFactory(
      {
        database: '/data/opencode.db',
        provider: 'greenpt',
        apiEndpoint: 'https://llm.example.com/v1',
        apiKeyEnv: 'LLM_API_KEY',
      },
      loader,
    )();

    expect(calls.createOptions).toEqual([
      {
        database: { path: '/data/opencode.db' },
        config: {
          content: JSON.stringify({
            provider: {
              greenpt: {
                options: { baseURL: 'https://llm.example.com/v1' },
                env: ['LLM_API_KEY'],
              },
            },
          }),
        },
      },
    ]);
  });

  it('omits the inline config when no overlay applies', async () => {
    const { loader, calls } = fakeSdk([[]]);
    await createEmbeddedHostFactory({}, loader)();
    await createEmbeddedHostFactory({ provider: 'greenpt' }, loader)();

    expect(calls.createOptions).toEqual([undefined, undefined]);
  });

  it('maps a turn to create, prompt, wait, and context with the session model', async () => {
    const { loader, calls } = fakeSdk([
      [
        { type: 'assistant', content: [{ type: 'text', text: 'turn one' }] },
        { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'turn two' }] },
      ],
    ]);
    const host = await createEmbeddedHostFactory({}, loader)();

    const session = await host.createSession({
      directory: '/workspace',
      title: 'OpenSpec propose turn',
      model: { providerID: 'greenpt', id: 'deepseek-v4.1-flash' },
      agent: 'build',
    });
    const result = await host.runPrompt({ sessionID: session.id, text: 'do the thing' });

    expect(calls.sessions).toEqual([
      {
        location: { directory: '/workspace' },
        title: 'OpenSpec propose turn',
        model: { providerID: 'greenpt', id: 'deepseek-v4.1-flash' },
        agent: 'build',
      },
    ]);
    expect(calls.prompts).toMatchObject([{ sessionID: 'session-1', text: 'do the thing' }]);
    expect(calls.waits).toMatchObject([{ sessionID: 'session-1' }]);
    expect(calls.contexts).toMatchObject([{ sessionID: 'session-1' }]);
    expect(result.text).toBe('turn two');
  });

  it('fails the turn when the agent errored', async () => {
    const { loader } = fakeSdk([
      [{ type: 'assistant', finish: 'error', error: { message: 'boom' } }],
    ]);
    const host = await createEmbeddedHostFactory({}, loader)();
    await expect(host.runPrompt({ sessionID: 's', text: 'x' })).rejects.toThrowError(/boom/);
  });

  it('reports usage before failing a turn that then errors', async () => {
    const { loader } = fakeSdk([
      [
        {
          type: 'assistant',
          finish: 'error',
          model: { providerID: 'greenpt', id: 'model' },
          tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          error: { message: 'boom' },
        },
      ],
    ]);
    const host = await createEmbeddedHostFactory({}, loader)();
    const reported: TurnUsage[] = [];

    await expect(
      host.runPrompt({
        sessionID: 's',
        text: 'x',
        onUsage: (usage) => reported.push(usage as TurnUsage),
      }),
    ).rejects.toThrowError(/boom/);
    expect(reported).toEqual([
      {
        model: 'greenpt/model',
        input: 1,
        output: 2,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        tokens: 3,
      },
    ]);
  });

  it('returns the usage alongside the final text', async () => {
    const { loader } = fakeSdk([
      [
        {
          type: 'assistant',
          finish: 'stop',
          model: { providerID: 'greenpt', id: 'model' },
          tokens: { input: 4, output: 6, reasoning: 0, cache: { read: 0, write: 0 } },
          content: [{ type: 'text', text: 'done' }],
        },
      ],
    ]);
    const host = await createEmbeddedHostFactory({}, loader)();

    const result = await host.runPrompt({ sessionID: 's', text: 'x' });

    expect(result.text).toBe('done');
    expect(result.usage).toEqual({
      model: 'greenpt/model',
      input: 4,
      output: 6,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      tokens: 10,
    });
  });

  it('forwards the abort signal to prompt, wait, and context', async () => {
    const { loader, calls } = fakeSdk([[]]);
    const host = await createEmbeddedHostFactory({}, loader)();
    const controller = new AbortController();

    await host.runPrompt({ sessionID: 's', text: 'x', signal: controller.signal });

    expect(calls.prompts[0]?.signal).toBe(controller.signal);
    expect(calls.waits[0]?.signal).toBe(controller.signal);
    expect(calls.contexts[0]?.signal).toBe(controller.signal);
  });

  it('reports text, tools, status, and usage in order and excludes reasoning', async () => {
    const { loader, calls } = fakeSdk(
      [[{ type: 'assistant', content: [{ type: 'text', text: 'done' }] }]],
      [
        [
          { type: 'session.step.started', data: { sessionID: 'session-1' } },
          { type: 'session.text.delta', data: { sessionID: 'session-1', delta: 'hello ' } },
          { type: 'session.reasoning.delta', data: { sessionID: 'session-1', delta: 'thinking' } },
          { type: 'session.text.delta', data: { sessionID: 'session-1', delta: 'world' } },
          { type: 'session.text.delta', data: { sessionID: 'other', delta: 'ignore me' } },
          {
            type: 'session.tool.input.started',
            data: { sessionID: 'session-1', id: 't1', name: 'bash' },
          },
          {
            type: 'session.tool.called',
            data: { sessionID: 'session-1', id: 't1', input: { command: 'ls' } },
          },
          {
            type: 'session.tool.success',
            data: {
              sessionID: 'session-1',
              id: 't1',
              content: [{ type: 'text', text: 'file.txt' }],
            },
          },
          {
            type: 'session.usage.updated',
            data: {
              sessionID: 'session-1',
              tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
            },
          },
          { type: 'session.step.ended', data: { sessionID: 'session-1', finish: 'stop' } },
          { type: 'session.idle', data: { sessionID: 'session-1' } },
        ],
      ],
    );
    const host = await createEmbeddedHostFactory({}, loader)();
    const entries: TurnOutput[] = [];

    const result = await host.runPrompt({
      sessionID: 'session-1',
      text: 'do the thing',
      onOutput: (entry) => entries.push(entry),
    });

    expect(result.text).toBe('done');
    expect(entries).toEqual([
      { type: 'status', text: 'Step started' },
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world' },
      { type: 'tool', name: 'bash', input: '{"command":"ls"}' },
      { type: 'tool-result', name: 'bash', ok: true, detail: 'file.txt' },
      {
        type: 'usage',
        usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5, tokens: 15 },
      },
      { type: 'status', text: 'Step ended (stop)' },
    ]);
    expect(calls.subscriptions[0]?.types).toContain('session.text.delta');
  });

  it('does not subscribe when no output callback is supplied', async () => {
    const { loader, calls } = fakeSdk([
      [{ type: 'assistant', content: [{ type: 'text', text: 'done' }] }],
    ]);
    const host = await createEmbeddedHostFactory({}, loader)();

    const result = await host.runPrompt({ sessionID: 'session-1', text: 'do the thing' });

    expect(result.text).toBe('done');
    expect(calls.subscriptions).toHaveLength(0);
  });

  it('stops the event subscription when the turn fails', async () => {
    const { loader, calls } = fakeSdk(
      [[{ type: 'assistant', finish: 'error', content: [], error: { message: 'boom' } }]],
      [[{ type: 'session.text.delta', data: { sessionID: 'session-1', delta: 'partial' } }]],
    );
    const host = await createEmbeddedHostFactory({}, loader)();
    const controller = new AbortController();
    const entries: TurnOutput[] = [];

    await expect(
      host.runPrompt({
        sessionID: 'session-1',
        text: 'do the thing',
        signal: controller.signal,
        onOutput: (entry) => entries.push(entry),
      }),
    ).rejects.toThrowError(/boom/);

    expect(entries).toEqual([{ type: 'text', text: 'partial' }]);
    expect(calls.subscriptions[0]?.signal?.aborted).toBe(true);
  });

  it('closes the underlying host', async () => {
    const { loader, calls } = fakeSdk([[]]);
    const host = await createEmbeddedHostFactory({}, loader)();

    await host.close();

    expect(calls.closed).toBe(1);
  });
});
