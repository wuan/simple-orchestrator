import { describe, expect, it } from 'vitest';

import { DEFAULT_LIMITS, type EnvironmentSpec } from '../../config/types.js';
import type { NormalizedEvent, TurnContext, TurnSkill } from '../../domain/types.js';
import type { HardwareManifest } from '../hardware.js';
import { LimitedRuntime } from '../limits.js';
import type { TurnOutput } from '../transcript.js';
import type { TurnRequest } from '../types.js';
import type { OpenCodeClient, OpenCodeSkillRequest, OpenCodeSkillResult } from './client.js';
import { buildSkillPrompt, OpenCodeRuntime } from './opencode-runtime.js';

class ScriptedClient implements OpenCodeClient {
  readonly calls: OpenCodeSkillRequest[] = [];
  constructor(private readonly results: Record<TurnSkill, OpenCodeSkillResult>) {}
  async runSkill(request: OpenCodeSkillRequest): Promise<OpenCodeSkillResult> {
    this.calls.push(request);
    return this.results[request.skill];
  }
}

const REPO = { owner: 'acme', name: 'widget' };

const FOLLOW_UP_FEEDBACK: NormalizedEvent = {
  kind: 'changes_requested',
  origin: 'review',
  id: 'review-2',
  at: '2026-02-02T00:00:00.000Z',
  actor: { login: 'alice', isBot: false },
  body: 'the measurement hardware is available now',
};

function context(
  skill: TurnSkill,
  pendingBaseIntegration?: boolean,
  followUp?: boolean,
): TurnContext {
  return {
    skill,
    repo: REPO,
    issue: { repo: REPO, number: 1 },
    pullRequest: { repo: REPO, number: 10 },
    branch: 'openspec/issue-1',
    baseBranch: 'main',
    changeName: 'add-x',
    transcript: [],
    pendingFeedback: followUp === true ? [FOLLOW_UP_FEEDBACK] : [],
    ...(followUp === undefined ? {} : { followUp }),
    ...(pendingBaseIntegration === undefined ? {} : { pendingBaseIntegration }),
  };
}

function request(skill: TurnSkill, environment?: EnvironmentSpec): TurnRequest {
  return {
    context: context(skill),
    workspace: '/workspace',
    limits: DEFAULT_LIMITS,
    ...(environment === undefined ? {} : { environment }),
  };
}

const HARDWARE_ENVIRONMENT: EnvironmentSpec = {
  image: 'ghcr.io/acme/agent-platformio:latest',
  devices: [
    { path: '/dev/qtpy2', description: 'Adafruit QT Py ESP32-S2' },
    { path: '/dev/jtum120' },
  ],
};

const RESULTS: Record<TurnSkill, OpenCodeSkillResult> = {
  propose: {
    commits: ['c1'],
    summary: 'proposed the change',
    questions: ['which database?'],
    needsInput: true,
    agentClaimsReady: false,
  },
  apply: {
    commits: ['c2', 'c3'],
    summary: 'implemented and archived',
    questions: [],
    needsInput: false,
    agentClaimsReady: true,
  },
};

describe('buildSkillPrompt', () => {
  it('names the change, branch, and constraints', () => {
    const prompt = buildSkillPrompt(context('propose'));
    expect(prompt).toContain('add-x');
    expect(prompt).toContain('openspec/issue-1');
    expect(prompt).toContain('do not merge');
  });

  it('states the orchestrator publishes the branch and tells the turn not to push', () => {
    const prompt = buildSkillPrompt(context('apply'));
    expect(prompt).toContain('orchestrator publishes that branch after the turn');
    expect(prompt).toContain('do not push');
  });

  it('tells the turn not to report push status', () => {
    const prompt = buildSkillPrompt(context('apply'));
    expect(prompt).toContain('Do not comment on whether the branch has been pushed');
  });

  it('instructs the apply skill to archive', () => {
    expect(buildSkillPrompt(context('apply'))).toContain('openspec archive');
  });

  it('distinguishes a follow-up apply from the initial implementation', () => {
    const prompt = buildSkillPrompt(context('apply', false, true));
    expect(prompt).toContain('Address the reviewer feedback above');
    expect(prompt).toContain(
      '- changes_requested by alice: the measurement hardware is available now',
    );
    expect(prompt).toContain('only when an active OpenSpec change still remains');
    expect(prompt).toContain('do not archive it again');
    expect(prompt).not.toContain('Implement the change tasks, then run `openspec archive`');
  });

  it('tells a follow-up apply not to archive an already-archived change again', () => {
    const prompt = buildSkillPrompt(context('apply', false, true));
    expect(prompt).toContain(
      'If the change has already been archived, do not archive it again; commit the requested changes without archiving.',
    );
  });

  it('does not add apply follow-up guidance to the propose prompt', () => {
    const prompt = buildSkillPrompt(context('propose'));
    expect(prompt).not.toContain('openspec archive');
    expect(prompt).not.toContain('already been archived');
  });

  it('tells the turn to resolve a pending base merge only when flagged', () => {
    expect(buildSkillPrompt(context('propose', true))).toContain(
      'unresolved merge of the base branch `main`',
    );
    expect(buildSkillPrompt(context('propose', false))).not.toContain('unresolved merge');
  });

  it('advertises exposed hardware and names the manifest path', () => {
    const manifest: HardwareManifest = {
      devices: [
        {
          path: '/dev/qtpy2',
          description: 'Adafruit QT Py ESP32-S2',
          identity: {
            vendorId: '239a',
            productId: '8111',
            model: 'QT_Py_ESP32-S2',
            serial: 'ABC',
          },
        },
        {
          path: '/dev/jtum120',
          identity: { vendorId: '2e3c', productId: '5558', model: 'JT-UM120 meter' },
        },
      ],
    };

    const prompt = buildSkillPrompt(context('apply'), manifest);

    expect(prompt).toContain('Hardware exposed to this turn:');
    expect(prompt).toContain(
      '- /dev/qtpy2 - Adafruit QT Py ESP32-S2 (USB 239a:8111, QT_Py_ESP32-S2, serial ABC)',
    );
    expect(prompt).toContain('- /dev/jtum120 - USB 2e3c:5558, JT-UM120 meter');
    expect(prompt).toContain('Full detail: /tmp/orchestrator-hardware.json');
    expect(prompt).toContain('documented by the repository');
  });

  it('leaves the instruction unchanged when no devices are exposed', () => {
    expect(buildSkillPrompt(context('apply'), { devices: [] })).toBe(
      buildSkillPrompt(context('apply')),
    );
    expect(buildSkillPrompt(context('apply'))).not.toContain('Hardware exposed to this turn');
  });
});

describe('OpenCodeRuntime', () => {
  it('runs a propose turn and returns questions', async () => {
    const client = new ScriptedClient(RESULTS);
    const result = await new OpenCodeRuntime(client).run(request('propose'));
    expect(result).toMatchObject({
      skill: 'propose',
      commits: ['c1'],
      questions: ['which database?'],
      needsInput: true,
    });
    expect(client.calls[0]?.prompt).toContain('OpenSpec `propose`');
  });

  it('runs an apply turn producing code and archive commits', async () => {
    const client = new ScriptedClient(RESULTS);
    const result = await new OpenCodeRuntime(client).run(request('apply'));
    expect(result.skill).toBe('apply');
    expect(result.commits).toEqual(['c2', 'c3']);
    expect(client.calls[0]?.skill).toBe('apply');
  });

  it('builds the hardware manifest and hands it to the client', async () => {
    const client = new ScriptedClient(RESULTS);
    const probe = async (path: string) =>
      path === '/dev/qtpy2'
        ? { vendorId: '239a', productId: '8111', model: 'QT_Py_ESP32-S2' }
        : { vendorId: '2e3c', productId: '5558', model: 'JT-UM120 meter' };

    await new OpenCodeRuntime(client, { probe }).run(request('apply', HARDWARE_ENVIRONMENT));

    const call = client.calls[0];
    expect(call?.hardware).toEqual({
      devices: [
        {
          path: '/dev/qtpy2',
          description: 'Adafruit QT Py ESP32-S2',
          identity: { vendorId: '239a', productId: '8111', model: 'QT_Py_ESP32-S2' },
        },
        {
          path: '/dev/jtum120',
          identity: { vendorId: '2e3c', productId: '5558', model: 'JT-UM120 meter' },
        },
      ],
    });
    expect(call?.prompt).toContain('Hardware exposed to this turn:');
    expect(call?.prompt).toContain('Full detail: /tmp/orchestrator-hardware.json');
  });

  it('leaves an environment with no devices unadvertised', async () => {
    const client = new ScriptedClient(RESULTS);

    await new OpenCodeRuntime(client).run(
      request('apply', { image: 'ghcr.io/acme/agent-java:latest' }),
    );

    const call = client.calls[0];
    expect(call?.hardware).toBeUndefined();
    expect(call?.prompt).not.toContain('Hardware exposed to this turn');
  });

  it('does not advertise an ambient host device the environment omits', async () => {
    const client = new ScriptedClient(RESULTS);
    const probe = async (path: string) =>
      path === '/dev/ambient' ? { vendorId: 'ffff', productId: '0001' } : { vendorId: '239a' };

    await new OpenCodeRuntime(client, { probe }).run(
      request('apply', {
        image: 'ghcr.io/acme/agent-platformio:latest',
        devices: [{ path: '/dev/qtpy2' }],
      }),
    );

    const call = client.calls[0];
    expect(call?.hardware?.devices.map((device) => device.path)).toEqual(['/dev/qtpy2']);
    expect(call?.prompt).not.toContain('/dev/ambient');
  });

  it('forwards output entries through the runtime and the limits wrapper', async () => {
    const client: OpenCodeClient = {
      async runSkill(request) {
        request.onOutput?.({ type: 'text', text: 'live output' });
        return RESULTS[request.skill];
      },
    };
    const seen: TurnOutput[] = [];

    const result = await new LimitedRuntime(new OpenCodeRuntime(client)).run({
      ...request('propose'),
      onOutput: (entry) => seen.push(entry),
    });

    expect(seen).toEqual([{ type: 'text', text: 'live output' }]);
    expect(result.summary).toBe(RESULTS.propose.summary);
  });

  it('leaves the turn unchanged when no output callback is supplied', async () => {
    const client = new ScriptedClient(RESULTS);

    const result = await new LimitedRuntime(new OpenCodeRuntime(client)).run(request('propose'));

    expect(result.summary).toBe(RESULTS.propose.summary);
    expect(client.calls[0]?.onOutput).toBeUndefined();
  });
});
