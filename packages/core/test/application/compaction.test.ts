import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/adapters/clock/SystemClock.js';
import { InMemoryJobQueue } from '../../src/adapters/jobs/InMemoryJobQueue.js';
import { MemoryLogger } from '../../src/adapters/logging/loggers.js';
import { InMemoryRepositories } from '../../src/adapters/memory/InMemoryRepositories.js';
import { Agent } from '../../src/application/Agent.js';
import { Compactor } from '../../src/application/context/Compactor.js';
import { ContextBuilder } from '../../src/application/context/ContextBuilder.js';
import { CompactionSummaryInjectable } from '../../src/application/context/CompactionSummaryInjectable.js';
import { ModelCatalog } from '../../src/application/models/ModelCatalog.js';
import { ModelRouter } from '../../src/application/models/ModelRouter.js';
import { defaultMiddlewares } from '../../src/application/tools/middlewares.js';
import { ToolCatalog } from '../../src/application/tools/ToolCatalog.js';
import { ToolPipeline } from '../../src/application/tools/ToolPipeline.js';
import {
  asId,
  newId,
  type OwnerId,
  type SessionId,
  type ToolCallId,
  type TurnId,
} from '../../src/domain/model/ids.js';
import type { Message } from '../../src/domain/model/Message.js';
import { Session } from '../../src/domain/model/Session.js';
import { Turn } from '../../src/domain/model/Turn.js';
import type {
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from '../../src/ports/ModelProvider.js';
import { ScriptedProvider, testServices } from '../helpers.js';
const OWNER = asId<OwnerId>('owner');
const clock = new ManualClock('2026-11-15T09:00:00.000Z');
const LOG = new MemoryLogger();

async function seed() {
  const repos = new InMemoryRepositories();
  await repos.owners.upsert({
    id: OWNER,
    displayName: 'Jeanne',
    timezone: 'Europe/Paris',
    locale: 'fr-FR',
  });
  const thread = await repos.threads.getOrCreateForOwner(OWNER, clock.now());
  const session = new Session(newId<SessionId>(), thread.id, 'chat', clock.now());
  await repos.sessions.insert(session);
  return { repos, thread, session };
}

async function append(
  repos: InMemoryRepositories,
  session: Session,
  role: 'user' | 'assistant',
  text: string,
  turnId: TurnId,
) {
  const message: Message = {
    id: newId(),
    threadId: session.threadId,
    sessionId: session.id,
    turnId,
    role,
    author: role === 'user' ? 'owner' : 'assistant',
    parts: [{ type: 'text', text }],
    withdrawn: false,
    createdAt: clock.now(),
  };
  await repos.messages.append(message);
  return message;
}

async function appendTool(
  repos: InMemoryRepositories,
  session: Session,
  turnId: TurnId,
  label: string,
  content: string,
) {
  await repos.messages.append({
    id: newId(),
    threadId: session.threadId,
    sessionId: session.id,
    turnId,
    role: 'tool',
    author: 'system',
    parts: [
      {
        type: 'tool_result',
        toolCallId: newId<ToolCallId>(),
        content,
        isError: false,
        toolName: 'desktop.inspect',
        observation: { target: 'desktop:window:Calc', label },
      },
    ],
    withdrawn: false,
    createdAt: clock.now(),
  });
}

describe('Compactor (S23)', () => {
  it('summarises only what came before the open request and advances the watermark', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), oldTurn);
    await append(repos, session, 'assistant', 'An old answer.', oldTurn);
    await append(repos, session, 'user', 'The open request, which must survive.', openTurn);

    const model = new ScriptedProvider([{ content: 'SUMMARY TEXT' }]);
    const compactor = new Compactor({
      models: new ModelRouter(
        new Map([[model.id, model]]),
        { purposes: { chat: 'scripted/m' }, fallbacks: {} },
        new ModelCatalog(),
        LOG,
      ),
      sessions: repos.sessions,
      clock,
      log: LOG,
    });
    const transcript = await repos.messages.listBySession(session.id);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const result = await compactor.compactIfNeeded(session, turn, transcript, 30);

    expect(result).toEqual({ summary: 'SUMMARY TEXT', lastMessageId: transcript[1]!.id });
    const prompt = (model.requests[0]!.messages[0]!.parts[0] as { text: string }).text;
    expect(prompt).toContain('An old request.');
    expect(prompt).toContain('An old answer.');
    expect(prompt).not.toContain('The open request');
    expect((await repos.sessions.get(session.id))!.summary).toBe('SUMMARY TEXT');
    expect((await repos.sessions.get(session.id))!.summaryMessageId).toBe(transcript[1]!.id);
    // The transcript itself is untouched.
    expect(await repos.messages.listBySession(session.id)).toHaveLength(3);
  });

  it('only summarises messages the existing summary does not already cover', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'Already covered.', oldTurn);
    const covered = await append(repos, session, 'assistant', 'Also covered.', oldTurn);
    await append(repos, session, 'user', 'Newly old message. '.repeat(20), oldTurn);
    const newestOld = await append(repos, session, 'assistant', 'Newly old answer.', oldTurn);
    await append(repos, session, 'user', 'The open request.', openTurn);
    await repos.sessions.setSummary(session.id, 'The earlier summary.', covered.id);

    const model = new ScriptedProvider([{ content: 'UPDATED SUMMARY' }]);
    const compactor = new Compactor({
      models: new ModelRouter(
        new Map([[model.id, model]]),
        { purposes: { chat: 'scripted/m' }, fallbacks: {} },
        new ModelCatalog(),
        LOG,
      ),
      sessions: repos.sessions,
      clock,
      log: LOG,
    });
    const transcript = await repos.messages.listBySession(session.id);
    const stored = (await repos.sessions.get(session.id))!;
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const result = await compactor.compactIfNeeded(stored, turn, transcript, 30);

    expect(result).toEqual({ summary: 'UPDATED SUMMARY', lastMessageId: newestOld.id });
    const prompt = (model.requests[0]!.messages[0]!.parts[0] as { text: string }).text;
    expect(prompt).toContain('The earlier summary.');
    expect(prompt).toContain('Newly old message.');
    expect(prompt).not.toContain('Already covered.');
    expect(prompt).not.toContain('The open request.');
  });

  it('lets Stop through instead of swallowing the summarize request', async () => {
    const { repos, session } = await seed();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), newId<TurnId>());
    await append(repos, session, 'user', 'The open request.', openTurn);

    const provider = new HangingProvider();
    const compactor = new Compactor({
      models: new ModelRouter(
        new Map([[provider.id, provider]]),
        { purposes: { chat: 'hang/m' }, fallbacks: {} },
        new ModelCatalog(),
        LOG,
      ),
      sessions: repos.sessions,
      clock,
      log: LOG,
    });
    const transcript = await repos.messages.listBySession(session.id);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const controller = new AbortController();
    const pending = compactor.compactIfNeeded(session, turn, transcript, 30, controller.signal);
    controller.abort(new Error('stopped by owner'));

    await expect(pending).rejects.toThrow('stopped by owner');
    expect((await repos.sessions.get(session.id))!.summary).toBeUndefined();
  });

  it('does nothing while the transcript fits the window', async () => {
    const { repos, session } = await seed();
    const turn = Turn.create({
      id: newId<TurnId>(),
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    await append(repos, session, 'user', 'Short.', turn.id);
    const transcript = await repos.messages.listBySession(session.id);
    const model = new ScriptedProvider([]);
    const compactor = new Compactor({
      models: new ModelRouter(
        new Map([[model.id, model]]),
        { purposes: { chat: 'scripted/m' }, fallbacks: {} },
        new ModelCatalog(),
        LOG,
      ),
      sessions: repos.sessions,
      clock,
      log: LOG,
    });

    expect(await compactor.compactIfNeeded(session, turn, transcript, 10_000)).toBeUndefined();
    expect(model.requests).toHaveLength(0);
  });
});

describe('Compactor: budgets and chunks (review fixes)', () => {
  function compactorWith(
    repos: InMemoryRepositories,
    model: ScriptedProvider,
    deps: { maxInputChars?: number } = {},
  ) {
    return new Compactor({
      models: new ModelRouter(
        new Map([[model.id, model]]),
        { purposes: { chat: 'scripted/m' }, fallbacks: {} },
        new ModelCatalog(),
        LOG,
      ),
      sessions: repos.sessions,
      clock,
      log: LOG,
      ...deps,
    });
  }

  it('compacts on the message limit when no window is known, keeping the newest half', async () => {
    const { repos, session } = await seed();
    for (let i = 0; i < 6; i++) {
      const t = newId<TurnId>();
      await append(repos, session, 'user', `Question ${i}.`, t);
      await append(repos, session, 'assistant', `Answer ${i}.`, t);
    }
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([{ content: 'SUMMARY' }]);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const transcript = await repos.messages.listBySession(session.id);
    const result = await compactorWith(repos, model).compactIfNeeded(session, turn, transcript, {
      maxMessages: 8,
    });

    // 13 messages, limit 8: the newest 4 or so stay, cut at the start of an exchange.
    expect(result).toEqual({ summary: 'SUMMARY', lastMessageId: transcript[9]!.id });
    const prompt = (model.requests[0]!.messages[0]!.parts[0] as { text: string }).text;
    expect(prompt).toContain('Question 0.');
    expect(prompt).toContain('Answer 4.');
    expect(prompt).not.toContain('Question 5.');
  });

  it('moves the watermark one round per turn, and a later turn continues (#153)', async () => {
    const { repos, session } = await seed();
    for (let i = 0; i < 4; i++) {
      const t = newId<TurnId>();
      await append(repos, session, 'user', `Old ${i} `.repeat(30), t);
      await append(repos, session, 'assistant', `Reply ${i}.`, t);
    }
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The open request.', openTurn);
    // Each exchange is ~230 characters; 300 fits one exchange per request.
    const model = new ScriptedProvider([
      { content: 'S1' },
      { content: 'S2' },
      { content: 'S3' },
      { content: 'S4' },
    ]);
    const compactor = compactorWith(repos, model, { maxInputChars: 300 });
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const firstTranscript = await repos.messages.listBySession(session.id);
    const first = await compactor.compactIfNeeded(session, turn, firstTranscript, 30);
    expect(model.requests).toHaveLength(1);
    expect(first).toEqual({ summary: 'S1', lastMessageId: firstTranscript[1]!.id });
    expect((await repos.sessions.get(session.id))!.summaryMessageId).toBe(firstTranscript[1]!.id);
    // A second step of the same turn does not summarize again.
    const again = await compactor.compactIfNeeded(
      (await repos.sessions.get(session.id))!,
      turn,
      await repos.messages.listBySession(session.id),
      30,
    );
    expect(again).toBeUndefined();
    expect(model.requests).toHaveLength(1);

    const nextTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The next request.', nextTurn);
    const next = Turn.create({
      id: nextTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    const secondTranscript = await repos.messages.listBySession(session.id);
    const second = await compactor.compactIfNeeded(
      (await repos.sessions.get(session.id))!,
      next,
      secondTranscript,
      30,
    );
    expect(model.requests).toHaveLength(2);
    const prompt = (model.requests[1]!.messages[0]!.parts[0] as { text: string }).text;
    expect(prompt).toContain('S1');
    expect(prompt).toContain('Old 1');
    expect(second?.lastMessageId).toBe(secondTranscript[3]!.id);
    expect((await repos.sessions.get(session.id))!.summaryMessageId).toBe(secondTranscript[3]!.id);
  });

  it('rebuilds from the start when the watermarked message is gone (#23)', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    await append(repos, session, 'user', 'First old question. '.repeat(10), oldTurn);
    const watermarked = await append(repos, session, 'assistant', 'First old answer.', oldTurn);
    await append(repos, session, 'user', 'Second old question. '.repeat(10), oldTurn);
    await append(repos, session, 'assistant', 'Second old answer.', oldTurn);
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([{ content: 'S1' }, { content: 'S2' }]);
    const transcript = await repos.messages.listBySession(session.id);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    // One exchange per round: the summary covers the first question and answer.
    const first = await compactorWith(repos, model, { maxInputChars: 300 }).compactIfNeeded(
      session,
      turn,
      transcript,
      30,
    );
    expect(first?.lastMessageId).toBe(watermarked.id);

    // Simulate the watermarked message disappearing from storage. A count would still skip two
    // messages; the id cannot be resolved, so nothing is trusted and the summary is rebuilt.
    const withoutWatermark = transcript.filter((m) => m.id !== watermarked.id);
    const nextTurn = Turn.create({
      id: newId<TurnId>(),
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    const second = await compactorWith(repos, model, { maxInputChars: 5_000 }).compactIfNeeded(
      (await repos.sessions.get(session.id))!,
      nextTurn,
      withoutWatermark,
      30,
    );

    expect(second?.lastMessageId).toBeDefined();
    expect(second?.lastMessageId).not.toBe(watermarked.id);
    const prompt = (model.requests[1]!.messages[0]!.parts[0] as { text: string }).text;
    expect(prompt).toContain('S1');
    expect(prompt).toContain('First old question.');
    expect(prompt).toContain('Second old question.');
  });

  it('keeps the watermark when its one round fails (#153)', async () => {
    const { repos, session } = await seed();
    for (let i = 0; i < 3; i++) {
      const t = newId<TurnId>();
      await append(repos, session, 'user', `Old ${i} `.repeat(30), t);
      await append(repos, session, 'assistant', `Reply ${i}.`, t);
    }
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([{ content: '' }]);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const result = await compactorWith(repos, model, { maxInputChars: 300 }).compactIfNeeded(
      session,
      turn,
      await repos.messages.listBySession(session.id),
      30,
    );

    expect(result).toBeUndefined();
    expect(model.requests).toHaveLength(1);
    expect((await repos.sessions.get(session.id))!.summaryMessageId).toBeUndefined();
  });
});

describe('Compactor: a reasoning model that answers nothing (#150)', () => {
  /** A compactor over a model that answers the summarize requests with the scripted replies. */
  function compactorWithModel(
    repos: InMemoryRepositories,
    model: ScriptedProvider,
    log: MemoryLogger,
  ) {
    return new Compactor({
      models: new ModelRouter(
        new Map([[model.id, model]]),
        { purposes: { chat: 'scripted/m' }, fallbacks: {} },
        new ModelCatalog(),
        log,
      ),
      sessions: repos.sessions,
      clock,
      log,
    });
  }

  it('asks for no reasoning and room for a summary, not just the reasoning', async () => {
    const { repos, session } = await seed();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), newId<TurnId>());
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([{ content: 'SUMMARY' }]);
    const compactor = compactorWithModel(repos, model, new MemoryLogger());
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    await compactor.compactIfNeeded(
      session,
      turn,
      await repos.messages.listBySession(session.id),
      30,
    );

    expect(model.requests[0]!.reasoning).toBe('off');
    expect(model.requests[0]!.maxOutputTokens).toBeGreaterThanOrEqual(2048);
  });

  it('warns with the finish reason and the token split when the summary is empty', async () => {
    const { repos, session } = await seed();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), newId<TurnId>());
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([
      {
        reasoning: 'Let me think about how to summarise this.',
        finishReason: 'length',
        usage: { inputTokens: 6535, outputTokens: 600, reasoningTokens: 600 },
      },
    ]);
    const log = new MemoryLogger();
    const compactor = compactorWithModel(repos, model, log);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });

    const result = await compactor.compactIfNeeded(
      session,
      turn,
      await repos.messages.listBySession(session.id),
      30,
    );

    expect(result).toBeUndefined();
    const warnings = log.records.filter((r) => r.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/empty/i);
    expect(warnings[0]!.context).toMatchObject({
      sessionId: session.id,
      finishReason: 'length',
      outputTokens: 600,
      reasoningTokens: 600,
    });
    expect((await repos.sessions.get(session.id))!.summary).toBeUndefined();
  });

  it('does not call the summarize model again in the same turn, step after step', async () => {
    const { repos, session } = await seed();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), newId<TurnId>());
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([
      { reasoning: 'Thinking only.', finishReason: 'length' },
      { content: 'A summary from the next turn.' },
    ]);
    const compactor = compactorWithModel(repos, model, new MemoryLogger());
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    const transcript = await repos.messages.listBySession(session.id);

    // Each model step of a turn builds the context again.
    expect(await compactor.compactIfNeeded(session, turn, transcript, 30)).toBeUndefined();
    expect(await compactor.compactIfNeeded(session, turn, transcript, 30)).toBeUndefined();
    expect(model.requests).toHaveLength(1);

    // A later turn tries once more, so a fixed model starts compacting again.
    const nextTurn = Turn.create({
      id: newId<TurnId>(),
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    expect(await compactor.compactIfNeeded(session, nextTurn, transcript, 30)).toEqual({
      summary: 'A summary from the next turn.',
      lastMessageId: transcript[1]!.id,
    });
    expect(model.requests).toHaveLength(2);
  });

  it('does not retry in the same turn after a failed request either', async () => {
    const { repos, session } = await seed();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), newId<TurnId>());
    await append(repos, session, 'user', 'The open request.', openTurn);
    // No reply, so the provider throws: the summary request fails.
    const model = new ScriptedProvider([]);
    const log = new MemoryLogger();
    const compactor = compactorWithModel(repos, model, log);
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    const transcript = await repos.messages.listBySession(session.id);

    expect(await compactor.compactIfNeeded(session, turn, transcript, 30)).toBeUndefined();
    expect(await compactor.compactIfNeeded(session, turn, transcript, 30)).toBeUndefined();

    expect(model.requests).toHaveLength(1);
    expect(log.records.filter((r) => r.level === 'warn')).toHaveLength(1);
  });

  it('is not called again for each step of a turn through the ContextBuilder', async () => {
    const { repos, session } = await seed();
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'An old request. '.repeat(20), newId<TurnId>());
    await append(repos, session, 'user', 'The open request.', openTurn);
    const model = new ScriptedProvider([{ reasoning: 'Thinking only.', finishReason: 'length' }]);
    const log = new MemoryLogger();
    const builder = new ContextBuilder({
      injectables: () => [],
      repos,
      ownerId: OWNER,
      log,
      contextWindow: 30,
      compactor: compactorWithModel(repos, model, log),
    });
    const turn = Turn.create({
      id: openTurn,
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    const stored = (await repos.sessions.get(session.id))!;

    await builder.build(stored, turn);
    await builder.build(stored, turn);

    expect(model.requests).toHaveLength(1);
  });
});

describe('ContextBuilder: the compaction summary replaces older messages (S23)', () => {
  it('puts the summary at the start of the history and leaves covered messages out', async () => {
    const { repos, session } = await seed();
    const turn = Turn.create({
      id: newId<TurnId>(),
      sessionId: session.id,
      source: 'user',
      createdAt: clock.now(),
    });
    const oldTurn = newId<TurnId>();
    await append(repos, session, 'user', 'Covered question.', oldTurn);
    const covered = await append(repos, session, 'assistant', 'Covered answer.', oldTurn);
    await append(repos, session, 'user', 'The open request.', turn.id);
    await repos.sessions.setSummary(session.id, 'They talked about something old.', covered.id);

    const saved = (await repos.sessions.get(session.id))!;
    const builder = new ContextBuilder({
      injectables: () => [new CompactionSummaryInjectable()],
      repos,
      ownerId: OWNER,
      log: LOG,
    });
    const built = await builder.build(saved, turn);

    expect(built.messages[0]!.role).toBe('system');
    expect(built.messages[0]!.parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('They talked about something old.'),
    });
    expect(JSON.stringify(built.messages)).not.toContain('Covered question.');
    expect(JSON.stringify(built.messages)).not.toContain('Covered answer.');
    expect(JSON.stringify(built.messages)).toContain('The open request.');
  });
});

describe('compaction end to end (F04 criterion 5)', () => {
  it('a long conversation compacts without losing the open request', async () => {
    const services = testServices();
    const repos = new InMemoryRepositories();
    await repos.owners.upsert({
      id: OWNER,
      displayName: 'Jeanne',
      timezone: 'Europe/Paris',
      locale: 'fr-FR',
    });
    // One chat reply, then the summary, then the reply to the open request.
    const provider = new ScriptedProvider([
      { content: 'First reply.' },
      { content: 'SUMMARY TEXT' },
      { content: 'Final reply.' },
    ]);
    const models = new ModelRouter(
      new Map([[provider.id, provider]]),
      { purposes: { chat: 'scripted/m' }, fallbacks: {} },
      new ModelCatalog([{ ref: 'scripted/m', contextWindow: 30 }]),
      services.log,
    );
    const tools = new ToolCatalog();
    const jobs = new InMemoryJobQueue(services.log, services.clock);
    const agent = new Agent({
      name: 'Test',
      ownerId: OWNER,
      models,
      tools,
      pipeline: new ToolPipeline(
        tools,
        defaultMiddlewares({ turnEvents: repos.turnEvents, clock: services.clock }),
      ),
      repos,
      jobs,
      ...services,
    });
    await jobs.start();
    await agent.start();

    await agent.send(`An old request. ${'words '.repeat(40)}`);
    const open = await agent.send('The open request, which must survive.');
    expect(open.reply).toBe('Final reply.');

    // The summarize call saw the old exchange, never the open request.
    const summarisePrompt = (provider.requests[1]!.messages[0]!.parts[0] as { text: string }).text;
    expect(summarisePrompt).toContain('An old request.');
    expect(summarisePrompt).not.toContain('The open request, which must survive.');

    // The answering call has the summary first, no covered messages, and the open request last.
    const request = provider.requests[2]!;
    expect(JSON.stringify(request.messages[0])).toContain('SUMMARY TEXT');
    expect(JSON.stringify(request.messages)).not.toContain('An old request.');
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')!;
    expect(JSON.stringify(lastUser)).toContain('The open request, which must survive.');

    const session = (await repos.sessions.get(open.sessionId))!;
    expect(session.summary).toBe('SUMMARY TEXT');
    const stored = await repos.messages.listBySession(open.sessionId);
    expect(session.summaryMessageId).toBe(stored[1]!.id);
    expect(stored).toHaveLength(4);
  });
});

/** A model that never answers until it is aborted, for the Stop path. */
class HangingProvider implements ModelProvider {
  readonly id = 'hang';
  async *stream(_request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelStreamEvent> {
    await new Promise<void>((_resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    yield { type: 'done', finishReason: 'other' }; // unreachable unless nothing aborts
  }
  async listModels() {
    return [];
  }
}

describe('Compactor: a desktop-like history (#153)', () => {
  const router = (model: ScriptedProvider) =>
    new ModelRouter(
      new Map([[model.id, model]]),
      { purposes: { chat: 'scripted/m' }, fallbacks: {} },
      new ModelCatalog(),
      LOG,
    );

  const turnOf = (session: Session, id: TurnId) =>
    Turn.create({ id, sessionId: session.id, source: 'user', createdAt: clock.now() });

  it('does not trigger on the message count when the window is known', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    for (let i = 0; i < 60; i++) {
      await append(repos, session, i % 2 === 0 ? 'user' : 'assistant', `Message ${i}.`, oldTurn);
    }
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'Open.', openTurn);
    const model = new ScriptedProvider([]);
    const compactor = new Compactor({
      models: router(model),
      sessions: repos.sessions,
      clock,
      log: LOG,
    });

    const transcript = await repos.messages.listBySession(session.id);
    expect(
      compactor.needsCompaction(transcript, { contextWindow: 1_048_576, maxMessages: 40 }),
    ).toBe(false);
  });

  it('spends one summarize round per turn on a big desktop replay, with stub observations', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    for (let i = 0; i < 40; i++) {
      await appendTool(repos, session, oldTurn, `snapshot s${i} of Calc`, 'TREE '.repeat(2000));
    }
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'Open request.', openTurn);
    const model = new ScriptedProvider([{ content: 'Short summary.' }]);
    const compactor = new Compactor({
      models: router(model),
      sessions: repos.sessions,
      clock,
      log: LOG,
      turnEvents: repos.turnEvents,
    });
    const turn = turnOf(session, openTurn);
    const transcript = await repos.messages.listBySession(session.id);

    const first = await compactor.compactIfNeeded(session, turn, transcript, {
      contextWindow: 20_000,
      maxMessages: 40,
    });
    expect(model.requests).toHaveLength(1);
    // The open request is the last message, so the watermark stays before it.
    expect(transcript.findIndex((m) => m.id === first?.lastMessageId)).toBeLessThan(40);
    const prompt = (model.requests[0]!.messages[0]!.parts[0] as { text: string }).text;
    expect(prompt).toContain('Observation: snapshot s0 of Calc, superseded');
    expect(prompt).not.toContain('TREE');

    // A later step of the same turn does not summarize again.
    const again = await compactor.compactIfNeeded(
      (await repos.sessions.get(session.id))!,
      turn,
      await repos.messages.listBySession(session.id),
      { contextWindow: 20_000, maxMessages: 40 },
    );
    expect(again).toBeUndefined();
    expect(model.requests).toHaveLength(1);

    const events = await repos.turnEvents.listByTurn(openTurn);
    const summarize = events.find((event) => event.kind === 'summarize');
    expect(summarize).toBeDefined();
    expect(typeof summarize!.data.ms).toBe('number');
    expect(summarize!.data.words).toBe(2);
  });

  it('re-asks once for a shorter summary and never stores a cut one', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    await append(repos, session, 'user', 'Old request. '.repeat(30), oldTurn);
    await append(repos, session, 'assistant', 'Old answer.', oldTurn);
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The open request.', openTurn);
    const long = 'word '.repeat(300);
    const model = new ScriptedProvider([
      { content: long, finishReason: 'length' },
      { content: 'A short summary.' },
    ]);
    const compactor = new Compactor({
      models: router(model),
      sessions: repos.sessions,
      clock,
      log: LOG,
      turnEvents: repos.turnEvents,
    });
    const turn = turnOf(session, openTurn);

    const result = await compactor.compactIfNeeded(
      session,
      turn,
      await repos.messages.listBySession(session.id),
      30,
    );
    expect(model.requests).toHaveLength(2);
    expect(result?.summary).toBe('A short summary.');
    const second = (model.requests[1]!.messages[0]!.parts[0] as { text: string }).text;
    expect(second).toContain('second attempt');
  });

  it('keeps the previous summary when both attempts are cut', async () => {
    const { repos, session } = await seed();
    const oldTurn = newId<TurnId>();
    await append(repos, session, 'user', 'Old request. '.repeat(30), oldTurn);
    await append(repos, session, 'assistant', 'Old answer.', oldTurn);
    const openTurn = newId<TurnId>();
    await append(repos, session, 'user', 'The open request.', openTurn);
    const long = 'word '.repeat(300);
    const model = new ScriptedProvider([
      { content: long, finishReason: 'length' },
      { content: long, finishReason: 'length' },
    ]);
    const compactor = new Compactor({
      models: router(model),
      sessions: repos.sessions,
      clock,
      log: LOG,
    });

    const result = await compactor.compactIfNeeded(
      session,
      turnOf(session, openTurn),
      await repos.messages.listBySession(session.id),
      30,
    );
    expect(result).toBeUndefined();
    expect(model.requests).toHaveLength(2);
    expect((await repos.sessions.get(session.id))!.summary).toBeUndefined();
  });
});
