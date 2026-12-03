/**
 * The behaviour every Repositories adapter must have. Run against the in-memory adapter in unit tests
 * and against Postgres in integration tests, so both behave the same.
 */
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/domain/errors.js';
import {
  asId,
  newId,
  type ApprovalId,
  type MessageId,
  type OwnerId,
  type SessionId,
} from '../../src/domain/model/ids.js';
import { Approval } from '../../src/domain/model/Approval.js';
import type { Message } from '../../src/domain/model/Message.js';
import { Money } from '../../src/domain/model/Money.js';
import { Session } from '../../src/domain/model/Session.js';
import { Turn } from '../../src/domain/model/Turn.js';
import type { Repositories } from '../../src/ports/Repositories.js';

const at = (s: number) => new Date(Date.UTC(2026, 2, 1, 10, 0, s));

export function describeRepositoryContract(name: string, create: () => Promise<Repositories>) {
  describe(`${name}: repository contract`, () => {
    const owner: OwnerId = asId('owner-1');

    const seed = async (repos: Repositories) => {
      await repos.owners.upsert({ id: owner, displayName: 'Sam', timezone: 'UTC', locale: 'en' });
      const thread = await repos.threads.getOrCreateForOwner(owner, at(0));
      const session = new Session(newId(), thread.id, 'chat', at(1));
      await repos.sessions.insert(session);
      return { thread, session };
    };

    const message = (session: Session, text: string, s: number): Message => ({
      id: newId(),
      threadId: session.threadId,
      sessionId: session.id,
      role: 'user',
      author: 'owner',
      parts: [{ type: 'text', text }],
      channel: 'cli',
      withdrawn: false,
      createdAt: at(s),
    });

    const turn = (sessionId: SessionId, s: number) =>
      Turn.create({ id: newId(), sessionId, source: 'user', createdAt: at(s) });

    it('upserts and reads owners', async () => {
      const repos = await create();
      await repos.owners.upsert({ id: owner, displayName: 'Sam', timezone: 'UTC', locale: 'en' });
      await repos.owners.upsert({
        id: owner,
        displayName: 'Samantha',
        timezone: 'Europe/Paris',
        locale: 'fr',
      });
      expect(await repos.owners.get(owner)).toEqual({
        id: owner,
        displayName: 'Samantha',
        timezone: 'Europe/Paris',
        locale: 'fr',
      });
      expect(await repos.owners.get(asId('missing'))).toBeUndefined();
    });

    it('creates one active thread per owner and returns it again', async () => {
      const repos = await create();
      await repos.owners.upsert({ id: owner, displayName: 'Sam', timezone: 'UTC', locale: 'en' });
      const a = await repos.threads.getOrCreateForOwner(owner, at(0));
      const b = await repos.threads.getOrCreateForOwner(owner, at(5));
      expect(b.id).toBe(a.id);
      expect(b.status).toBe('active');
      expect((await repos.threads.get(a.id))!.createdAt).toEqual(at(0));
    });

    it('stores sessions and finds the main chat session', async () => {
      const repos = await create();
      const { thread, session } = await seed(repos);
      await repos.sessions.insert(new Session(newId(), thread.id, 'task', at(2)));
      await repos.sessions.insert(new Session(newId(), thread.id, 'chat', at(3)));
      expect((await repos.sessions.findMainChat(thread.id))!.id).toBe(session.id);
      expect((await repos.sessions.listByThread(thread.id)).map((s) => s.kind)).toEqual([
        'chat',
        'task',
        'chat',
      ]);
      const loaded = await repos.sessions.get(session.id);
      expect(loaded).toBeInstanceOf(Session);
      expect(loaded!.createdAt).toEqual(at(1));
    });

    it('appends messages and lists them oldest first, with a limit on the most recent', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      for (const [i, text] of ['one', 'two', 'three'].entries()) {
        await repos.messages.append(message(session, text, 10 + i));
      }
      const all = await repos.messages.listBySession(session.id);
      expect(all.map((m) => (m.parts[0] as { text: string }).text)).toEqual([
        'one',
        'two',
        'three',
      ]);
      const recent = await repos.messages.listBySession(session.id, { limit: 2 });
      expect(recent.map((m) => (m.parts[0] as { text: string }).text)).toEqual(['two', 'three']);
      const older = await repos.messages.listBySession(session.id, {
        limit: 1,
        before: all[2]!.id,
      });
      expect(older.map((m) => (m.parts[0] as { text: string }).text)).toEqual(['two']);
      expect(await repos.messages.listBySession(session.id, { before: all[0]!.id })).toHaveLength(
        0,
      );
      expect(
        await repos.messages.listBySession(session.id, { before: asId<MessageId>('missing') }),
      ).toHaveLength(0);
      expect(all[0]).toMatchObject({
        role: 'user',
        author: 'owner',
        channel: 'cli',
        withdrawn: false,
      });
      expect(all[0]!.createdAt).toEqual(at(10));
      expect(await repos.messages.get(all[1]!.id)).toEqual(all[1]);
    });

    it('withdraws only the owner messages of a turn', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 15);
      await repos.turns.insert(t);
      const mine = { ...message(session, 'do it', 16), turnId: t.id };
      const reply = {
        ...message(session, 'ok', 17),
        turnId: t.id,
        role: 'assistant' as const,
        author: 'assistant' as const,
      };
      const other = message(session, 'unrelated', 18);
      for (const m of [mine, reply, other]) await repos.messages.append(m);
      expect(await repos.messages.withdrawByTurn(t.id)).toBe(1);
      const byId = new Map(
        (await repos.messages.listBySession(session.id)).map((m) => [m.id, m.withdrawn]),
      );
      expect([byId.get(mine.id), byId.get(reply.id), byId.get(other.id)]).toEqual([
        true,
        false,
        false,
      ]);
      expect(await repos.messages.withdrawByTurn(t.id)).toBe(0);
    });

    it('lists the owner messages of one turn, oldest first, withdrawn ones included', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 15);
      const otherTurn = turn(session.id, 16);
      await repos.turns.insert(t);
      await repos.turns.insert(otherTurn);
      const first = { ...message(session, 'first', 17), turnId: t.id, withdrawn: true };
      const reply = {
        ...message(session, 'ok', 18),
        turnId: t.id,
        role: 'assistant' as const,
        author: 'assistant' as const,
      };
      const second = { ...message(session, 'second', 19), turnId: t.id };
      const elsewhere = { ...message(session, 'elsewhere', 20), turnId: otherTurn.id };
      for (const m of [first, reply, second, elsewhere]) await repos.messages.append(m);

      const listed = await repos.messages.listOwnerByTurn(t.id);
      expect(listed.map((m) => m.id)).toEqual([first.id, second.id]);
      expect(listed[0]!.withdrawn).toBe(true);
      expect(listed[1]!.withdrawn).toBe(false);
    });

    it('strips U+0000 from every string before storing (#101)', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const m: Message = {
        ...message(session, 'hello\u0000world', 30),
        parts: [
          { type: 'text', text: 'hello\u0000world' },
          {
            type: 'tool_call',
            call: { id: asId('c1'), name: 'x', arguments: { text: 'a\u0000b' } },
          },
          { type: 'tool_result', toolCallId: asId('c1'), content: 'c\u0000d', isError: false },
        ],
      };
      await repos.messages.append(m);

      const [stored] = await repos.messages.listBySession(session.id);
      expect(stored!.parts).toEqual([
        { type: 'text', text: 'helloworld' },
        { type: 'tool_call', call: { id: asId('c1'), name: 'x', arguments: { text: 'ab' } } },
        { type: 'tool_result', toolCallId: asId('c1'), content: 'cd', isError: false },
      ]);
    });

    it('keeps rich content parts intact', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const m: Message = {
        ...message(session, '', 10),
        role: 'assistant',
        author: 'assistant',
        parts: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'Result: ' },
          {
            type: 'tool_call',
            call: { id: asId('c1'), name: 'calculator', arguments: { expression: '1+1' } },
          },
          { type: 'tool_result', toolCallId: asId('c1'), content: '2', isError: false },
        ],
      };
      await repos.messages.append(m);
      expect((await repos.messages.get(m.id))!.parts).toEqual(m.parts);
    });

    it('updates a turn only when its stored status matches (compare-and-set)', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 20);
      await repos.turns.insert(t);

      const a = (await repos.turns.get(t.id))!;
      const b = (await repos.turns.get(t.id))!;
      a.start(at(21));
      b.start(at(22));
      expect(await repos.turns.update(a, 'queued')).toBe(true);
      expect(await repos.turns.update(b, 'queued')).toBe(false); // someone else already started it

      const stored = (await repos.turns.get(t.id))!;
      expect(stored.status).toBe('running');
      expect(stored.toProps().startedAt).toEqual(at(21));
    });

    it('lists turns by status and by session, oldest first', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t1 = turn(session.id, 30);
      const t2 = turn(session.id, 31);
      await repos.turns.insert(t2);
      await repos.turns.insert(t1);
      t2.start(at(32));
      await repos.turns.update(t2, 'queued');
      expect((await repos.turns.listByStatus('queued')).map((t) => t.id)).toEqual([t1.id]);
      expect((await repos.turns.listByStatus('running')).map((t) => t.id)).toEqual([t2.id]);
      expect((await repos.turns.listBySession(session.id)).map((t) => t.id)).toEqual([
        t1.id,
        t2.id,
      ]);
    });

    it('commits a unit of work and rolls everything back when it throws', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const kept = message(session, 'kept', 40);
      await repos.uow.run(async (tx) => {
        await repos.messages.append(kept, tx);
        await repos.turns.insert(turn(session.id, 40), tx);
      });

      const lost = message(session, 'lost', 41);
      const lostTurn = turn(session.id, 41);
      await expect(
        repos.uow.run(async (tx) => {
          await repos.messages.append(lost, tx);
          await repos.turns.insert(lostTurn, tx);
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      expect(await repos.messages.get(kept.id)).toBeDefined();
      expect(await repos.messages.get(lost.id)).toBeUndefined();
      expect(await repos.turns.get(lostTurn.id)).toBeUndefined();
    });

    it('appends turn events in order', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 50);
      await repos.turns.insert(t);
      await repos.turnEvents.append({
        turnId: t.id,
        kind: 'model_call',
        data: { n: 1 },
        at: at(51),
      });
      await repos.turnEvents.append({
        turnId: t.id,
        kind: 'tool_start',
        data: { n: 2 },
        at: at(52),
      });
      const events = await repos.turnEvents.listByTurn(t.id);
      expect(events.map((e) => [e.kind, e.data.n])).toEqual([
        ['model_call', 1],
        ['tool_start', 2],
      ]);
      expect(events[0]!.at).toEqual(at(51));
    });

    it('records usage with and without a known cost, and lists it by time', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 70);
      await repos.turns.insert(t);
      await repos.usage.append({
        ownerId: owner,
        turnId: t.id,
        sessionId: session.id,
        purpose: 'chat',
        provider: 'deepseek',
        model: 'deepseek-flash',
        inputTokens: 1200,
        outputTokens: 80,
        cachedInputTokens: 1000,
        reasoningTokens: 20,
        background: true,
        cost: Money.fromMicros(345, 'USD'),
        at: at(71),
      });
      await repos.usage.append({
        ownerId: owner,
        provider: 'local',
        model: 'qwen3:4b',
        inputTokens: 50,
        outputTokens: 5,
        at: at(72),
      });
      const rows = await repos.usage.listSince(owner, at(71));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        turnId: t.id,
        sessionId: session.id,
        purpose: 'chat',
        cachedInputTokens: 1000,
        background: true,
      });
      expect(rows[0]!.cost!.micros).toBe(345);
      expect(rows[0]!.at).toEqual(at(71));
      expect(rows[1]!.cost).toBeUndefined();
      expect(rows[1]!.background).toBe(false);
      expect(await repos.usage.listSince(owner, at(72))).toHaveLength(1);
    });

    it('stores a compaction summary and the id of the last message it covers', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      expect((await repos.sessions.get(session.id))!.summaryMessageId).toBeUndefined();
      const last = message(session, 'The budget.', 2);
      await repos.messages.append(last);
      await repos.sessions.setSummary(session.id, 'They discussed the budget.', last.id);
      const loaded = (await repos.sessions.get(session.id))!;
      expect(loaded.summary).toBe('They discussed the budget.');
      expect(loaded.summaryMessageId).toBe(last.id);
      await expect(repos.sessions.setSummary(asId('missing'), 'x', last.id)).rejects.toThrow();
    });

    it('stores SOUL fragments and numbered revisions', async () => {
      const repos = await create();
      await seed(repos);
      expect(await repos.soul.currentRevision(owner)).toBeUndefined();
      await repos.soul.replaceFragments(
        owner,
        [
          { id: 'base', kind: 'base', body: 'Base.', position: 0 },
          { id: 'trait', kind: 'trait', body: 'A trait.', position: 1 },
          { id: 'terse', kind: 'session', sessionKind: 'task', body: 'Be terse.', position: 2 },
        ],
        at(80),
      );
      const fragments = await repos.soul.fragments(owner);
      expect(fragments.map((f) => f.id)).toEqual(['base', 'trait', 'terse']);
      expect(fragments[2]).toMatchObject({ kind: 'session', sessionKind: 'task' });

      await repos.soul.appendRevision(owner, {
        revision: 1,
        body: 'Base.\n\nA trait.',
        fragments,
        source: 'initial',
        createdAt: at(81),
      });
      const edited = [
        { id: 'base', kind: 'base' as const, body: 'Base, edited.', position: 0 },
        { id: 'trait', kind: 'trait' as const, body: 'A trait.', position: 1 },
      ];
      await repos.soul.appendRevision(owner, {
        revision: 2,
        body: 'Base, edited.\n\nA trait.',
        fragments: edited,
        source: 'owner',
        createdAt: at(82),
      });
      expect(await repos.soul.currentRevision(owner)).toEqual({
        revision: 2,
        body: 'Base, edited.\n\nA trait.',
        fragments: edited,
        source: 'owner',
        createdAt: at(82),
      });
      expect((await repos.soul.revisions(owner)).map((r) => r.revision)).toEqual([1, 2]);

      // Replacing the fragments replaces the whole set, not one at a time.
      await repos.soul.replaceFragments(
        owner,
        [{ id: 'base-2', kind: 'base', body: 'New base.', position: 0 }],
        at(83),
      );
      expect((await repos.soul.fragments(owner)).map((f) => f.body)).toEqual(['New base.']);
    });

    it('lists recent events newest first, filtered by kind and time (activity log)', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 50);
      await repos.turns.insert(t);
      const append = (kind: 'tool_start' | 'tool_end' | 'note', at: Date) =>
        repos.turnEvents.append({ turnId: t.id, kind, data: { kind }, at });
      await append('tool_end', at(1));
      await append('tool_start', at(2));
      await append('tool_end', at(3));
      await append('note', at(4));

      expect(
        (await repos.turnEvents.listRecent(owner, { kinds: ['tool_end'], limit: 1 })).map(
          (e) => e.at,
        ),
      ).toEqual([at(3)]);
      expect((await repos.turnEvents.listRecent(owner)).map((e) => e.at)).toEqual([
        at(4),
        at(3),
        at(2),
        at(1),
      ]);
      expect((await repos.turnEvents.listRecent(owner, { since: at(3) })).map((e) => e.at)).toEqual(
        [at(4), at(3)],
      );
    });

    it('budget: holds money before a request, settles or releases it, and counts usage', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const since = at(0);
      const limits = { monthly: Money.of(1), background: Money.of(1) };
      const input = (
        id: string,
        amount: number,
        extra: { background?: boolean; enforce?: boolean } = {},
      ) => ({
        ownerId: owner,
        id,
        amount: Money.of(amount),
        background: true,
        enforce: true,
        since,
        limits,
        now: at(1),
        sessionId: session.id,
        ...extra,
      });

      expect(await repos.budget.reserve(input('hold-1', 0.6))).toMatchObject({
        reserved: true,
      });
      expect((await repos.budget.heldSince(owner, since, 'USD')).micros).toBe(600_000);
      expect((await repos.budget.spentSince(owner, since, 'USD')).micros).toBe(0);

      // A second hold of the same size would pass the monthly limit.
      expect(await repos.budget.reserve(input('hold-2', 0.6))).toEqual({
        reserved: false,
        reason: 'monthly_limit',
      });

      // Settling frees the hold; the usage row becomes the real spend.
      await repos.budget.settle('hold-1', at(2));
      expect((await repos.budget.heldSince(owner, since, 'USD')).micros).toBe(0);
      await repos.usage.append({
        ownerId: owner,
        sessionId: session.id,
        provider: 'deepseek',
        model: 'deepseek-flash',
        inputTokens: 10,
        outputTokens: 5,
        background: true,
        cost: Money.of(0.4),
        at: at(3),
      });
      expect((await repos.budget.spentSince(owner, since, 'USD')).micros).toBe(400_000);
      // Owner-started spend is counted separately too.
      expect((await repos.budget.spentSince(owner, since, 'USD', false)).micros).toBe(0);

      // Exactly the limit is allowed.
      expect((await repos.budget.reserve(input('hold-3', 0.6))).reserved).toBe(true);
      await repos.budget.release('hold-3', at(4));
      expect((await repos.budget.heldSince(owner, since, 'USD')).micros).toBe(0);

      // An owner-started request is never refused, but its hold counts.
      expect(
        (await repos.budget.reserve(input('hold-4', 5, { background: false, enforce: false })))
          .reserved,
      ).toBe(true);
      expect(await repos.budget.reserve(input('hold-5', 1))).toEqual({
        reserved: false,
        reason: 'monthly_limit',
      });
    });

    it('budget: refuses a limit in another currency as a config error', async () => {
      const repos = await create();

      await expect(
        repos.budget.reserve({
          ownerId: owner,
          id: 'hold-eur',
          amount: Money.of(0.5, 'EUR'),
          background: true,
          enforce: true,
          since: at(0),
          limits: { monthly: Money.of(1), background: Money.of(1) },
          now: at(1),
        }),
      ).rejects.toBeInstanceOf(ConfigError);
    });

    it('budget: lets only one of two concurrent reservations through', async () => {
      const repos = await create();
      await seed(repos);
      const since = at(0);
      const limits = { monthly: Money.of(1), background: Money.of(1) };
      const reserve = (id: string) =>
        repos.budget.reserve({
          ownerId: owner,
          id,
          amount: Money.of(0.6),
          background: true,
          enforce: true,
          since,
          limits,
          now: at(1),
        });

      const results = await Promise.all([reserve('a'), reserve('b')]);

      expect(results.filter((r) => r.reserved)).toHaveLength(1);
      expect((await repos.budget.heldSince(owner, since, 'USD')).micros).toBe(600_000);
    });

    it('budget: releases every open hold at startup', async () => {
      const repos = await create();
      await seed(repos);
      const since = at(0);
      const limits = { monthly: Money.of(1), background: Money.of(1) };
      const reserve = (id: string) =>
        repos.budget.reserve({
          ownerId: owner,
          id,
          amount: Money.of(0.1),
          background: true,
          enforce: true,
          since,
          limits,
          now: at(1),
        });
      await reserve('a');
      await reserve('b');

      expect(await repos.budget.releaseAllHeld(at(2))).toBe(2);
      expect((await repos.budget.heldSince(owner, since, 'USD')).micros).toBe(0);
    });

    it('budget: counts one session since a time, ignoring other sessions and older spend', async () => {
      const repos = await create();
      const { thread, session } = await seed(repos);
      const other = new Session(newId(), thread.id, 'chat', at(1));
      await repos.sessions.insert(other);
      const usage = (sessionId: typeof session.id, amount: number, when: Date) =>
        repos.usage.append({
          ownerId: owner,
          sessionId,
          provider: 'test',
          model: 'm',
          inputTokens: 1,
          outputTokens: 1,
          cost: Money.of(amount),
          at: when,
        });
      await usage(session.id, 0.2, at(10));
      await usage(session.id, 0.3, at(11));
      await usage(other.id, 0.9, at(11));
      await usage(session.id, 0.4, at(9)); // before the window

      expect((await repos.budget.sessionSpentSince(owner, session.id, at(9), 'USD')).micros).toBe(
        500_000,
      );

      // An open hold in the session counts as spend in flight.
      await repos.budget.reserve({
        ownerId: owner,
        id: 'hold-session',
        amount: Money.of(0.25),
        background: false,
        enforce: false,
        since: at(0),
        limits: { monthly: Money.of(1), background: Money.of(1) },
        now: at(12),
        sessionId: session.id,
      });
      expect((await repos.budget.sessionSpentSince(owner, session.id, at(9), 'USD')).micros).toBe(
        750_000,
      );
    });

    it('budget: claims one limit notice per owner, period and kind', async () => {
      const repos = await create();
      await seed(repos);
      const other: OwnerId = asId('owner-2');
      await repos.owners.upsert({ id: other, displayName: 'Alex', timezone: 'UTC', locale: 'en' });
      const march = new Date(Date.UTC(2026, 2, 1));
      const april = new Date(Date.UTC(2026, 3, 1));
      const claim = (
        ownerId: OwnerId,
        periodStart: Date,
        kind: 'monthly_limit' | 'background_allowance',
      ) => repos.budget.claimLimitNotice({ ownerId, periodStart, kind });

      expect(await claim(owner, march, 'monthly_limit')).toBe(true);
      expect(await claim(owner, march, 'monthly_limit')).toBe(false);
      expect(await claim(owner, march, 'background_allowance')).toBe(true);
      expect(await claim(owner, march, 'background_allowance')).toBe(false);
      expect(await claim(other, march, 'monthly_limit')).toBe(true);
      expect(await claim(owner, april, 'monthly_limit')).toBe(true);

      // Two cores claiming at once: exactly one wins.
      const concurrent = await Promise.all([
        claim(other, april, 'background_allowance'),
        claim(other, april, 'background_allowance'),
      ]);
      expect(concurrent.filter(Boolean)).toHaveLength(1);
    });

    it('stores channel bindings, their verification and their session (S31)', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      expect(await repos.bindings.get('telegram', '42')).toBeUndefined();

      await repos.bindings.upsert({
        channel: 'telegram',
        externalChatId: '42',
        ownerId: owner,
        verifiedAt: at(90),
      });
      expect(await repos.bindings.get('telegram', '42')).toEqual({
        channel: 'telegram',
        externalChatId: '42',
        ownerId: owner,
        verifiedAt: at(90),
      });

      // /new sets the chat's session without losing the verification.
      await repos.bindings.upsert({
        channel: 'telegram',
        externalChatId: '42',
        ownerId: owner,
        verifiedAt: at(90),
        sessionId: session.id,
      });
      expect(await repos.bindings.get('telegram', '42')).toMatchObject({
        verifiedAt: at(90),
        sessionId: session.id,
      });

      // An open channel can have an unverified binding (the webhook).
      await repos.bindings.upsert({ channel: 'webhook', externalChatId: 'd1', ownerId: owner });
      expect((await repos.bindings.get('webhook', 'd1'))!.verifiedAt).toBeUndefined();
    });

    it('rejects duplicate ids', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const m = message(session, 'x', 60);
      await repos.messages.append(m);
      await expect(repos.messages.append(m)).rejects.toThrow();
      await expect(repos.sessions.insert(session)).rejects.toThrow();
    });

    it('stores approvals, filters them, and moves status by compare-and-set (S36)', async () => {
      const repos = await create();
      const { session } = await seed(repos);
      const t = turn(session.id, 70);
      await repos.turns.insert(t);

      const approval = (id: string, createdAt: Date) =>
        Approval.request({
          id: asId<ApprovalId>(id),
          ownerId: owner,
          turnId: t.id,
          sessionId: session.id,
          tool: 'test.notify',
          effect: 'external',
          target: 'core',
          actionHash: 'a'.repeat(64),
          arguments: { text: 'Hello' },
          summary: 'test.notify (external)',
          reason: 'the owner must approve it',
          createdAt,
        });
      const first = approval('a1', at(70));
      const second = approval('a2', at(71));
      await repos.approvals.insert(first);
      await repos.approvals.insert(second);

      const loaded = await repos.approvals.get(asId<ApprovalId>('a1'));
      expect(loaded).toBeInstanceOf(Approval);
      expect(loaded!.toProps()).toMatchObject({
        tool: 'test.notify',
        effect: 'external',
        arguments: { text: 'Hello' },
        summary: 'test.notify (external)',
        reason: 'the owner must approve it',
        status: 'pending',
        createdAt: at(70),
      });

      // Newest first, with filters.
      expect((await repos.approvals.list({ turnId: t.id })).map((a) => a.id)).toEqual(['a2', 'a1']);
      expect(await repos.approvals.list({ status: 'approved' })).toEqual([]);
      expect((await repos.approvals.list({ limit: 1 })).map((a) => a.id)).toEqual(['a2']);

      // Compare-and-set: the second approve of the same approval changes nothing.
      const approve = Approval.restore(first.toProps());
      approve.approve(at(72));
      expect(await repos.approvals.update(approve, 'pending')).toBe(true);
      const again = Approval.restore(first.toProps());
      again.approve(at(73));
      expect(await repos.approvals.update(again, 'pending')).toBe(false);
      expect((await repos.approvals.get(asId<ApprovalId>('a1')))!.status).toBe('approved');
      expect(
        (await repos.approvals.list({ status: ['pending', 'approved'] })).map((a) => a.status),
      ).toEqual(['pending', 'approved']);
    });
  });
}
