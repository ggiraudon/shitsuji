import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemoryLogger } from '../../../src/adapters/logging/loggers.js';
import { HandoffStore } from '../../../src/adapters/files/HandoffStore.js';
import { ConfinedOutboundFileGuard } from '../../../src/adapters/files/ConfinedOutboundFileGuard.js';
import { TelegramChannelAdapter } from '../../../src/adapters/channels/TelegramChannelAdapter.js';
import type {
  TelegramIncoming,
  TelegramTransport,
} from '../../../src/adapters/channels/TelegramTransport.js';
import { asId, type SessionId, type TurnId } from '../../../src/domain/model/ids.js';
import type { InboundMessage, OutboundMessage } from '../../../src/ports/ChannelAdapter.js';
import { describeChannelContract } from '../../contracts/channel.contract.js';
import { until } from '../../helpers.js';

class FakeTelegram implements TelegramTransport {
  readonly sent: { chatId: string; html: string; plain: string }[] = [];
  readonly deleted: { chatId: string; messageId: number }[] = [];
  readonly typed: string[] = [];
  readonly downloads: string[] = [];
  readonly documents: { chatId: string; name: string; bytes: Uint8Array; caption?: string }[] = [];
  readonly approvals: {
    chatId: string;
    html: string;
    buttons: { text: string; data: string }[];
  }[] = [];
  readonly answered: { id: string; text: string }[] = [];
  readonly edits: { chatId: string; messageId: number; html: string }[] = [];
  started = 0;
  stopped = 0;
  failDownload = false;
  /** When set, a "Working…" message waits for it, so a reply can overtake it (#42). */
  workingGate?: Promise<void>;
  private handler?: (message: TelegramIncoming) => void;

  async start(onMessage: (message: TelegramIncoming) => void): Promise<void> {
    this.handler = onMessage;
    this.started++;
  }
  async stop(): Promise<void> {
    this.stopped++;
    this.handler = undefined;
  }
  async sendMessage(chatId: string, html: string, plain: string): Promise<number> {
    if (html === 'Working…' && this.workingGate) await this.workingGate;
    this.sent.push({ chatId, html, plain });
    return this.sent.length;
  }
  async editMessage(chatId: string, messageId: number, html: string): Promise<void> {
    this.edits.push({ chatId, messageId, html });
  }
  async deleteMessage(chatId: string, messageId: number): Promise<void> {
    this.deleted.push({ chatId, messageId });
  }
  async sendTyping(chatId: string): Promise<void> {
    this.typed.push(chatId);
  }
  async downloadFile(fileId: string): Promise<Uint8Array> {
    this.downloads.push(fileId);
    if (this.failDownload) throw new Error('download failed');
    return new Uint8Array([1, 2, 3]);
  }
  async sendDocument(
    chatId: string,
    name: string,
    bytes: Uint8Array,
    caption?: string,
  ): Promise<number> {
    this.documents.push({ chatId, name, bytes, ...(caption && { caption }) });
    return 100 + this.documents.length;
  }
  async sendApproval(
    chatId: string,
    html: string,
    buttons: readonly { text: string; data: string }[],
  ): Promise<number> {
    this.approvals.push({ chatId, html, buttons: [...buttons] });
    return 200 + this.approvals.length;
  }
  async answerCallback(id: string, text: string): Promise<void> {
    this.answered.push({ id, text });
  }
  receive(message: TelegramIncoming): void {
    this.handler?.(message);
  }
}

async function setup() {
  const transport = new FakeTelegram();
  const adapter = new TelegramChannelAdapter(transport, new MemoryLogger());
  const received: InboundMessage[] = [];
  await adapter.start({
    receive: async (message) => {
      received.push(message);
      return {
        kind: 'turn',
        sessionId: asId<SessionId>('session'),
        turnId: asId<TurnId>('turn'),
        steered: false,
      };
    },
  });
  return { adapter, transport, received };
}

const reply = (markdown: string): OutboundMessage => ({
  intent: 'final',
  parts: [{ kind: 'text', markdown }],
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setupFiles(accepts = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shitsuji-telegram-'));
  dirs.push(dir);
  const transport = new FakeTelegram();
  const adapter = new TelegramChannelAdapter(transport, new MemoryLogger(), {
    handoff: new HandoffStore(dir),
  });
  const received: InboundMessage[] = [];
  await adapter.start({
    accepts: async () => accepts,
    receive: async (message) => {
      received.push(message);
      return {
        kind: 'turn',
        sessionId: asId<SessionId>('session'),
        turnId: asId<TurnId>('turn'),
        steered: false,
      };
    },
  });
  return { adapter, transport, received, dir };
}

describe('TelegramChannelAdapter (S32)', () => {
  it('requires pairing and starts the transport', async () => {
    const { adapter, transport } = await setup();
    expect(adapter.requiresPairing).toBe(true);
    expect(transport.started).toBe(1);
    await adapter.stop();
    expect(transport.stopped).toBe(1);
  });

  it('turns a Telegram update into an InboundMessage', async () => {
    const { transport, received } = await setup();

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 5,
      text: '/start ABCD2345',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    });

    await until(() => received.length === 1);
    expect(received[0]).toMatchObject({
      channel: 'telegram',
      chatId: '42',
      text: '/start ABCD2345',
      externalId: '5',
    });
  });

  it('delivers Markdown as Telegram HTML', async () => {
    const { adapter, transport } = await setup();

    const receipt = await adapter.deliver({ chatId: '42' }, reply('**Hi** <there>'));

    expect(receipt).toEqual({ delivered: true, externalId: '1' });
    expect(transport.sent).toEqual([
      { chatId: '42', html: '<b>Hi</b> &lt;there&gt;', plain: '**Hi** <there>' },
    ]);
  });

  it('splits a long reply into several messages', async () => {
    const { adapter, transport } = await setup();

    await adapter.deliver({ chatId: '42' }, reply('x'.repeat(9000)));

    expect(transport.sent.length).toBeGreaterThan(1);
  });

  it('shows one working message and removes it when the reply arrives', async () => {
    const { adapter, transport } = await setup();

    await adapter.typing({ chatId: '42' });
    await adapter.typing({ chatId: '42' }); // already showing: no second message
    expect(transport.typed).toEqual(['42']);
    expect(transport.sent).toEqual([{ chatId: '42', html: 'Working…', plain: 'Working…' }]);

    await adapter.deliver({ chatId: '42' }, reply('Done.'));

    expect(transport.deleted).toEqual([{ chatId: '42', messageId: 1 }]);
    expect(transport.sent.at(-1)).toEqual({ chatId: '42', html: 'Done.', plain: 'Done.' });
  });
});

describeChannelContract(
  'telegram',
  () => new TelegramChannelAdapter(new FakeTelegram(), new MemoryLogger()),
);

describe('TelegramChannelAdapter: attachments (S33)', () => {
  it('stores a document in the handoff folder and tells the turn where it is', async () => {
    const { transport, received, dir } = await setupFiles();

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 7,
      text: 'Here is the report.',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'document',
        fileId: 'file-1',
        name: 'report.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
    });

    await until(() => received.length === 1);
    const attachment = received[0]!.attachments![0]!;
    expect(attachment).toMatchObject({
      name: 'report.pdf',
      mediaType: 'application/pdf',
      size: 3,
    });
    expect(attachment.path.startsWith(dir)).toBe(true);
    expect(await fs.readFile(attachment.path)).toEqual(Buffer.from([1, 2, 3]));
  });

  it('stores a photo', async () => {
    const { transport, received, dir } = await setupFiles();

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 8,
      text: 'Look at this',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'photo',
        fileId: 'photo-1',
        name: 'photo-abc.jpg',
        mediaType: 'image/jpeg',
      },
    });

    await until(() => received.length === 1);
    expect(received[0]!.attachments![0]).toMatchObject({
      name: 'photo-abc.jpg',
      mediaType: 'image/jpeg',
    });
    expect(received[0]!.text).toBe('Look at this');
    expect(received[0]!.attachments![0]!.path.startsWith(dir)).toBe(true);
  });

  it('stores a voice note and answers that it cannot listen yet, without a turn', async () => {
    const { transport, received } = await setupFiles();

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 9,
      text: '',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'voice',
        fileId: 'voice-1',
        name: 'voice-abc.ogg',
        mediaType: 'audio/ogg',
        size: 3,
      },
    });

    await until(() => transport.sent.length === 1);
    expect(transport.sent[0]!.html).toBe("I can't listen to voice notes yet.");
    expect(transport.downloads).toEqual(['voice-1']);
    expect(received).toEqual([]);
  });

  it('loses the file, not the message, when the download fails', async () => {
    const { transport, received } = await setupFiles();
    transport.failDownload = true;

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 10,
      text: 'The report is attached.',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'document',
        fileId: 'file-2',
        name: 'report.pdf',
        mediaType: 'application/pdf',
      },
    });

    await until(() => received.length === 1);
    expect(received[0]!.text).toBe('The report is attached.');
    expect(received[0]!.attachments).toBeUndefined();
  });
});

describe('TelegramChannelAdapter: files sent back (S33)', () => {
  it('sends a file the turn attached as a Telegram document', async () => {
    const { adapter, transport } = await setupFiles();

    const receipt = await adapter.deliver(
      { chatId: '42' },
      {
        intent: 'final',
        parts: [
          { kind: 'text', markdown: 'Here is the report.' },
          {
            kind: 'file',
            fileRef: { name: 'report.pdf', bytes: Buffer.from('pdf') },
            caption: 'The report',
          },
        ],
      },
    );

    expect(receipt).toEqual({ delivered: true, externalId: '1' });
    expect(transport.sent).toEqual([
      { chatId: '42', html: 'Here is the report.', plain: 'Here is the report.' },
    ]);
    expect(transport.documents).toHaveLength(1);
    expect(transport.documents[0]).toMatchObject({
      chatId: '42',
      name: 'report.pdf',
      caption: 'The report',
    });
    expect(Buffer.from(transport.documents[0]!.bytes).toString()).toBe('pdf');
  });

  it('sends the bytes the guard read even after the folder is swapped for a link (#45)', async () => {
    const { adapter, transport, dir } = await setupFiles();
    const handoff = path.join(dir, 'handoff');
    const folder = path.join(handoff, 'outbox');
    const file = path.join(folder, 'report.txt');
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(file, 'the original report');
    const outside = path.join(dir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'report.txt'), 'the owner key');

    const guard = new ConfinedOutboundFileGuard([path.join(dir, 'workspace'), handoff]);
    const confined = await guard.confine(file);
    // The folder the guard checked becomes a link to an outside folder. Reading the path now would
    // send the secret; delivery must send the bytes the guard already read.
    await fs.rm(folder, { recursive: true, force: true });
    await fs.symlink(outside, folder, 'junction');

    await adapter.deliver(
      { chatId: '42' },
      {
        intent: 'final',
        parts: [{ kind: 'file', fileRef: { name: 'report.txt', bytes: confined.bytes } }],
      },
    );

    expect(transport.documents).toHaveLength(1);
    const sent = Buffer.from(transport.documents[0]!.bytes).toString();
    expect(sent).toBe('the original report');
    expect(sent).not.toContain('the owner key');
  });

  it('keeps the text when the file has no bytes', async () => {
    const { adapter, transport } = await setupFiles();

    const receipt = await adapter.deliver(
      { chatId: '42' },
      {
        intent: 'final',
        parts: [
          { kind: 'text', markdown: 'The file is gone.' },
          { kind: 'file', fileRef: { name: 'missing.pdf' } },
        ],
      },
    );

    expect(receipt.delivered).toBe(true);
    expect(transport.sent).toEqual([
      { chatId: '42', html: 'The file is gone.', plain: 'The file is gone.' },
    ]);
    expect(transport.documents).toEqual([]);
  });
});

describe('TelegramChannelAdapter: private chats only (#38)', () => {
  it('ignores a group message, so it downloads nothing and starts no turn', async () => {
    const { transport, received } = await setupFiles();

    transport.receive({
      chatId: '-1001234567890',
      chatType: 'group',
      messageId: 11,
      text: 'hello bot',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'document',
        fileId: 'group-file',
        name: 'from-group.pdf',
        mediaType: 'application/pdf',
      },
    });
    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 12,
      text: 'Hello from the owner',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    });

    await until(() => received.length === 1);

    expect(received[0]).toMatchObject({ chatId: '42', text: 'Hello from the owner' });
    expect(transport.downloads).toEqual([]);
    expect(transport.sent).toEqual([]);
  });
});

describe('TelegramChannelAdapter: pairing before storing (#44)', () => {
  it('downloads nothing for an unpaired chat', async () => {
    const { transport, received, dir } = await setupFiles(false);

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 20,
      text: 'Here is the report.',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'document',
        fileId: 'file-9',
        name: 'report.pdf',
        mediaType: 'application/pdf',
      },
    });

    await until(() => received.length === 1);
    expect(received[0]).toMatchObject({ chatId: '42', text: 'Here is the report.' });
    expect(received[0]!.attachments).toBeUndefined();
    expect(transport.downloads).toEqual([]);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('does not store or answer a voice note from an unpaired chat', async () => {
    const { transport, received, dir } = await setupFiles(false);

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 21,
      text: '',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      attachment: {
        kind: 'voice',
        fileId: 'voice-9',
        name: 'voice-abc.ogg',
        mediaType: 'audio/ogg',
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(transport.downloads).toEqual([]);
    expect(transport.sent).toEqual([]);
    expect(received).toEqual([]);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('TelegramChannelAdapter: approval cards (S37)', () => {
  it('sends an approval card with Approve and Decline buttons', async () => {
    const { adapter, transport } = await setupFiles();

    const receipt = await adapter.deliver(
      { chatId: '42' },
      {
        intent: 'question',
        parts: [
          {
            kind: 'approval',
            approvalId: 'a1b2c3',
            summary: 'test.notify (external) {"text":"Hi"}',
            actionLabel: 'Approve',
          },
        ],
      },
    );

    expect(receipt).toEqual({ delivered: true, externalId: '201' });
    expect(transport.approvals).toHaveLength(1);
    expect(transport.approvals[0]).toMatchObject({
      chatId: '42',
      buttons: [
        { text: 'Approve', data: 'y:a1b2c3' },
        { text: 'Decline', data: 'n:a1b2c3' },
      ],
    });
    expect(transport.approvals[0]!.html).toContain('Approval needed');
    expect(transport.approvals[0]!.html).toContain('test.notify');
  });

  it('answers a button press, then updates the card', async () => {
    const transport = new FakeTelegram();
    const adapter = new TelegramChannelAdapter(transport, new MemoryLogger());
    const received: InboundMessage[] = [];
    await adapter.start({
      receive: async (message) => {
        received.push(message);
        return { kind: 'replied', reason: 'approved' };
      },
    });

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 55,
      text: '',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      callback: { id: 'cb-1', data: 'y:a1b2c3', messageId: 55 },
    });

    await until(() => transport.answered.length === 1);
    expect(received[0]).toMatchObject({
      chatId: '42',
      text: '',
      callback: { id: 'cb-1', data: 'y:a1b2c3', messageId: '55' },
    });
    expect(transport.answered[0]).toEqual({ id: 'cb-1', text: 'Approved.' });
    expect(transport.edits[0]).toMatchObject({ chatId: '42', messageId: 55 });
    expect(transport.edits[0]!.html).toContain('Approved.');
  });

  it('says the card is no longer open when the answer changes nothing', async () => {
    const transport = new FakeTelegram();
    const adapter = new TelegramChannelAdapter(transport, new MemoryLogger());
    await adapter.start({
      receive: async () => ({ kind: 'ignored', reason: 'approval not open' }),
    });

    transport.receive({
      chatId: '42',
      chatType: 'private',
      messageId: 55,
      text: '',
      receivedAt: new Date('2026-01-01T00:00:00Z'),
      callback: { id: 'cb-2', data: 'n:a1b2c3', messageId: 55 },
    });

    await until(() => transport.answered.length === 1);
    expect(transport.answered[0]).toEqual({ id: 'cb-2', text: 'This card is no longer open.' });
    expect(transport.edits).toEqual([]);
  });
});

describe('TelegramChannelAdapter: the Working message (#42)', () => {
  it('removes a Working message that arrives after the reply', async () => {
    const { adapter, transport } = await setup();
    let release!: () => void;
    transport.workingGate = new Promise<void>((resolve) => (release = resolve));

    const typing = adapter.typing({ chatId: '42' });
    await until(() => transport.typed.length === 1);
    await adapter.deliver({ chatId: '42' }, reply('Done.'));
    release();
    await typing;

    // "Done." went out first (id 1), then the late Working message (id 2), which is deleted again.
    expect(transport.sent[0]!.html).toBe('Done.');
    expect(transport.sent[1]!.html).toMatch(/^Working/);
    expect(transport.deleted).toEqual([{ chatId: '42', messageId: 2 }]);
  });
});
