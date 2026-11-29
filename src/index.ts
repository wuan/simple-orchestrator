import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  EnvCredentialResolver,
  FallbackCredentialResolver,
  GhCredentialResolver,
} from './config/credentials.js';
import { loadConfigFile } from './config/loader.js';
import { createLogger } from './logging.js';
import { TurnTranscriptStore } from './runtime/transcript.js';
import { createService, type BuildServiceOptions, type Service } from './service.js';
import {
  startStatusServer,
  type StatusServerFactory,
  type StatusServerHandle,
} from './status/server.js';
import { NodeCommandRunner } from './system/commands.js';
import { VERSION } from './version.js';

const USAGE = `openspec-workflow-orchestrator ${VERSION}

Usage:
  orchestrator --config <path> [--once] [--verbose]

Options:
  --config <path>   Path to the YAML/JSON configuration file (required).
  --once            Run a single poll cycle for every repository, then exit.
  -v, --verbose     Emit verbose per-poll-cycle and per-turn diagnostics to
                    standard error. Equivalent to setting logging.verbose.
  -h, --help        Show this help.

The service polls configured repositories (outbound only) and drives OpenSpec
changes from issues through propose, review, approval, and apply.`;

export interface CliOptions {
  config?: string;
  once: boolean;
  verbose: boolean;
  help: boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = { once: false, verbose: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--config': {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith('-')) {
          throw new Error("'--config' requires a path");
        }
        options.config = value;
        index += 1;
        break;
      }
      case '--once':
        options.once = true;
        break;
      case '--verbose':
      case '-v':
        options.verbose = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument '${arg ?? ''}'`);
    }
  }
  return options;
}

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  serviceOptions?: Partial<BuildServiceOptions>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Builds the status listener; overridable so tests avoid binding a port. */
  statusServerFactory?: StatusServerFactory;
  /** Aborts the long-running loop; tests use this instead of process signals. */
  signal?: AbortSignal;
}

/** Parse arguments, load config, build the service, and run it. */
export async function main(argv: string[], deps: MainDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));

  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    err(`${message(error)}\n${USAGE}\n`);
    return 2;
  }

  if (options.help) {
    out(`${USAGE}\n`);
    return 0;
  }
  if (options.config === undefined) {
    err(`'--config' is required\n${USAGE}\n`);
    return 2;
  }

  let config;
  try {
    config = loadConfigFile(options.config);
  } catch (error) {
    err(`configuration error: ${message(error)}\n`);
    return 1;
  }

  // Verbose is on when either source asks for it; the redactor is seeded from
  // the credentials resolved during service construction.
  const verbose = options.verbose || config.logging.verbose;

  let service: Service;
  try {
    // One store is shared by every poller and the status listener, so the view
    // serves the same turn the pollers are driving.
    const transcript = deps.serviceOptions?.transcript ?? new TurnTranscriptStore();
    service = await createService(config, {
      credentials: new FallbackCredentialResolver([
        new EnvCredentialResolver(deps.env ?? process.env),
        new GhCredentialResolver({ commands: new NodeCommandRunner() }),
      ]),
      loggerFactory: verbose ? (credentials) => createLogger(err, credentials.values()) : undefined,
      ...deps.serviceOptions,
      transcript,
    });
  } catch (error) {
    err(`startup error: ${message(error)}\n`);
    return 1;
  }

  if (options.once) {
    // Repositories are polled in configured order and one at a time.
    for (const repository of service.repositories) {
      const report = await repository.poller.pollOnce(); // NOSONAR
      out(
        `${repository.key}: started ${report.started.length}, recovered ${report.recovered.length}, actions ${report.actions.length}\n`,
      );
    }
    return 0;
  }

  // The status listener is opt-in and only runs alongside the long-running
  // poll loop, never a one-shot sweep.
  let statusServer: StatusServerHandle | undefined;
  if (config.status.enabled) {
    const factory = deps.statusServerFactory ?? startStatusServer;
    try {
      statusServer = await factory({
        sources: service.repositories.map((repository) => ({
          key: repository.key,
          labels: repository.repo.labels,
          provider: repository.provider,
        })),
        host: config.status.host,
        port: config.status.port,
        secrets: [...service.credentials.values()],
        transcript: service.transcript,
      });
    } catch (error) {
      err(`startup error: ${message(error)}\n`);
      return 1;
    }
    err(`status UI listening on ${config.status.host}:${config.status.port}\n`);
  }

  try {
    await runLoop(service, deps);
  } finally {
    // Stop the listener on the same stop signal that ends the poll loop.
    await statusServer?.close();
  }
  return 0;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

const TICK_MS = 1000;

/** Poll each repository on its own interval until interrupted. */
export async function runLoop(service: Service, deps: MainDeps = {}): Promise<void> {
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // A caller-supplied signal (used by tests) stops the loop the same way the
  // process signals do.
  const external = deps.signal;
  if (external !== undefined) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', stop, { once: true });
  }

  const due = new Map<string, number>(service.repositories.map((repo) => [repo.key, 0]));

  try {
    while (!controller.signal.aborted) {
      // Each repository is polled in turn within a sweep; the loop is the
      // scheduler and must stay sequential.
      for (const repository of service.repositories) {
        if (Date.now() < (due.get(repository.key) ?? 0)) continue;
        due.set(repository.key, Date.now() + repository.intervalSeconds * 1000);
        try {
          const report = await repository.poller.pollOnce(); // NOSONAR
          if (
            report.started.length > 0 ||
            report.recovered.length > 0 ||
            report.actions.length > 0
          ) {
            err(
              `${repository.key}: started ${report.started.length}, recovered ${report.recovered.length}, actions ${report.actions.length}\n`,
            );
          }
        } catch (error) {
          err(`${repository.key}: poll failed: ${message(error)}\n`);
        }
      }
      // Wait a tick between full sweeps, waking early on a stop signal.
      await delay(TICK_MS, controller.signal); // NOSONAR
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    external?.removeEventListener('abort', stop);
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error: unknown) {
    process.stderr.write(`${message(error)}\n`);
    process.exitCode = 1;
  }
}
