import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EnvCredentialResolver } from './config/credentials.js';
import { main, parseCliArgs } from './index.js';
import { TurnTranscriptStore } from './runtime/transcript.js';
import type { BuildServiceOptions } from './service.js';
import type { StatusServerFactory, StatusServerOptions } from './status/server.js';

const FAKE_CONFIG = `
repositories:
  - provider: fake
    owner: acme
    name: widget
    credential: env:ANY_VALUE
`;

function collect(): { sink: string[]; write: (text: string) => void } {
  const sink: string[] = [];
  return { sink, write: (text: string) => void sink.push(text) };
}

describe('parseCliArgs', () => {
  it('parses --config and --once', () => {
    expect(parseCliArgs(['--config', 'a.yaml', '--once'])).toEqual({
      config: 'a.yaml',
      once: true,
      verbose: false,
      help: false,
    });
  });

  it('parses --verbose and its short form -v', () => {
    expect(parseCliArgs(['--config', 'a.yaml', '--verbose']).verbose).toBe(true);
    expect(parseCliArgs(['--config', 'a.yaml', '-v']).verbose).toBe(true);
    expect(parseCliArgs(['--config', 'a.yaml']).verbose).toBe(false);
  });

  it('rejects unknown arguments', () => {
    expect(() => parseCliArgs(['--wat'])).toThrowError(/unknown argument/);
  });
});

describe('main', () => {
  it('prints usage for --help', async () => {
    const out = collect();
    const code = await main(['--help'], { stdout: out.write });
    expect(code).toBe(0);
    expect(out.sink.join('')).toContain('Usage');
  });

  it('requires --config', async () => {
    const err = collect();
    const code = await main([], { stderr: err.write });
    expect(code).toBe(2);
    expect(err.sink.join('')).toContain("'--config' is required");
  });

  it('fails fast when the config file cannot be read', async () => {
    const err = collect();
    const code = await main(['--config', '/definitely/missing.yaml'], { stderr: err.write });
    expect(code).toBe(1);
    expect(err.sink.join('')).toContain('configuration error');
  });

  it('starts and completes a poll cycle with the fake provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrator-cli-'));
    try {
      const configPath = join(dir, 'config.yaml');
      writeFileSync(configPath, FAKE_CONFIG);
      const out = collect();
      const code = await main(['--config', configPath, '--once'], {
        env: { ANY_VALUE: '1' },
        stdout: out.write,
      });
      expect(code).toBe(0);
      expect(out.sink.join('')).toContain('fake:acme/widget');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays concise by default: no poll diagnostics on stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrator-cli-'));
    try {
      const configPath = join(dir, 'config.yaml');
      writeFileSync(configPath, FAKE_CONFIG);
      const out = collect();
      const err = collect();
      const code = await main(['--config', configPath, '--once'], {
        env: { ANY_VALUE: '1' },
        stdout: out.write,
        stderr: err.write,
      });
      expect(code).toBe(0);
      expect(out.sink.join('')).toContain('fake:acme/widget');
      expect(err.sink.join('')).not.toContain('polling');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enables verbose diagnostics from the command-line option', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrator-cli-'));
    try {
      const configPath = join(dir, 'config.yaml');
      writeFileSync(configPath, FAKE_CONFIG);
      const out = collect();
      const err = collect();
      const code = await main(['--config', configPath, '--once', '--verbose'], {
        env: { ANY_VALUE: '1' },
        stdout: out.write,
        stderr: err.write,
      });
      expect(code).toBe(0);
      expect(err.sink.join('')).toContain('polling fake:acme/widget');
      // The machine-readable report on stdout stays clean.
      expect(out.sink.join('')).not.toContain('polling');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enables verbose diagnostics from the configuration file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrator-cli-'));
    try {
      const configPath = join(dir, 'config.yaml');
      writeFileSync(configPath, `${FAKE_CONFIG}\nlogging:\n  verbose: true\n`);
      const out = collect();
      const err = collect();
      const code = await main(['--config', configPath, '--once'], {
        env: { ANY_VALUE: '1' },
        stdout: out.write,
        stderr: err.write,
      });
      expect(code).toBe(0);
      expect(err.sink.join('')).toContain('polling fake:acme/widget');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never writes the resolved credential value to verbose output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrator-cli-'));
    try {
      const configPath = join(dir, 'config.yaml');
      writeFileSync(configPath, FAKE_CONFIG);
      const out = collect();
      const err = collect();
      const code = await main(['--config', configPath, '--once', '--verbose'], {
        env: { ANY_VALUE: 'top-secret-token-value' },
        stdout: out.write,
        stderr: err.write,
      });
      expect(code).toBe(0);
      const combined = `${out.sink.join('')}${err.sink.join('')}`;
      expect(combined).toContain('polling fake:acme/widget');
      expect(combined).not.toContain('top-secret-token-value');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails fast, naming the repository, when a credential is unset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchestrator-cli-'));
    try {
      const configPath = join(dir, 'config.yaml');
      writeFileSync(
        configPath,
        `
repositories:
  - provider: github
    owner: acme
    name: widget
    credential: env:MISSING_TOKEN
`,
      );
      const err = collect();
      const code = await main(['--config', configPath, '--once'], {
        env: {},
        serviceOptions: { credentials: new EnvCredentialResolver({}) },
        stderr: err.write,
      });
      expect(code).toBe(1);
      expect(err.sink.join('')).toContain('acme/widget');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface RecordingStatusFactory {
  factory: StatusServerFactory;
  calls: StatusServerOptions[];
  closed: () => number;
}

function recordingStatusFactory(): RecordingStatusFactory {
  const calls: StatusServerOptions[] = [];
  let closed = 0;
  const factory: StatusServerFactory = (options) => {
    calls.push(options);
    return Promise.resolve({
      close: () => {
        closed += 1;
        return Promise.resolve();
      },
    });
  };
  return { factory, calls, closed: () => closed };
}

/** Run main against a temporary config with a pre-aborted loop and a fake listener. */
async function runWithConfig(
  yaml: string,
  argv: string[],
  statusServerFactory?: StatusServerFactory,
  serviceOptions?: Partial<BuildServiceOptions>,
): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-status-'));
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, yaml);
    const out = collect();
    const err = collect();
    const controller = new AbortController();
    controller.abort();
    return await main(['--config', configPath, ...argv], {
      env: { ANY_VALUE: '1' },
      stdout: out.write,
      stderr: err.write,
      signal: controller.signal,
      ...(statusServerFactory === undefined ? {} : { statusServerFactory }),
      ...(serviceOptions === undefined ? {} : { serviceOptions }),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('status UI startup', () => {
  it('starts the listener on loopback and stops it with the loop', async () => {
    const recorder = recordingStatusFactory();
    const code = await runWithConfig(
      `${FAKE_CONFIG}\nstatus:\n  enabled: true\n  host: 127.0.0.1\n  port: 8787\n`,
      [],
      recorder.factory,
    );

    expect(code).toBe(0);
    expect(recorder.calls).toHaveLength(1);
    expect(recorder.calls[0]).toMatchObject({ host: '127.0.0.1', port: 8787 });
    expect(recorder.calls[0]?.secrets).toEqual(['1']);
    expect(recorder.closed()).toBe(1);
  });

  it('honors an explicit non-loopback host', async () => {
    const recorder = recordingStatusFactory();
    const code = await runWithConfig(
      `${FAKE_CONFIG}\nstatus:\n  enabled: true\n  host: 0.0.0.0\n  port: 9100\n`,
      [],
      recorder.factory,
    );

    expect(code).toBe(0);
    expect(recorder.calls[0]).toMatchObject({ host: '0.0.0.0', port: 9100 });
  });

  it('opens no listener when the status block is disabled', async () => {
    const recorder = recordingStatusFactory();
    const code = await runWithConfig(
      `${FAKE_CONFIG}\nstatus:\n  enabled: false\n`,
      [],
      recorder.factory,
    );

    expect(code).toBe(0);
    expect(recorder.calls).toHaveLength(0);
  });

  it('opens no listener for a one-shot run', async () => {
    const recorder = recordingStatusFactory();
    const code = await runWithConfig(
      `${FAKE_CONFIG}\nstatus:\n  enabled: true\n`,
      ['--once'],
      recorder.factory,
    );

    expect(code).toBe(0);
    expect(recorder.calls).toHaveLength(0);
  });

  it('gives the listener the same transcript store the pollers use', async () => {
    const transcript = new TurnTranscriptStore();
    const recorder = recordingStatusFactory();
    const code = await runWithConfig(
      `${FAKE_CONFIG}\nstatus:\n  enabled: true\n`,
      [],
      recorder.factory,
      { transcript },
    );

    expect(code).toBe(0);
    expect(recorder.calls[0]?.transcript).toBe(transcript);
  });
});
