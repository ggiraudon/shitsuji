import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { InMemoryJobQueue } from '../../src/adapters/jobs/InMemoryJobQueue.js';
import { InMemoryRepositories } from '../../src/adapters/memory/InMemoryRepositories.js';
import { NullLogger } from '../../src/adapters/logging/loggers.js';
import { MathEvaluateTool } from '../../src/adapters/tools/MathEvaluateTool.js';
import { defaultMiddlewares } from '../../src/application/tools/middlewares.js';
import { ToolCatalog } from '../../src/application/tools/ToolCatalog.js';
import { ToolPipeline } from '../../src/application/tools/ToolPipeline.js';
import { Agent } from '../../src/application/Agent.js';
import {
  DesktopControlService,
  type ControlSandbox,
} from '../../src/application/desktop/DesktopControlService.js';
import { ModelCatalog } from '../../src/application/models/ModelCatalog.js';
import { ModelRouter } from '../../src/application/models/ModelRouter.js';
import { ApprovalService } from '../../src/application/trust/ApprovalService.js';
import { Approval } from '../../src/domain/model/Approval.js';
import {
  asId,
  newId,
  type ApprovalId,
  type OwnerId,
  type SessionId,
  type ToolCallId,
  type TurnId,
} from '../../src/domain/model/ids.js';
import { textOf } from '../../src/domain/model/Message.js';
import type { DesktopControlMode } from '../../src/ports/DesktopControl.js';
import type {
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from '../../src/ports/ModelProvider.js';
import type { Tool } from '../../src/ports/Tool.js';
import {
  routerFor,
  ScriptedProvider,
  testServices,
  transcript,
  type ScriptedReply,
} from '../helpers.js';

const OWNER = asId<OwnerId>('owner');

const setup = async (
  replies: ScriptedReply[],
  extra: {
    limits?: { chat: number };
    provider?: ModelProvider & { requests: ModelRequest[] };
    sendTimeoutMs?: number;
    beforeAgent?: (services: ReturnType<typeof testServices>) => void;
    images?: { read(ref: string): Promise<Uint8Array> };
    imageHistoryLimit?: number;
    imageMaxBytes?: number;
    visionAvailable?: boolean;
    models?: ModelRouter;
  } = {},
) => {
  const { provider, beforeAgent, ...agentOptions } = extra;
  const services = testServices();
  const seen: string[] = [];
  services.events.subscribePattern('*', (_p, e) => void seen.push(e.type));
  beforeAgent?.(services);
  const repos = new InMemoryRepositories();
  const tools = new ToolCatalog();
  const llm = provider ?? new ScriptedProvider(replies);
  const jobs = new InMemoryJobQueue(services.log, services.clock);
  const approvals = new ApprovalService({
    approvals: repos.approvals,
    events: services.events,
    clock: services.clock,
    log: services.log,
  });
  const agent = new Agent({
    name: 'Test',
    ownerId: OWNER,
    models: routerFor(llm),
    tools,
    pipeline: new ToolPipeline(
      tools,
      defaultMiddlewares({ turnEvents: repos.turnEvents, clock: services.clock }),
    ),
    repos,
    jobs,
    approvals,
    ...services,
    ...agentOptions,
  });
  await jobs.start();
  await agent.start();
  return { agent, llm, seen, repos, services, approvals, jobs };
};

const calc = (expression: string, id = 'c1'): ScriptedReply => ({
  toolCalls: [{ id, name: 'math.evaluate', arguments: { expression } }],
});

/** A model call that blocks on its first call, then answers a second call, for steering tests. */
class DeferredProvider implements ModelProvider {
  readonly id = 'deferred';
  readonly requests: ModelRequest[] = [];
  private resolveFirst?: (text: string) => void;
  private markFirst?: () => void;
  readonly firstStarted = new Promise<void>((resolve) => {
    this.markFirst = resolve;
  });
  private calls = 0;

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    this.calls += 1;
    let text: string;
    if (this.calls === 1) {
      this.markFirst?.();
      text = await new Promise<string>((resolve) => {
        this.resolveFirst = resolve;
      });
    } else {
      text = 'Second answer.';
    }
    yield { type: 'text_delta', text };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
    yield { type: 'done', finishReason: 'stop' };
  }

  release(text: string): void {
    this.resolveFirst?.(text);
  }

  async listModels(): Promise<string[]> {
    return ['m'];
  }
}
class BlockingProvider implements ModelProvider {
  readonly id = 'blocking';
  readonly requests: ModelRequest[] = [];
  private release?: (error: Error) => void;
  private markStarted?: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    this.markStarted?.();
    await new Promise<never>((_, reject) => {
      this.release = reject;
    });
    yield { type: 'done', finishReason: 'stop' }; // unreachable; satisfies the generator
  }

  fail(error: Error): void {
    this.release?.(error);
  }

  async listModels(): Promise<string[]> {
    return ['m'];
  }
}

/** A first model call that blocks and then returns a tool call, for the owner-control test (#154). */
class DeferredToolProvider implements ModelProvider {
  readonly id = 'deferred-tool';
  readonly requests: ModelRequest[] = [];
  private release?: (reply: ScriptedReply) => void;
  private markStarted?: () => void;
  readonly firstStarted = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });
  private calls = 0;

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(structuredClone(request));
    this.calls += 1;
    let reply: ScriptedReply;
    if (this.calls === 1) {
      this.markStarted?.();
      reply = await new Promise<ScriptedReply>((resolve) => {
        this.release = resolve;
      });
    } else {
      reply = { content: 'Done, after the desktop came back.' };
    }
    if (reply.content) yield { type: 'text_delta', text: reply.content };
    for (const call of reply.toolCalls ?? []) {
      yield { type: 'tool_call', call: { ...call, id: call.id as ToolCallId } };
    }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
    yield {
      type: 'done',
      finishReason: reply.toolCalls?.length ? 'tool_calls' : 'stop',
    };
  }

  releaseWith(reply: ScriptedReply): void {
    this.release?.(reply);
  }

  async listModels(): Promise<string[]> {
    return ['m'];
  }
}

describe('Agent', () => {
  it('replies with the model text and publishes session and model events', async () => {
    const { agent, seen } = await setup([{ content: 'Hello!' }]);
    const result = await agent.send('Hi');
    expect(result.reply).toBe('Hello!');
    expect(seen).toEqual([
      'session.created',
      'message.received',
      'turn.status', // queued
      'turn.status', // running
      'llm.request',
      'turn.text_delta',
      'llm.response',
      'message.sent',
      'turn.status', // succeeded
    ]);
  });

  it('keeps one conversation: the second message sees the first exchange (bug 1)', async () => {
    const { agent, llm } = await setup([
      { content: 'Nice to meet you, Sam.' },
      { content: 'You are Sam.' },
    ]);
    const first = await agent.send('My name is Sam');
    const second = await agent.send('What is my name?');
    expect(second.sessionId).toBe(first.sessionId);
    expect(transcript(llm.requests[1]!)).toEqual([
      'user:My name is Sam',
      'assistant:Nice to meet you, Sam.',
      'user:What is my name?',
    ]);
  });

  it('runs a tool call, stores call and result as content parts, and answers', async () => {
    const { agent, llm, repos, seen } = await setup([calc('6 * 7'), { content: 'It is 42.' }]);
    agent.registerTool(new MathEvaluateTool());

    const { reply, sessionId } = await agent.send('What is 6 times 7?');

    expect(reply).toBe('It is 42.');
    const toolMessage = llm.requests[1]!.messages.find((m) => m.role === 'tool');
    expect(toolMessage!.parts).toEqual([
      {
        type: 'tool_result',
        toolCallId: 'c1',
        content: '42',
        isError: false,
        toolName: 'math.evaluate',
      },
    ]);
    const stored = await repos.messages.listBySession(sessionId);
    expect(stored.map((m) => [m.role, m.author, m.parts.map((p) => p.type).join('+')])).toEqual([
      ['user', 'owner', 'text'],
      ['assistant', 'assistant', 'tool_call'],
      ['tool', 'system', 'tool_result'],
      ['assistant', 'assistant', 'text'],
    ]);
    expect(seen).toEqual(expect.arrayContaining(['tool.called', 'tool.result']));
  });

  it('stores a tool image as a reference and loads it only in the next request (S52)', async () => {
    const chart: Tool = {
      name: 'test.chart',
      description: 'Draw a chart',
      input: z.object({}),
      effect: 'read',
      target: 'core',
      deferred: false,
      untrustedOutput: false,
      run: async (_args, ctx) => ({
        content: 'Chart saved.',
        images: [
          {
            mediaType: 'image/png',
            ref: `sessions/${ctx.sessionId}/images/chart.png`,
            name: 'chart.png',
          },
        ],
      }),
    };
    const reads: string[] = [];
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'test.chart', arguments: {} }] },
      { content: 'Here it is.' },
    ]);
    const models = new ModelRouter(
      new Map([['test', provider]]),
      { purposes: { chat: 'test/vision' }, fallbacks: {} },
      new ModelCatalog([{ ref: 'test/vision', capabilities: new Set(['vision', 'tools']) }]),
      new NullLogger(),
    );
    const complete = vi.spyOn(models, 'complete');
    const { agent, llm, repos } = await setup(
      [
        { toolCalls: [{ id: 'c1', name: 'test.chart', arguments: {} }] },
        { content: 'Here it is.' },
      ],
      {
        provider,
        models,
        images: {
          read: async (ref) => {
            reads.push(ref);
            return new TextEncoder().encode('PNG');
          },
        },
        visionAvailable: true,
      },
    );
    agent.registerTool(chart);

    const { sessionId } = await agent.send('Draw a chart');

    const stored = await repos.messages.listBySession(sessionId);
    const tool = stored.find((m) => m.role === 'tool')!;
    const part = tool.parts[0] as Extract<(typeof tool.parts)[number], { type: 'tool_result' }>;
    expect(part.images).toEqual([
      {
        mediaType: 'image/png',
        ref: `sessions/${sessionId}/images/chart.png`,
        name: 'chart.png',
      },
    ]);
    expect(JSON.stringify(tool)).not.toContain('base64');

    const request = llm.requests[1]!.messages.find((m) => m.role === 'tool')!;
    const requestPart = request.parts[0] as Extract<
      (typeof request.parts)[number],
      { type: 'tool_result' }
    >;
    expect(requestPart.images?.[0]).toMatchObject({
      mediaType: 'image/png',
      data: Buffer.from('PNG').toString('base64'),
    });
    expect(reads).toEqual([`sessions/${sessionId}/images/chart.png`]);
    expect(complete.mock.calls[0]![2]?.needs ?? []).not.toContain('vision');
    expect(complete.mock.calls[1]![2]).toMatchObject({ needs: ['vision'] });
  });

  it('sends an owner image part to the vision model from its stored reference (S66)', async () => {
    const provider = new ScriptedProvider([{ content: 'It is a red square.' }]);
    const models = new ModelRouter(
      new Map([['test', provider]]),
      { purposes: { chat: 'test/vision' }, fallbacks: {} },
      new ModelCatalog([{ ref: 'test/vision', capabilities: new Set(['vision']) }]),
      new NullLogger(),
    );
    const reads: string[] = [];
    const { agent, llm, repos } = await setup([], {
      provider,
      models,
      images: {
        read: async (ref) => {
          reads.push(ref);
          return new TextEncoder().encode('PNG');
        },
      },
      visionAvailable: true,
    });
    const ref = 'sessions/owner/images/photo.png';
    const { sessionId } = await agent.send('What is in this picture?', {
      images: [{ mediaType: 'image/png', ref, name: 'photo.png' }],
    });

    const stored = await repos.messages.listBySession(sessionId);
    const owner = stored.find((message) => message.author === 'owner')!;
    expect(owner.parts).toEqual([
      { type: 'text', text: 'What is in this picture?' },
      { type: 'image', mediaType: 'image/png', ref, name: 'photo.png' },
    ]);
    expect(JSON.stringify(owner)).not.toContain('base64');

    const request = llm.requests[0]!.messages.find((message) => message.role === 'user')!;
    const image = request.parts.find((part) => part.type === 'image')!;
    expect(image).toMatchObject({
      mediaType: 'image/png',
      data: Buffer.from('PNG').toString('base64'),
    });
    expect(reads).toEqual([ref]);
    expect(stored.find((message) => message.author === 'assistant')?.parts).toContainEqual({
      type: 'text',
      text: 'It is a red square.',
    });
  });

  it('records the turn as succeeded, with model and tool events', async () => {
    const { agent, repos } = await setup([calc('1+1'), { content: '2' }]);
    agent.registerTool(new MathEvaluateTool());
    const { turnId } = await agent.send('1+1?');
    const turn = await repos.turns.get(turnId);
    expect(turn!.status).toBe('succeeded');
    const kinds = (await repos.turnEvents.listByTurn(turnId)).map((e) => e.kind);
    expect(kinds).toEqual(['model_call', 'tool_start', 'tool_end', 'model_call']);
  });

  it('marks the turn failed with the reason when the model fails, and rethrows', async () => {
    const { agent, repos } = await setup([]); // no scripted reply: the model call throws
    await expect(agent.send('Hi')).rejects.toThrow('No scripted reply left');
    const [turn] = await repos.turns.listByStatus('failed');
    expect(turn!.error).toBe('No scripted reply left');
    // The owner's message is kept even though the turn failed.
    const messages = await repos.messages.listBySession(turn!.sessionId);
    expect(messages.map(textOf)).toEqual(['Hi']);
  });

  it('stops a runaway tool loop at the step limit (bug 4)', async () => {
    const loops = Array.from({ length: 5 }, (_, i) => calc('1', `c${i}`));
    const { agent, repos } = await setup(loops, { limits: { chat: 3 } });
    agent.registerTool(new MathEvaluateTool());
    await expect(agent.send('loop')).rejects.toThrow(/step limit for chat sessions/);
    const [turn] = await repos.turns.listByStatus('failed');
    expect(turn!.error).toMatch(/after 3 model calls/);
  });

  it('keeps reasoning in the transcript but never in the reply (F03)', async () => {
    const { agent, repos } = await setup([{ reasoning: 'They want brevity.', content: 'Done.' }]);
    const { reply, sessionId } = await agent.send('Be brief');
    expect(reply).toBe('Done.');
    const [, assistant] = await repos.messages.listBySession(sessionId);
    expect(assistant!.parts).toEqual([
      { type: 'reasoning', text: 'They want brevity.' },
      { type: 'text', text: 'Done.' },
    ]);
  });

  it('starts separate sessions on request', async () => {
    const { agent, llm } = await setup([{ content: 'a' }, { content: 'b' }]);
    const main = await agent.send('first');
    const fresh = await agent.startSession();
    const other = await agent.send('second', { sessionId: fresh });
    expect(other.sessionId).not.toBe(main.sessionId);
    expect(llm.requests[1]!.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('refuses a session that does not exist', async () => {
    const { agent } = await setup([]);
    await expect(agent.send('x', { sessionId: asId<SessionId>('nope') })).rejects.toThrow(
      /not found/,
    );
  });

  it('carries the clock in the tail, never in the system prompt (S23)', async () => {
    const { agent, llm } = await setup([{ content: "Ten o'clock." }]);
    await agent.send('What time is it?');
    const request = llm.requests[0]!;
    expect(request.system).not.toContain('Current local date and time');
    expect(JSON.stringify(request.messages.at(-1))).toContain('Current local date and time');
  });

  it('applies tool_used injectables only after that tool ran (bug 8)', async () => {
    const { agent, llm } = await setup([calc('2+2'), { content: '4' }]);
    agent.registerTool(new MathEvaluateTool());
    agent.addInjectable({
      id: 'calc-hint',
      name: 'hint',
      description: '',
      placement: 'header',
      order: 10,
      condition: { type: 'tool_used', toolNames: ['math.evaluate'] },
      render: () => 'CALCULATOR WAS USED',
    });
    await agent.send('2+2?');
    expect(llm.requests[0]!.system).not.toContain('CALCULATOR WAS USED');
    expect(llm.requests[1]!.system).toContain('CALCULATOR WAS USED');
  });
});

describe('TurnRunner terminal races (#94)', () => {
  /** Another process or recovery finishes the turn while the runner is still in its model call. */
  const finishElsewhere = async (repos: InMemoryRepositories, turnId: TurnId) => {
    const turn = await repos.turns.get(turnId);
    turn!.succeed(new Date());
    expect(await repos.turns.update(turn!, 'running')).toBe(true);
  };

  it('does not withdraw or publish when the failure save loses the race', async () => {
    const provider = new BlockingProvider();
    const { agent, repos, services } = await setup([], { provider });
    const statuses: string[] = [];
    services.events.subscribe('turn.status', (e) => void statuses.push(e.status));

    const submitted = await agent.submit('Hi');
    await provider.started;
    await finishElsewhere(repos, submitted.turnId);
    provider.fail(new Error('model failed after the turn ended'));
    await agent.idle();

    const stored = await repos.turns.get(submitted.turnId);
    expect(stored!.status).toBe('succeeded');
    expect(stored!.error).toBeUndefined();
    const owner = (await repos.messages.listBySession(submitted.sessionId)).find(
      (m) => m.author === 'owner',
    );
    expect(owner!.withdrawn).toBe(false);
    expect(statuses).not.toContain('failed');
    expect(statuses).not.toContain('cancelled');
  });

  it('does not withdraw or publish when a Stop loses the race', async () => {
    const provider = new BlockingProvider();
    const { agent, repos, services } = await setup([], { provider });
    const statuses: string[] = [];
    services.events.subscribe('turn.status', (e) => void statuses.push(e.status));

    const submitted = await agent.submit('Hi');
    await provider.started;
    await finishElsewhere(repos, submitted.turnId);
    expect(await agent.stop(submitted.turnId)).toBe(true);
    provider.fail(new Error('stopped'));
    await agent.idle();

    const stored = await repos.turns.get(submitted.turnId);
    expect(stored!.status).toBe('succeeded');
    expect(stored!.error).toBeUndefined();
    const owner = (await repos.messages.listBySession(submitted.sessionId)).find(
      (m) => m.author === 'owner',
    );
    expect(owner!.withdrawn).toBe(false);
    expect(statuses).not.toContain('cancelled');
    expect(statuses).not.toContain('failed');
  });
});

describe('Agent.send timeout (#96)', () => {
  it('rejects after the bounded wait and removes its turn.status subscription', async () => {
    const provider = new BlockingProvider();
    let statusListeners = 0;
    const { agent } = await setup([], {
      provider,
      sendTimeoutMs: 25,
      beforeAgent: (services) => {
        const subscribe = services.events.subscribe.bind(services.events);
        services.events.subscribe = ((type, handler) => {
          if (type !== 'turn.status') return subscribe(type, handler);
          statusListeners += 1;
          const off = subscribe(type, handler);
          return () => {
            statusListeners -= 1;
            off();
          };
        }) as typeof services.events.subscribe;
      },
    });

    await expect(agent.send('Hi')).rejects.toThrow(/did not finish within 25 ms/);
    expect(statusListeners).toBe(0);

    // Let the blocked model finish so the run and the test do not leak.
    await provider.started;
    provider.fail(new Error('late reply'));
    await agent.idle();
  });
});

describe('TurnRunner steering window (#97)', () => {
  it('answers a steered message even after more than ten later messages', async () => {
    const provider = new DeferredProvider();
    const { agent, repos } = await setup([], { provider });

    const submitted = await agent.submit('Start');
    await provider.firstStarted;
    const steer = await agent.submit('Steer: use the new plan');
    expect(steer.steered).toBe(true);

    // A tool-heavy turn leaves more than ten messages after the steer, pushing it out of any
    // fixed-size window.
    const session = (await repos.sessions.get(submitted.sessionId))!;
    for (let i = 0; i < 11; i++) {
      await repos.messages.append({
        id: newId(),
        threadId: session.threadId,
        sessionId: session.id,
        turnId: submitted.turnId,
        role: 'tool',
        author: 'system',
        parts: [
          { type: 'tool_result', toolCallId: asId(`c${i}`), content: String(i), isError: false },
        ],
        withdrawn: false,
        createdAt: new Date(),
      });
    }

    provider.release('First answer.');
    await agent.idle();

    const stored = await repos.messages.listBySession(submitted.sessionId);
    const replies = stored
      .filter((m) => m.author === 'assistant' && m.parts.some((p) => p.type === 'text'))
      .map(textOf);
    expect(replies.at(-1)).toBe('Second answer.');
    expect(provider.requests).toHaveLength(2);
    expect(transcript(provider.requests[1]!)).toContain('user:Steer: use the new plan');
  });
});

it('supersedes a pending card when the owner sends a new message (#51)', async () => {
  const { agent, repos } = await setup([{ content: 'First.' }, { content: 'Second.' }]);
  const first = await agent.send('Do the first thing');
  const card = Approval.request({
    id: asId<ApprovalId>('approval-1'),
    ownerId: OWNER,
    turnId: first.turnId,
    sessionId: first.sessionId,
    tool: 'test.notify',
    effect: 'external',
    target: 'core',
    actionHash: 'a'.repeat(64),
    arguments: { text: 'Hello' },
    summary: 'test.notify (external)',
    createdAt: new Date(),
  });
  await repos.approvals.insert(card);

  const second = await agent.send('Actually, do something else');

  expect(second.sessionId).toBe(first.sessionId);
  expect((await repos.approvals.get(card.id))!.status).toBe('expired');
});

it('runs no tool when the owner takes control during a model call (#154)', async () => {
  const provider = new DeferredToolProvider();
  const { agent, repos, services, jobs, seen } = await setup([], { provider });
  const ran: string[] = [];
  agent.registerTool({
    name: 'test.record',
    description: 'Record a run',
    input: z.object({}),
    effect: 'read',
    target: 'core',
    deferred: false,
    untrustedOutput: false,
    run: async () => {
      ran.push('ran');
      return { content: 'recorded' };
    },
  });

  let mode: DesktopControlMode = 'agent';
  const listeners = new Set<(mode: DesktopControlMode) => void>();
  const sandbox: ControlSandbox = {
    get desktopMode() {
      return mode;
    },
    enterOwnerControl() {
      mode = 'owner';
      for (const listener of listeners) listener(mode);
    },
    leaveOwnerControl() {
      mode = 'agent';
      for (const listener of listeners) listener(mode);
    },
    fullViewerCredentials: async () => ({ fullControlPassword: 'full' }),
    captureScreenshot: async () => undefined,
    onDesktopModeChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const control = new DesktopControlService({
    sandbox,
    repos,
    jobs,
    events: services.events,
    clock: services.clock,
    log: services.log,
    vision: false,
  });
  await control.start();
  try {
    const sending = agent.send('Write the file');
    await provider.firstStarted;
    await control.take();
    const paused = await sending;
    expect(paused.status).toBe('waiting');
    expect(ran).toEqual([]);

    // The response arrives while the owner holds the desktop: no tool may run.
    provider.releaseWith({
      toolCalls: [{ id: 'c1', name: 'test.record', arguments: {} }],
    });
    await agent.idle();
    expect(ran).toEqual([]);
    expect(seen).not.toContain('tool.called');
    expect((await repos.turns.get(paused.turnId))?.status).toBe('waiting');

    // Give back resumes the turn with a fresh look first; the model never replays the stale call.
    await control.giveBack();
    await vi.waitFor(async () => {
      const turns = await repos.turns.listBySession(paused.sessionId);
      expect(turns.find((turn) => turn.source === 'resume')?.status).toBe('succeeded');
    });
    expect(ran).toEqual([]);
    expect(transcript(provider.requests[1]!).join('\n')).toContain(
      'The owner gave the desktop back',
    );
  } finally {
    control.stop();
  }
});
