import { describe, expect, it } from 'vitest';

import type { EnvironmentSpec } from '../../config/types.js';
import type { ContainerRunOptions, ContainerRunResult } from '../../system/commands.js';
import { runRunner, type RunnerEvent } from '../../runner.js';
import type { SdkLoader } from './sdk-host.js';
import { createEmbeddedHostFactory } from './sdk-host.js';
import { EmbeddedOpenCodeClient } from './sdk-client.js';
import { ContainerOpenCodeClient } from './container-client.js';
import type { TurnOutput } from '../transcript.js';

interface FakeEvent {
  type: string;
  data: Record<string, unknown>;
}

/** A loader whose host replays the same scripted session events for each turn. */
function loaderWith(events: FakeEvent[]): SdkLoader {
  return async () => ({
    OpenCode: {
      async create() {
        return {
          sessions: {
            create: () => Promise.resolve({ id: 'session-1' }),
            prompt: () => Promise.resolve(undefined),
            wait: () => Promise.resolve(undefined),
            context: () =>
              Promise.resolve([{ type: 'assistant', content: [{ type: 'text', text: 'done' }] }]),
          },
          events: {
            subscribe(input: { types?: string[]; signal?: AbortSignal }) {
              return (async function* () {
                input.signal?.throwIfAborted();
                for (const event of events) {
                  input.signal?.throwIfAborted();
                  yield event;
                }
              })();
            },
          },
          close: () => Promise.resolve(),
        };
      },
    },
  });
}

const EVENTS: FakeEvent[] = [
  { type: 'session.step.started', data: { sessionID: 'session-1' } },
  { type: 'session.text.delta', data: { sessionID: 'session-1', delta: 'hello ' } },
  { type: 'session.reasoning.delta', data: { sessionID: 'session-1', delta: 'hidden' } },
  { type: 'session.text.delta', data: { sessionID: 'session-1', delta: 'world' } },
  {
    type: 'session.tool.input.started',
    data: { sessionID: 'session-1', id: 't1', name: 'bash' },
  },
  { type: 'session.tool.called', data: { sessionID: 'session-1', id: 't1', input: { cmd: 'ls' } } },
  {
    type: 'session.tool.success',
    data: { sessionID: 'session-1', id: 't1', content: [{ type: 'text', text: 'ok' }] },
  },
  {
    type: 'session.tool.failed',
    data: { sessionID: 'session-1', id: 't2', error: { message: 'no' } },
  },
  {
    type: 'session.usage.updated',
    data: { sessionID: 'session-1', tokens: { input: 1, output: 2 } },
  },
  { type: 'session.step.ended', data: { sessionID: 'session-1', finish: 'stop' } },
  { type: 'session.idle', data: { sessionID: 'session-1' } },
];

class FakeContainerRunner {
  readonly calls: ContainerRunOptions[] = [];

  constructor(private readonly events: RunnerEvent[]) {}

  async run(options: ContainerRunOptions): Promise<ContainerRunResult> {
    this.calls.push(options);
    for (const event of this.events) options.onStdout?.(`${JSON.stringify(event)}\n`);
    return { code: 0, stdout: '', stderr: '' };
  }
}

describe('transcript parity', () => {
  it('produces the same entries in-process and in a container', async () => {
    const inProcessEntries: TurnOutput[] = [];
    const embedded = new EmbeddedOpenCodeClient(createEmbeddedHostFactory({}, loaderWith(EVENTS)));
    await embedded.runSkill({
      skill: 'propose',
      workspace: '/tmp/turn/worktree',
      prompt: 'do the thing',
      onOutput: (entry) => inProcessEntries.push(entry),
    });

    const runnerEvents: RunnerEvent[] = [];
    const code = await runRunner(
      JSON.stringify({
        skill: 'propose',
        prompt: 'do the thing',
        workspace: '/tmp/turn/worktree',
      }),
      {
        write: (event) => runnerEvents.push(event),
        createClient: () =>
          new EmbeddedOpenCodeClient(createEmbeddedHostFactory({}, loaderWith(EVENTS))),
        sdkVersion: () => '2.0.31',
      },
    );

    expect(code).toBe(0);
    const environment: EnvironmentSpec = { image: 'ghcr.io/acme/agent:latest' };
    const container = new ContainerOpenCodeClient({
      runnerDir: '/app/dist',
      runner: new FakeContainerRunner(runnerEvents),
      sdkVersion: '2.0.31',
    });
    const containerEntries: TurnOutput[] = [];
    await container.runSkill({
      skill: 'propose',
      workspace: '/tmp/turn/worktree',
      prompt: 'do the thing',
      repo: { owner: 'acme', name: 'widget' },
      store: '/tmp/store',
      environment,
      onOutput: (entry) => containerEntries.push(entry),
    });

    expect(containerEntries).toEqual(inProcessEntries);
  });
});
