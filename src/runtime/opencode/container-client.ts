import { join } from 'node:path';

import {
  DEFAULT_ENVIRONMENT_PULL,
  type EnvironmentCache,
  type EnvironmentPull,
  type EnvironmentSpec,
} from '../../config/types.js';
import type { RepoRef, TurnUsage } from '../../domain/types.js';
import { NodeContainerRunner, type ContainerRunner } from '../../system/commands.js';
import {
  assertDeviceAvailable,
  describeHardwareDevice,
  hostGroupResolver,
  type GroupResolver,
  type HardwareManifest,
} from '../hardware.js';
import { buildCachePrepareArgs, buildDockerRunArgs, type DockerCacheMount } from '../sandbox.js';
import { parseTurnOutput, type TurnOutput } from '../transcript.js';
import type { OpenCodeClient, OpenCodeSkillRequest, OpenCodeSkillResult } from './client.js';
import { resolveSdkVersion } from './sdk-version.js';

/** Path the compiled runner is mounted at inside the container by default. */
export const DEFAULT_RUNNER_MOUNT = '/opt/runner/dist';

/**
 * Resolve the image a turn runs: an untagged reference selects the
 * `sdk-<version>` tag built for the orchestrator's SDK version, while a
 * reference that already names a tag or a digest is used verbatim. The tag
 * separator is the last colon after the last slash, so a registry port such as
 * `localhost:5000/agent` is not mistaken for a tag.
 */
export function resolveImageReference(image: string, sdkVersion: string): string {
  if (image.includes('@')) return image;
  const tagStart = image.lastIndexOf(':');
  if (tagStart > image.lastIndexOf('/')) return image;
  return `${image}:sdk-${sdkVersion}`;
}

export interface ContainerOpenCodeClientOptions {
  /** Host directory holding the compiled runner, bind-mounted read-only. */
  runnerDir: string;
  /** Path the runner directory is mounted at inside the container. */
  runnerMount?: string;
  /** Model the image's embedded host runs, as `provider/id` (plus `#variant`). */
  model?: string;
  agent?: string;
  database?: string;
  /** API base URL for the model's provider; the provider default when omitted. */
  apiEndpoint?: string;
  /** Provider API-key variable to pass into the container; no default. */
  apiKeyEnv?: string;
  /** Runs the container; defaults to the Docker CLI. */
  runner?: ContainerRunner;
  /** Container executable; defaults to `docker`. */
  docker?: string;
  /** The SDK version the image must install; defaults to the host's. */
  sdkVersion?: string;
  /** uid:gid the container runs as; defaults to the orchestrator process. */
  user?: string;
  /** Writable home directory inside the container; defaults to `/tmp`. */
  home?: string;
  /** Resolve a host group name to its gid; defaults to `getent group`. */
  resolveGroup?: GroupResolver;
  logger?: (message: string) => void;
}

/**
 * Scope a repository's cache volume names so two repositories that mount a
 * cache under the same configured `name` never share a volume.
 */
export function scopeCacheVolumes(repo: RepoRef, caches: EnvironmentCache[]): DockerCacheMount[] {
  const scope = `${repo.owner}-${repo.name}`.replace(/[^a-zA-Z0-9_.-]/g, '-').toLowerCase();
  return caches.map((cache) => {
    const named = `orchestrator-${scope}-${cache.name}`.replace(/[^a-zA-Z0-9_.-]/g, '-');
    return { volume: named, path: cache.path };
  });
}

/**
 * Whether the image reference encodes a digest (`...@sha256:<64 hex>`). A
 * digest names exact content that cannot move, so there is no newer image to
 * look for.
 */
export function isDigestReference(image: string): boolean {
  return /@sha256:[0-9a-f]{64}$/i.test(image);
}

/**
 * Resolve the image-refresh policy for a turn. A digest-pinned image is
 * immutable, so it is treated as `missing` regardless of the configured policy;
 * otherwise the environment's policy applies, defaulting to
 * {@link DEFAULT_ENVIRONMENT_PULL}.
 */
export function resolveEnvironmentPull(environment: EnvironmentSpec): EnvironmentPull {
  if (isDigestReference(environment.image)) return 'missing';
  return environment.pull ?? DEFAULT_ENVIRONMENT_PULL;
}

interface ParsedEvent {
  ready?: string;
  usage?: Partial<TurnUsage>;
  output?: TurnOutput;
  result?: OpenCodeSkillResult;
  error?: string;
  protocol?: string;
}

/** Parse one newline-delimited event, never throwing on malformed JSON. */
function parseEvent(line: string): ParsedEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { protocol: `the container returned a malformed event: ${line}` };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { protocol: `the container returned a malformed event: ${line}` };
  }
  const record = raw as Record<string, unknown>;
  switch (record['type']) {
    case 'ready':
      return typeof record['sdkVersion'] === 'string'
        ? { ready: record['sdkVersion'] }
        : { protocol: 'the container returned a ready event without an SDK version' };
    case 'usage':
      return { usage: record['usage'] as Partial<TurnUsage> | undefined };
    case 'output': {
      // A malformed transcript entry is ignored rather than failing the turn.
      const entry = parseTurnOutput(record['entry']);
      return entry === undefined ? {} : { output: entry };
    }
    case 'result':
      return { result: record['result'] as OpenCodeSkillResult | undefined };
    case 'error':
      return {
        error: typeof record['error'] === 'string' ? record['error'] : 'the container turn failed',
      };
    default:
      return {
        protocol: `the container returned an unknown event type '${String(record['type'])}'`,
      };
  }
}

/**
 * Runs a turn in a container of the repository's environment image. It shells
 * `docker run --rm -i` with the identity mounts `buildDockerRunArgs` builds,
 * writes the JSON request to the container's stdin, forwards usage events to
 * `onUsage`, and resolves with the terminal result. Provisioning and protocol
 * failures - and a missing or malformed result - reject rather than advancing
 * the workflow. Aborting the turn's signal stops the container.
 */
export class ContainerOpenCodeClient implements OpenCodeClient {
  private readonly runnerDir: string;
  private readonly runnerMount: string;
  private readonly model: string | undefined;
  private readonly agent: string | undefined;
  private readonly database: string | undefined;
  private readonly apiEndpoint: string | undefined;
  private readonly apiKeyEnv: string | undefined;
  private readonly runner: ContainerRunner;
  private readonly docker: string;
  private readonly sdkVersion: string;
  private readonly user: string | undefined;
  private readonly home: string | undefined;
  private readonly resolveGroup: GroupResolver;
  private readonly logger: ((message: string) => void) | undefined;

  /** Cache volumes already prepared (chowned for the turn user) this process. */
  private readonly preparedVolumes = new Set<string>();

  constructor(options: ContainerOpenCodeClientOptions) {
    this.runnerDir = options.runnerDir;
    this.runnerMount = options.runnerMount ?? DEFAULT_RUNNER_MOUNT;
    this.model = options.model;
    this.agent = options.agent;
    this.database = options.database;
    this.apiEndpoint = options.apiEndpoint;
    this.apiKeyEnv = options.apiKeyEnv;
    this.runner = options.runner ?? new NodeContainerRunner();
    this.docker = options.docker ?? 'docker';
    this.sdkVersion = options.sdkVersion ?? resolveSdkVersion();
    this.user = options.user;
    this.home = options.home;
    this.resolveGroup = options.resolveGroup ?? hostGroupResolver();
    this.logger = options.logger;
  }

  async runSkill(request: OpenCodeSkillRequest): Promise<OpenCodeSkillResult> {
    const environment = request.environment;
    if (environment === undefined) {
      throw new Error('a container turn requires a configured environment');
    }
    if (request.store === undefined) {
      throw new Error('a container turn requires the repository store path');
    }
    const devices = (environment.devices ?? []).map((device) => device.path);
    // Check the hardware before doing any cache work, so a missing device fails
    // the turn quickly and names the path rather than starting without it.
    await this.checkDevices(devices);
    this.logHardware(request.hardware);
    const groups = await this.resolveGroups(environment.groups ?? []);
    // The configured provider variable crosses with the container even when the
    // environment does not name it, without repeating it when it already does.
    const envNames = [...(environment.env ?? [])];
    if (this.apiKeyEnv !== undefined && !envNames.includes(this.apiKeyEnv)) {
      envNames.push(this.apiKeyEnv);
    }
    const store = request.store;
    // An untagged image selects the SDK-tagged build, so cache preparation and
    // the turn use the same image.
    const image = resolveImageReference(environment.image, this.sdkVersion);
    const caches =
      environment.caches === undefined || request.repo === undefined
        ? undefined
        : scopeCacheVolumes(request.repo, environment.caches);
    await this.prepareCaches(image, caches);
    const args = buildDockerRunArgs({
      image,
      workspace: request.workspace,
      store,
      runner: this.runnerDir,
      runnerMount: this.runnerMount,
      command: ['node', join(this.runnerMount, 'runner.js')],
      ...(environment.network === undefined ? {} : { network: environment.network }),
      pull: resolveEnvironmentPull(environment),
      ...(this.user === undefined ? {} : { user: this.user }),
      ...(this.home === undefined ? {} : { home: this.home }),
      ...(envNames.length === 0 ? {} : { env: envNames }),
      ...(devices.length === 0 ? {} : { devices }),
      ...(groups.length === 0 ? {} : { groups }),
      ...(environment.gitIdentity === undefined ? {} : { gitIdentity: environment.gitIdentity }),
      ...(caches === undefined ? {} : { caches }),
    });
    const payload = JSON.stringify({
      skill: request.skill,
      prompt: request.prompt,
      workspace: request.workspace,
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(this.agent === undefined ? {} : { agent: this.agent }),
      ...(this.database === undefined ? {} : { database: this.database }),
      ...(this.apiEndpoint === undefined ? {} : { apiEndpoint: this.apiEndpoint }),
      ...(this.apiKeyEnv === undefined ? {} : { apiKeyEnv: this.apiKeyEnv }),
      ...(request.hardware === undefined ? {} : { hardware: request.hardware }),
      expectedSdkVersion: this.sdkVersion,
    });
    return this.runTurn(request, args, payload);
  }

  /**
   * Report the resolved inventory through the verbose logger, so an operator
   * can confirm that a configured stable name resolved to the expected USB
   * identity. Diagnostic only: nothing here changes the turn.
   */
  private logHardware(manifest: HardwareManifest | undefined): void {
    if (this.logger === undefined) return;
    for (const device of manifest?.devices ?? []) {
      const detail = describeHardwareDevice(device);
      this.logger(detail === '' ? `hardware ${device.path}` : `hardware ${device.path}: ${detail}`);
    }
  }

  /** Check every configured device path before the container starts. */
  private async checkDevices(devices: string[]): Promise<void> {
    for (const device of devices) {
      await assertDeviceAvailable(device);
    }
  }

  /**
   * Resolve configured groups to numeric gids. Numbers pass through; names are
   * resolved on the host so the container joins the host's group rather than a
   * same-named group baked into the image. An unknown name fails the turn.
   */
  private async resolveGroups(groups: (string | number)[]): Promise<number[]> {
    const resolved: number[] = [];
    for (const group of groups) {
      if (typeof group === 'number') {
        resolved.push(group);
        continue;
      }
      const gid = await this.resolveGroup(group);
      if (gid === undefined) {
        throw new Error(`the configured group '${group}' does not exist on the host`);
      }
      resolved.push(gid);
    }
    return resolved;
  }

  /**
   * Make each cache volume writable by the turn's user, once per process. A
   * named volume is created root-owned and the turn runs as the orchestrator's
   * user, so an image that does not pre-create the cache path cannot seed it
   * with the turn user's ownership and the cache never warms. Best-effort: a
   * volume that cannot be prepared is logged and the turn runs without a warm
   * cache, rather than failing the turn over a caching optimisation.
   */
  private async prepareCaches(
    image: string,
    caches: DockerCacheMount[] | undefined,
  ): Promise<void> {
    await Promise.all((caches ?? []).map((cache) => this.prepareCache(image, cache)));
  }

  private async prepareCache(image: string, cache: DockerCacheMount): Promise<void> {
    if (this.preparedVolumes.has(cache.volume)) return;
    const args = buildCachePrepareArgs({
      image,
      volume: cache.volume,
      path: cache.path,
      ...(this.user === undefined ? {} : { user: this.user }),
    });
    try {
      const result = await this.runner.run({ command: this.docker, args, input: '' });
      if (result.code !== 0) {
        const stderr = result.stderr.trim();
        const suffix = stderr === '' ? '' : `: ${stderr}`;
        this.logger?.(
          `could not prepare cache volume ${cache.volume} (exit ${result.code ?? 'unknown'})${suffix}`,
        );
        return;
      }
      this.preparedVolumes.add(cache.volume);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger?.(`could not prepare cache volume ${cache.volume}: ${detail}`);
    }
  }

  /** Run the turn, forwarding usage events and resolving with the terminal result. */
  private runTurn(
    request: OpenCodeSkillRequest,
    args: string[],
    payload: string,
  ): Promise<OpenCodeSkillResult> {
    return new Promise<OpenCodeSkillResult>((resolve, reject) => {
      let buffer = '';
      let result: OpenCodeSkillResult | undefined;
      let failure: string | undefined;
      let protocolError: string | undefined;
      let imageSdkVersion: string | undefined;

      const handleLine = (line: string): void => {
        if (line.trim() === '') return;
        const event = parseEvent(line);
        if (event.ready !== undefined) imageSdkVersion = event.ready;
        if (event.usage !== undefined) request.onUsage?.(event.usage);
        if (event.output !== undefined) request.onOutput?.(event.output);
        if (event.result !== undefined) result = event.result;
        if (event.error !== undefined) failure = event.error;
        if (event.protocol !== undefined) protocolError = event.protocol;
      };

      const onStdout = (chunk: string): void => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          handleLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      };

      this.runner
        .run({
          command: this.docker,
          args,
          input: payload,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          onStdout,
        })
        .then(
          (outcome) => {
            if (buffer.trim() !== '') handleLine(buffer);
            if (request.signal?.aborted === true) {
              reject(new Error('the container turn was aborted'));
              return;
            }
            if (imageSdkVersion !== undefined && imageSdkVersion !== this.sdkVersion) {
              reject(
                new Error(
                  `the image's @opencode/sdk version ${imageSdkVersion} does not match the orchestrator's ${this.sdkVersion}; rebuild the environment image`,
                ),
              );
              return;
            }
            if (failure !== undefined) {
              reject(new Error(failure));
              return;
            }
            if (protocolError !== undefined) {
              reject(new Error(protocolError));
              return;
            }
            if (outcome.code !== 0) {
              const detail = outcome.stderr.trim() === '' ? '' : `: ${outcome.stderr.trim()}`;
              reject(
                new Error(
                  `the environment container exited with code ${outcome.code ?? 'unknown'}${detail}`,
                ),
              );
              return;
            }
            if (result === undefined) {
              reject(new Error('the environment container returned no turn result'));
              return;
            }
            resolve(result);
          },
          (error: unknown) => {
            const detail = error instanceof Error ? error.message : String(error);
            reject(new Error(`could not start the environment container: ${detail}`));
          },
        );
    });
  }
}

/**
 * Routes a turn to the container client when its repository configures an
 * environment and to the embedded in-process client otherwise. The runtime
 * stays a single shared instance; the environment travels on the request.
 */
export class EnvironmentOpenCodeClient implements OpenCodeClient {
  constructor(
    private readonly embedded: OpenCodeClient,
    private readonly container: OpenCodeClient,
  ) {}

  runSkill(request: OpenCodeSkillRequest): Promise<OpenCodeSkillResult> {
    return request.environment === undefined
      ? this.embedded.runSkill(request)
      : this.container.runSkill(request);
  }
}
