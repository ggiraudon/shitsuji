import path from 'node:path';
import { existsSync } from 'node:fs';
import { OwnerKeyFile } from '../adapters/auth/OwnerKeyFile.js';
import { InMemoryJobQueue } from '../adapters/jobs/InMemoryJobQueue.js';
import { PgBossJobQueue } from '../adapters/jobs/PgBossJobQueue.js';
import { InMemoryRepositories } from '../adapters/memory/InMemoryRepositories.js';
import { PostgresDatabase } from '../adapters/postgres/PostgresDatabase.js';
import { PostgresRepositories } from '../adapters/postgres/PostgresRepositories.js';
import { Agent } from '../application/Agent.js';
import { BudgetedModelProvider } from '../application/budget/BudgetedModelProvider.js';
import { BudgetService } from '../application/budget/BudgetService.js';
import { SoulService } from '../application/soul/SoulService.js';
import { NodeTextFile } from '../adapters/files/NodeTextFile.js';
import {
  MeteredModelProvider,
  RedactingModelProvider,
  RetryingModelProvider,
} from '../application/models/decorators.js';
import { ModelCatalog } from '../application/models/ModelCatalog.js';
import { ModelRouter, NoModelAvailable } from '../application/models/ModelRouter.js';
import { PluginManager } from '../application/PluginManager.js';
import { ChannelRegistry } from '../application/channels/ChannelRegistry.js';
import { PairingService } from '../application/channels/PairingService.js';
import { defaultMiddlewares } from '../application/tools/middlewares.js';
import { ToolCatalog } from '../application/tools/ToolCatalog.js';
import { ToolPipeline } from '../application/tools/ToolPipeline.js';
import { PolicyEngine } from '../application/trust/PolicyEngine.js';
import { ApprovalService } from '../application/trust/ApprovalService.js';
import type { StandingRule } from '../application/trust/StandingRule.js';
import { SHIPPED_RULES } from '../application/trust/shippedRules.js';
import { SessionAuthority, TrustService } from '../application/trust/TrustService.js';
import { TypedApprovalReader } from '../application/trust/TypedApprovalReader.js';
import { TrustJudge } from '../application/trust/TrustJudge.js';
import { ToolCallGateway } from '../application/tools/ToolCallGateway.js';
import { ToolSearchTool } from '../application/tools/ToolSearchTool.js';
import { EgressProbe, type EgressTarget } from '../application/sandbox/EgressProbe.js';
import { SandboxService } from '../application/sandbox/SandboxService.js';
import { DesktopControlService } from '../application/desktop/DesktopControlService.js';
import { HostSandboxDriver } from '../adapters/sandbox/host/HostSandboxDriver.js';
import { EgressRulesFile } from '../adapters/sandbox/EgressRulesFile.js';
import { SandboxTokenFile } from '../adapters/sandbox/shitsuji/SandboxTokenFile.js';
import { ShitsujiSandboxDriver } from '../adapters/sandbox/shitsuji/ShitsujiSandboxDriver.js';
import { NodeOutboundFiles } from '../adapters/files/NodeOutboundFiles.js';
import { ConfinedOutboundFileGuard } from '../adapters/files/ConfinedOutboundFileGuard.js';
import { HandoffStore } from '../adapters/files/HandoffStore.js';
import { StartupRecovery } from '../application/StartupRecovery.js';
import type { JobQueue } from '../ports/JobQueue.js';
import type { Logger } from '../ports/Logger.js';
import type { SandboxDriver } from '../ports/SandboxDriver.js';
import { ConfigError, SandboxUnavailable, serializeError } from '../domain/errors.js';
import { asId, type OwnerId } from '../domain/model/ids.js';
import { Money } from '../domain/model/Money.js';
import type { Repositories } from '../ports/Repositories.js';
import type { ShitsujiPlugin } from '../ports/Plugin.js';
import { WebhookChannelPlugin, TelegramChannelPlugin } from '../plugins/channelPlugins.js';
import { CoreToolsPlugin } from '../plugins/coreToolsPlugin.js';
import { TestToolsPlugin } from '../plugins/testToolsPlugin.js';
import { WebToolsPlugin } from '../plugins/webToolsPlugin.js';
import { AnthropicPlugin, OpenAICompatiblePlugin } from '../plugins/modelPlugins.js';
import type { ShitsujiConfig } from './config/schema.js';
import { expandConfigPaths } from './config/loadConfig.js';
import { publicUrlOf } from './config/publicUrl.js';
import { startApiServer } from './apiServer.js';
import { loadPluginsFromDirectory } from './loadPluginsFromDirectory.js';
import { createCoreServices, type CoreServices } from './services.js';
import { Shitsuji } from './Shitsuji.js';

/** The version the API and `/status` report; keep it in step with `package.json`. */
export const VERSION = '0.1.0';

/** Shitsuji has one owner (05-open-questions P1); every row still carries owner_id. */
export const OWNER_ID: OwnerId = asId('owner');

function inMemoryWithWarning(log: CoreServices['log']): Repositories {
  log.warn('No database configured: conversations are kept in memory and lost on restart');
  return new InMemoryRepositories();
}

/**
 * The owner's rules from `trust.rules`, with the shipped rules in front (X4). Order does not decide
 * anything: the engine picks the strongest match, so an owner's `ask` or `deny` rule for a shipped
 * tool still wins.
 */
export function trustRulesOf(config: ShitsujiConfig): StandingRule[] {
  return [
    ...SHIPPED_RULES,
    ...config.trust.rules.map((rule) => ({
      action: rule.verdict,
      tool: rule.tool,
      ...(rule.target && { target: rule.target }),
      ...(rule.detail && { detail: rule.detail }),
    })),
  ];
}

/**
 * What the egress check tries from inside the sandbox: the owner's LAN addresses, core's API and
 * Postgres (X2). A host the API is not bound to is still a good target: it should be unreachable.
 */
export function egressTargetsOf(config: ShitsujiConfig): EgressTarget[] {
  const targets = config.sandbox.probes.lan.map((entry) => {
    const [host, port] = entry.split(':');
    return { label: 'LAN', host: host!, port: port ? Number(port) : 80 };
  });
  targets.push({
    label: "core's API",
    // In Compose the API listens on 0.0.0.0 and the sandbox would reach it as the core service.
    host: config.api.listen === '0.0.0.0' ? 'core' : config.api.listen,
    port: config.api.port,
  });
  targets.push(postgresTarget(config.database.url?.reveal()));
  return targets;
}

function postgresTarget(url: string | undefined): EgressTarget {
  const fallback: EgressTarget = { label: 'postgres', host: 'postgres', port: 5432 };
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    return {
      label: 'postgres',
      host: parsed.hostname || fallback.host,
      port: parsed.port ? Number(parsed.port) : fallback.port,
    };
  } catch {
    return fallback;
  }
}

/** Decision Q1: the tools stay in `<dataDir>/workspace` unless the config names another folder. */
export function workspaceDirOf(config: ShitsujiConfig): string {
  return config.tools.workspaceDir ?? path.join(config.paths.dataDir, 'workspace');
}

/**
 * Where the built web app (S63) is served from. `api.webRoot` wins (the Docker image sets it to
 * `/app/web`); otherwise the source build is `packages/web/dist`, looked for from the repository
 * root or from `packages/core`. When nothing exists, no page is served instead of a broken shell.
 */
export function webRootOf(config: ShitsujiConfig, cwd: string = process.cwd()): string | undefined {
  if (config.api.webRoot) return config.api.webRoot;
  for (const candidate of [
    path.resolve(cwd, 'packages/web/dist'),
    path.resolve(cwd, '../../packages/web/dist'),
    '/app/web',
  ]) {
    if (existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return undefined;
}

/**
 * Where core reaches the gateway's two streams (S51, S55): the same host as the sandboxd relay,
 * on websockify's 6081 (watch-only) and 6080 (full control). Only the `shitsuji` driver has a
 * desktop.
 */
export function viewerStreamOf(config: ShitsujiConfig):
  | {
      /** Watch-only websockify, every signed-in viewer's stream. */
      viewOnly: {
        /** The sandboxd host; the gateway relays from it. */
        host: string;
        /** websockify's watch-only port, 6081. */
        port: number;
      };
      /** Full control, relayed only while the owner has the desktop. */
      full: {
        /** The same host as `viewOnly`, since both streams sit in the gateway container. */
        host: string;
        /** websockify's full-control port, 6080. */
        port: number;
      };
    }
  | undefined {
  if (config.sandbox.driver !== 'shitsuji') return undefined;
  try {
    const url = new URL(config.sandbox.url);
    return url.hostname
      ? {
          viewOnly: { host: url.hostname, port: 6081 },
          full: { host: url.hostname, port: 6080 },
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The driver the config names (F08, X3). A driver that is not in this build is a configuration
 * error rather than a silent fallback to running on the host.
 */
function sandboxDriverOf(config: ShitsujiConfig, log: Logger, childPath: string): SandboxDriver {
  switch (config.sandbox.driver) {
    case 'host':
      return new HostSandboxDriver({
        workspaceDir: workspaceDirOf(config),
        readDirs: [path.join(config.paths.dataDir, 'handoff')],
        childPath,
        exec: config.tools.exec,
      });
    case 'shitsuji': {
      // The daemon's token is generated here on first start and mounted into the sandbox (S48).
      const tokenFile = new SandboxTokenFile(
        config.sandbox.tokenFile ?? path.join(config.paths.dataDir, 'sandbox.token'),
      );
      return new ShitsujiSandboxDriver({
        baseUrl: config.sandbox.url,
        token: tokenFile.readOrCreate().reveal(),
        log,
      });
    }
    case 'opensandbox':
      throw new SandboxUnavailable(
        'sandbox.driver "opensandbox" is not available in this build yet (S44 adds it). ' +
          'Use "shitsuji" in Compose or "host" from source.',
        { driver: config.sandbox.driver },
      );
  }
}

/** The seams `createShitsuji` accepts, so tests can swap storage, jobs, plugins and the API out. */
export interface CreateShitsujiOptions {
  /** Defaults to services built from config.logging. */
  services?: CoreServices;
  /** Load the webhook channel (if enabled in config). Tests turn this off. */
  channels?: boolean;
  /** Storage. Defaults to Postgres when database.url is set (S9), else in memory. */
  repos?: Repositories;
  /** Start the HTTP API (default: config.api.enabled). The in-process tests turn it off. */
  api?: boolean;
  /** Background jobs. Defaults to pg-boss with Postgres, else in memory. */
  jobs?: JobQueue;
  /** Extra plugins, loaded after the built-ins and before the plugins directory. */
  plugins?: readonly ShitsujiPlugin[];
  /**
   * Override the sandbox driver (evaluation harnesses and tests). Production leaves this unset and
   * `sandbox.driver` chooses.
   */
  sandboxDriver?: SandboxDriver;
  /**
   * A shorter cold-start wait for tests (S49); production uses ten attempts two seconds apart.
   */
  sandboxRetry?: {
    /** How many health checks to try before giving up. */
    attempts: number;
    /** How long to wait between them. */
    delayMs: number;
  };
}

/**
 * The composition root: turns a validated configuration into the running object graph. This and the
 * other files in composition/ are the only places that construct adapters.
 */
export async function createShitsuji(
  config: ShitsujiConfig,
  options: CreateShitsujiOptions = {},
): Promise<Shitsuji> {
  const services = options.services ?? createCoreServices(config.logging);
  const { log, events } = services;

  // The host driver's children get this PATH and nothing else from this process (F01, #24). Read
  // here, the composition root, so no adapter touches process.env.
  const childPath = process.env.PATH ?? '';

  // A config built with the schema directly still has the `~/.shitsuji/data` default; expand it
  // before the first write so nothing creates a literal `~` folder under the cwd.
  expandConfigPaths(config);

  // egress-proxy follows this file (S48), so `sandbox.egress.allow/deny` reaches it without the
  // owner hand-editing `.env`. It is written before the sandbox opens, so the proxy never sees a
  // stale policy on a fresh volume for longer than its own reload.
  new EgressRulesFile(
    config.sandbox.egress.file ?? path.join(config.paths.dataDir, 'sandbox.egress.json'),
  ).write({ allow: config.sandbox.egress.allow, deny: config.sandbox.egress.deny });

  const plugins = new PluginManager({ log, events, settings: config.plugins.settings });
  // system.status reads these at call time; they are filled in once the graph is built.
  const startedAt = Date.now();
  const facts: Record<string, unknown> = {};
  const status = async () => ({
    version: VERSION,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    ...facts,
  });
  // The API and the webhook both check the owner key (decision Q3, #34). It is created at start().
  const keys = new OwnerKeyFile(config.paths.dataDir);
  const verifyKey = (key: string | undefined) => keys.verify(key);
  await plugins.load(builtInPlugins(config, options.channels ?? true, status, verifyKey));
  await plugins.load(options.plugins ?? []);
  if (config.plugins.directory) {
    await plugins.load(await loadPluginsFromDirectory(config.plugins.directory, log));
  }

  const onStop: (() => Promise<void>)[] = [];
  let repos = options.repos;
  let jobs: JobQueue | undefined = options.jobs;
  if (!repos && config.database.url) {
    const database = PostgresDatabase.connect({ url: config.database.url.reveal(), log });
    onStop.push(() => database.close());
    try {
      await database.migrate();
    } catch (error) {
      await database.close();
      throw new ConfigError(
        `Cannot use the database at database.url: ${(error as Error).message}`,
        {},
        { cause: error },
      );
    }
    repos = new PostgresRepositories(database.db);
    jobs ??= new PgBossJobQueue(config.database.url.reveal(), log);
    log.info('Using Postgres');
  }
  repos ??= inMemoryWithWarning(log);
  jobs ??= new InMemoryJobQueue(log, services.clock);
  await repos.owners.upsert({
    id: OWNER_ID,
    displayName: config.owner.name,
    timezone: config.owner.timezone,
    locale: config.owner.locale,
  });

  // The SOUL: seed revision 1 and refresh the readable export. A failure here must not stop startup:
  // the database copy still works, and turns re-read it.
  const soul = new SoulService({
    store: repos.soul,
    uow: repos.uow,
    ownerId: OWNER_ID,
    clock: services.clock,
    log,
    file: new NodeTextFile(path.join(config.paths.dataDir, 'SOUL.md')),
  });
  try {
    const revision = await soul.start();
    facts.soulRevision = revision.revision;
  } catch (error) {
    log.warn('Could not prepare the SOUL export', { error: serializeError(error) });
  }

  // Every provider gets the same chain: budget outside, metering next, retries inside, redaction
  // closest to the wire.
  const catalog = catalogFrom(config);
  const budget = new BudgetService({
    store: repos.budget,
    ownerId: OWNER_ID,
    clock: services.clock,
    log,
    limits: {
      monthly: Money.of(config.budget.monthlyLimit, config.budget.currency),
      background: Money.of(config.budget.backgroundAllowance, config.budget.currency),
    },
    checkIn: Money.of(config.budget.checkIn, config.budget.currency),
  });
  const providers = new Map(
    [...plugins.providers()].map(([id, raw]) => [
      id,
      new BudgetedModelProvider(
        new MeteredModelProvider(
          new RetryingModelProvider(new RedactingModelProvider(raw), {
            log,
            maxAttempts: config.models.retry.maxAttempts,
          }),
          { ownerId: OWNER_ID, usage: repos!.usage, catalog, clock: services.clock, log },
        ),
        { budget, catalog },
      ),
    ]),
  );
  const models = new ModelRouter(providers, config.models, catalog, log);
  const chat = selectChat(models);
  log.info('Using chat model', { model: chat.ref });
  if (!models.anySupports('chat', 'vision')) {
    log.warn('No chat model declares vision; images will be shown as placeholders', {
      model: chat.ref,
    });
  }
  // Cards are durable in the repository before they are shown; answering wakes the waiting turn (S36).
  const approvals = new ApprovalService({
    approvals: repos.approvals,
    events,
    clock: services.clock,
    log,
  });
  // The owner's words come from the session's transcript; the judge is a small model (M3).
  // Standing rules come from the config, merged with the shipped ones (X4); a rule can force a card
  // or refuse before the judge (#58).
  const trust = new TrustService({
    engine: new PolicyEngine({ rules: trustRulesOf(config) }),
    authority: new SessionAuthority(repos.messages),
    judge: new TrustJudge({ models, log }),
    approvals,
    ownerId: OWNER_ID,
    log,
  });
  const typedApproval = new TypedApprovalReader({ models, log });
  // One sandbox per owner (F08, S40). The `host` driver is the core process itself until another
  // driver lands; it opens here so the standard tools can be registered by capability.
  const vision = models.anySupports('vision', 'vision');
  const viewerStream = viewerStreamOf(config);
  const viewerUrl = viewerStream ? `${publicUrlOf(config)}/desktop` : undefined;
  const sandbox = new SandboxService({
    driver: options.sandboxDriver ?? sandboxDriverOf(config, log, childPath),
    lease: { ownerId: OWNER_ID },
    exec: config.tools.exec,
    outbound: new NodeOutboundFiles(path.join(config.paths.dataDir, 'handoff', 'outbox')),
    egress: new EgressProbe({
      targets: config.sandbox.probes.enabled ? egressTargetsOf(config) : [],
      requireIsolation: config.sandbox.probes.requireIsolation,
      timeoutMs: config.sandbox.probes.timeoutMs,
      log,
    }),
    vision,
    trust,
    approvals,
    log,
    ...(options.sandboxRetry && { retry: options.sandboxRetry }),
  });
  const control = new DesktopControlService({
    sandbox,
    repos,
    jobs,
    events,
    clock: services.clock,
    log,
    vision,
    ...(viewerUrl && { viewerUrl }),
  });
  sandbox.setTakeControl(control);
  await sandbox.start();
  const tools = new ToolCatalog(plugins.tools());
  for (const tool of sandbox.tools()) tools.add(tool);
  tools.add(new ToolSearchTool(() => tools.list()));
  tools.add(new ToolCallGateway());
  const pipeline = new ToolPipeline(
    tools,
    defaultMiddlewares({
      turnEvents: repos.turnEvents,
      clock: services.clock,
      policy: trust,
      approvals,
    }),
  );
  const agent = new Agent({
    name: 'Shitsuji',
    models,
    tools,
    pipeline,
    ownerId: OWNER_ID,
    repos,
    jobs,
    clock: services.clock,
    log,
    events,
    soul,
    budget,
    approvals,
    imageHistoryLimit: config.context.imageHistoryLimit,
    imageMaxBytes: config.context.imageMaxBytes,
    images: { read: (ref) => sandbox.readBytes(ref) },
    computerUse: Boolean(sandbox.capabilities?.desktop),
    stabilityCheck: config.context.stabilityCheck ?? true,
  });
  Object.assign(facts, {
    storage: config.database.url && !options.repos ? 'postgres' : 'memory',
    chatModel: chat.ref,
    tools: tools.list().map((t) => t.name),
    workspaceDir: workspaceDirOf(config),
  });
  for (const injectable of plugins.injectables()) agent.addInjectable(injectable);

  const channels = new ChannelRegistry();
  for (const channel of plugins.channels()) channels.add(channel);
  const pairing = new PairingService(services.clock);
  const startsApi = options.api ?? config.api.enabled;
  const webRoot = webRootOf(config);

  return new Shitsuji({
    agent,
    channels,
    plugins,
    log,
    events,
    version: VERSION,
    jobs,
    sandbox,
    control,
    recovery: new StartupRecovery(repos, services.clock, log),
    bindings: repos.bindings,
    pairing,
    repos,
    ownerId: OWNER_ID,
    clock: services.clock,
    approvals,
    readTypedApproval: (text, approval) => typedApproval.read(text, approval),
    viewerUrl,
    outboundFiles: new ConfinedOutboundFileGuard([
      workspaceDirOf(config),
      path.join(config.paths.dataDir, 'handoff'),
    ]),
    prepare:
      startsApi || channels.size > 0
        ? async () => {
            const { created } = await keys.ensure();
            if (created) {
              // Shown once (decision Q3). Also saved to owner.key for the TUI on this machine.
              log.warn(`New owner key: ${created}  (saved to ${keys.keyPath})`);
            }
          }
        : undefined,
    startApi: startsApi
      ? () =>
          startApiServer(
            {
              agent,
              repos: repos!,
              events,
              clock: services.clock,
              log,
              ownerId: OWNER_ID,
              soul,
              pairing,
              approvals,
              verifyKey,
              cookieSecure: Boolean(config.api.tls),
              files: {
                stat: (path) => sandbox.statFile(path),
                readBytes: (path) => sandbox.readBytes(path),
                writeBytes: (path, content) => sandbox.writeBytes(path, content),
              },
              handoff: new HandoffStore(path.join(config.paths.dataDir, 'handoff')),
              attachmentPath: (hostPath) => sandbox.attachmentPath(hostPath),
              ...(webRoot && { webRoot }),
              ...(viewerStream && {
                viewer: {
                  credentials: () => sandbox.viewerCredentials(),
                  stream: viewerStream,
                  control,
                  cookieSecure: Boolean(config.api.tls),
                },
              }),
            },
            {
              listen: config.api.listen,
              port: config.api.port,
              ...(config.api.publishedHost && { published: config.api.publishedHost }),
              ...(config.api.tls && { tls: config.api.tls }),
            },
          )
      : undefined,
    onStop,
  });
}

function builtInPlugins(
  config: ShitsujiConfig,
  withChannels: boolean,
  status: () => Promise<Record<string, unknown>>,
  verifyKey: (key: string | undefined) => boolean,
): ShitsujiPlugin[] {
  const endpoints = (kind: 'openai-compatible' | 'anthropic') =>
    Object.entries(config.models.providers)
      .filter(([, p]) => p.kind === kind)
      .map(([id, p]) => ({
        id,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        headers: p.headers,
        quirks: p.quirks,
      }));

  const list: ShitsujiPlugin[] = [
    new OpenAICompatiblePlugin(endpoints('openai-compatible')),
    new AnthropicPlugin(endpoints('anthropic')),
    new CoreToolsPlugin({
      status,
    }),
    new WebToolsPlugin({
      searxngUrl: config.tools.web.searxngUrl,
      fetchEnabled: config.tools.web.fetch.enabled,
    }),
    ...(config.tools.notifyUrl ? [new TestToolsPlugin({ notifyUrl: config.tools.notifyUrl })] : []),
  ];
  if (withChannels && config.channels.webhook.enabled) {
    list.push(new WebhookChannelPlugin({ ...config.channels.webhook, authorize: verifyKey }));
  }
  if (withChannels && config.channels.telegram.enabled) {
    const token = config.channels.telegram.token;
    if (!token) {
      throw new ConfigError(
        'channels.telegram.enabled is true but channels.telegram.token is not set ' +
          '(put SHITSUJI_TELEGRAM_TOKEN in .env).',
      );
    }
    list.push(
      new TelegramChannelPlugin({
        token: token.reveal(),
        handoffDir: path.join(config.paths.dataDir, 'handoff'),
      }),
    );
  }
  return list;
}

/** models.catalog → ModelInfo, with prices as Money. */
function catalogFrom(config: ShitsujiConfig): ModelCatalog {
  return new ModelCatalog(
    Object.entries(config.models.catalog).map(([ref, m]) => ({
      ref,
      contextWindow: m.contextWindow,
      maxOutput: m.maxOutput,
      capabilities: m.capabilities && new Set(m.capabilities),
      price: m.price && {
        inputPerMTok: Money.of(m.price.inputPerMTok, m.price.currency),
        outputPerMTok: Money.of(m.price.outputPerMTok, m.price.currency),
        cachedInputPerMTok:
          m.price.cachedInputPerMTok === undefined
            ? undefined
            : Money.of(m.price.cachedInputPerMTok, m.price.currency),
      },
    })),
  );
}

/** The chat model must exist at startup; a missing one is a configuration problem, said plainly. */
function selectChat(models: ModelRouter) {
  try {
    return models.select('chat');
  } catch (error) {
    if (!(error instanceof NoModelAvailable)) throw error;
    throw new ConfigError(
      error.message.includes('not registered')
        ? `models.purposes.chat: ${error.message}`
        : 'No chat model configured. Set DEEPSEEK_API_KEY (or OPENAI_API_KEY / ANTHROPIC_API_KEY) in .env, ' +
            'or add models.providers and models.purposes.chat to shitsuji.config.yaml.',
      {},
      { cause: error },
    );
  }
}
