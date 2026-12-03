import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod/v4';
import type { UpgradeWebSocket } from 'hono/ws';
import type { Agent } from '../../application/Agent.js';
import type { SoulService } from '../../application/soul/SoulService.js';
import type { ApprovalService } from '../../application/trust/ApprovalService.js';
import type { PairingService } from '../../application/channels/PairingService.js';
import { NotFound } from '../../domain/errors.js';
import type { Approval } from '../../domain/model/Approval.js';
import { SoulEditChanged, SoulNoPendingEdit } from '../../domain/model/Soul.js';
import {
  asId,
  type ApprovalId,
  type MessageId,
  type OwnerId,
  type SessionId,
  type TurnId,
} from '../../domain/model/ids.js';
import { textOf, toolCallsOf, type Message } from '../../domain/model/Message.js';
import type { Clock } from '../../ports/Clock.js';
import type { InboundMessage, InboundResult } from '../../ports/ChannelAdapter.js';
import type { EventBus } from '../../ports/EventBus.js';
import type { Logger } from '../../ports/Logger.js';
import type { Repositories, TurnEvent } from '../../ports/Repositories.js';
import type { DesktopControlViewer } from '../../ports/DesktopControl.js';
import type { ViewerCredentials } from '../../ports/SandboxDriver.js';
import { registerViewer, type ViewerStreams } from './desktopViewer.js';
import { sameOrigin } from './ownerAuth.js';
import { createWebAuth, PUBLIC_API_PATHS, registerWebApp } from './webApp.js';
import {
  ATTACHMENT_LIMITS,
  LIVE_EVENT_TYPES,
  approvalDecisionBody,
  confirmSoulBody,
  postMessageBody,
  type ActivityReceiptDto,
  type ActivityResponse,
  type ApprovalDto,
  type ApprovalResponse,
  type ApprovalsResponse,
  type ConfirmSoulResponse,
  type LiveEvent,
  type MessageDto,
  type PairResponse,
  type PostMessageResponse,
  type SoulDto,
  type TurnDto,
  type UsageDto,
} from '@shitsuji/shared';
import { fileNameOf, presentationOf, safeFileName } from './fileTypes.js';

/** Everything the API routes may use; `createShitsuji` builds it once. */
export interface ApiDeps {
  /** The runtime: submitting messages, reading turns, starting sessions. */
  agent: Agent;
  /** Reads for history, usage, activity and approvals; the services own every write. */
  repos: Repositories;
  /** The bus the live-event WebSocket subscribes to. */
  events: EventBus;
  /** Injected clock, for message timestamps and ticket expiry. */
  clock: Clock;
  /** Structured logger; route errors and rejected sign-ins are reported here. */
  log: Logger;
  /** The owner the key check and the viewer cookie belong to. */
  ownerId: OwnerId;
  /** The assembled SOUL: reading it and confirming an edit of its export (S23). */
  soul: SoulService;
  /** Codes that pair a chat with the owner (S31). */
  pairing: PairingService;
  /** Cards waiting for the owner, and their answers (S36). */
  approvals: ApprovalService;
  /**
   * How an API message reaches the runtime. Defaults to agent.submit; the composition can pass the
   * same sink the channel adapters use (S30), so both entry points share the inbound model.
   */
  receive?: (message: InboundMessage) => Promise<InboundResult>;
  /** Checks the owner key (decision Q3). */
  verifyKey: (key: string | undefined) => boolean;
  /**
   * Where the built web app (S63) is served from; unset or missing files answer 404, so a source
   * run without `packages/web/dist` still starts. The composition resolves the default.
   */
  webRoot?: string;
  /** True when the API is served over TLS, so the session cookie carries Secure. */
  cookieSecure?: boolean;
  /** Tests shorten the web session lifetime; production keeps one hour. */
  sessionCookieTtlMs?: number;
  /** Tests skip the refused-key delay; production keeps the short bound. */
  signInDelayMs?: number;
  /** The desktop viewer (S51); absent when the active driver has no desktop. */
  viewer?: {
    /** Reads the view-only password from sandboxd, behind its token. */
    credentials(): Promise<ViewerCredentials>;
    /** The gateway's view-only and full-control streams (S55). */
    stream: ViewerStreams;
    /** Mode, take/give back and the gated full credential (S55). */
    control: DesktopControlViewer;
    /** True when the API is served over TLS, so the cookie carries Secure. */
    cookieSecure: boolean;
    /** Tests shorten the sign-in lifetime; production keeps one hour. */
    cookieTtlMs?: number;
  };
  /** Builds the WebSocket upgrade for this app (@hono/node-ws); omitted in tests that only use REST. */
  webSocket?: (app: Hono) => UpgradeWebSocket;
  /**
   * The active sandbox's files (S66): uploaded images are written under the session's images folder
   * and previews/downloads read through the same confined port as every other file operation.
   */
  files?: {
    /** Size and kind of a workspace- or handoff-relative path; undefined when absent. */
    stat(path: string): Promise<{ size: number; isFile: boolean } | undefined>;
    readBytes(path: string): Promise<Uint8Array>;
    /** Writes a workspace-relative path, creating its folders. */
    writeBytes(path: string, content: Uint8Array): Promise<void>;
  };
  /** The handoff folder for non-image attachments; its files are read-only to the sandbox (T2). */
  handoff?: {
    save(name: string, data: Uint8Array): Promise<{ name: string; path: string; size: number }>;
  };
  /** The active driver's name for a handoff file, e.g. `/handoff/notes.txt` (S33, #100). */
  attachmentPath?: (hostPath: string) => Promise<string>;
}

const TICKET_TTL_MS = 30_000;

/** GET /api/activity's query: how many receipts at most, 1 to 500, 100 when omitted (F22). */
const activityQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/**
 * The HTTP API (Hono): REST for reads and commands, one WebSocket for live events, and the built
 * web app at `/` (S63). Every route except `/api/health`, sign-in, sign-out and session needs the
 * owner key: either `Authorization: Bearer <key>` or the session cookie the browser got from
 * `/api/sign-in`. Requests that change state also need a matching `Origin` when they carry one.
 */
export function createApi(deps: ApiDeps): Hono {
  const app = new Hono();
  const tickets = new Map<string, number>(); // ticket -> expiry
  const upgradeWebSocket = deps.webSocket?.(app);
  const auth = createWebAuth({
    verifyKey: deps.verifyKey,
    ownerId: deps.ownerId,
    clock: deps.clock,
    log: deps.log,
    cookieSecure: deps.cookieSecure ?? false,
    ...(deps.sessionCookieTtlMs !== undefined && { cookieTtlMs: deps.sessionCookieTtlMs }),
    ...(deps.signInDelayMs !== undefined && { signInDelayMs: deps.signInDelayMs }),
  });

  // A browser sends Origin on every state-changing request. A foreign one never reaches a route,
  // whatever the credential: the cookie is not a licence to change state from another site (U3).
  app.use('*', async (c, next) => {
    const method = c.req.method;
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') &&
      !sameOrigin(c)
    ) {
      return c.json({ error: 'Cross-origin request refused.' }, 403);
    }
    return next();
  });

  if (deps.viewer) {
    registerViewer(app, {
      ...deps.viewer,
      verifyKey: deps.verifyKey,
      ownerId: deps.ownerId,
      clock: deps.clock,
      log: deps.log,
      webSessionOf: auth.sessionOf,
      ...(upgradeWebSocket && { upgradeWebSocket }),
    });
  }

  app.onError((error, c) => {
    deps.log.error('API error', { path: c.req.path, error: { message: error.message } });
    return c.json({ error: error.message }, 500);
  });

  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  // Public: the SPA needs these before it holds any credential (U3, S63).
  app.post('/api/sign-in', (c) => auth.signIn(c));
  app.post('/api/sign-out', (c) => auth.signOut(c));
  app.get('/api/session', (c) => auth.session(c));

  app.use('/api/*', async (c, next) => {
    if (PUBLIC_API_PATHS.has(c.req.path) || c.req.path === '/api/events') return next();
    if (!auth.authorized(c)) return c.json({ error: 'Missing or wrong owner key' }, 401);
    return next();
  });

  app.post('/api/messages', async (c) => {
    const parsed = await parseMessageBody(c);
    if ('error' in parsed) return c.json({ error: parsed.error }, parsed.status);

    let sessionId = await resolveSession(parsed.sessionId);
    // A body session id is an id, not a path fragment: it must name a session before a file can be
    // written under it (S66). 'main' resolves to the existing main chat.
    if (parsed.sessionId && parsed.sessionId !== 'main' && sessionId) {
      if (!(await deps.repos.sessions.get(sessionId))) {
        return c.json({ error: 'No such session' }, 404);
      }
    }
    // Images need the session's images folder before the message starts it. A fresh install has no
    // main chat yet, so create it here rather than losing the files when the intake creates it later.
    if (parsed.files.length > 0 && !sessionId) sessionId = await deps.agent.startSession();

    let text = parsed.content.trim();
    const images: { mediaType: string; ref: string; name: string }[] = [];
    const attachments: { path: string; mediaType?: string }[] = [];
    if (parsed.files.length > 0) {
      if (!deps.files || !deps.handoff || !sessionId) {
        return c.json({ error: 'Attachments are not available in this process.' }, 503);
      }
      try {
        for (const file of parsed.files) {
          const stored = await storeAttachment(file, sessionId, deps);
          if ('image' in stored) images.push(stored.image);
          else attachments.push(stored.attachment);
        }
      } catch (error) {
        if (error instanceof AttachmentRefused) {
          return c.json({ error: error.message }, error.status);
        }
        deps.log.warn('Could not store an attachment', {
          error: { message: error instanceof Error ? error.message : 'unknown' },
        });
        return c.json({ error: 'Shitsuji could not store that file. Try again.' }, 503);
      }
      // The model must be told where non-image files are; the driver's display path is what the
      // workspace tools understand (`/handoff/name` in the sandbox, a host path from source).
      if (attachments.length > 0) {
        const lines = attachments.map(
          (file) => `- ${file.path}${file.mediaType ? ` (${file.mediaType})` : ''}`,
        );
        text = [text, 'The owner sent these files; they are saved for you:', ...lines]
          .filter(Boolean)
          .join('\n');
      }
    }

    const message: InboundMessage = {
      channel: 'api',
      chatId: sessionId ?? 'main',
      text,
      receivedAt: deps.clock.now(),
      ...(sessionId && { sessionId }),
      ...(images.length > 0 && { images }),
    };
    const submitted = await receive(message);
    if (submitted.kind !== 'turn') {
      return c.json(
        {
          error: 'The message was not run',
          reason: submitted.kind,
          ignored: submitted.kind === 'ignored',
        },
        409,
      );
    }
    return c.json(
      {
        sessionId: submitted.sessionId,
        turnId: submitted.turnId,
        steered: submitted.steered,
      } satisfies PostMessageResponse,
      202,
    );
  });

  /**
   * One file from the workspace or the handoff folder, for the web UI's previews and downloads
   * (S66). The path is confined by the sandbox's files port; generated HTML is served as plain
   * text because F07 only allows it inside a sandboxed `srcdoc` iframe.
   */
  app.get('/api/files', async (c) => {
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path is required' }, 400);
    if (!deps.files) return c.json({ error: 'Files are not available in this process.' }, 503);
    let stat;
    try {
      stat = await deps.files.stat(path);
    } catch {
      return c.json({ error: 'That file is not in the workspace or the handoff folder.' }, 400);
    }
    if (!stat) return c.json({ error: 'No such file' }, 404);
    if (!stat.isFile) return c.json({ error: 'That path is a folder' }, 400);

    let bytes: Uint8Array;
    try {
      bytes = await deps.files.readBytes(path);
    } catch {
      return c.json({ error: 'That file could not be read.' }, 404);
    }
    const name = fileNameOf(path);
    const presentation = presentationOf(name);
    const download = c.req.query('download') === '1' || presentation.kind === 'other';
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': presentation.mediaType,
        'Content-Disposition': contentDisposition(name, download),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        // Defence in depth if a type is ever served inline by mistake. PDF is the exception:
        // Chrome's built-in viewer needs its own document and does not render under `sandbox`.
        ...(presentation.mediaType !== 'application/pdf' && {
          'Content-Security-Policy':
            "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        }),
      },
    });
  });

  app.post('/api/sessions', async (c) =>
    c.json({ sessionId: await deps.agent.startSession() }, 201),
  );

  /** The cards waiting for the owner (S36). */
  app.get('/api/approvals', async (c) => {
    const open = await deps.repos.approvals.list({ status: ['pending', 'approved'], limit: 100 });
    return c.json({ approvals: open.map(toApprovalDto) } satisfies ApprovalsResponse);
  });

  /** approve or decline; answering twice changes nothing the second time (S36). */
  app.post('/api/approvals/:id', async (c) => {
    const parsed = approvalDecisionBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid body', issues: parsed.error.issues.map((i) => i.message) },
        400,
      );
    }
    try {
      const approval = await deps.approvals.resolve(
        asId<ApprovalId>(c.req.param('id')),
        parsed.data.decision,
      );
      return c.json({ approval: toApprovalDto(approval) } satisfies ApprovalResponse);
    } catch (error) {
      if (error instanceof NotFound) return c.json({ error: error.message }, 404);
      throw error;
    }
  });

  app.get('/api/sessions/:id/messages', async (c) => {
    const sessionId = await resolveSession(c.req.param('id'));
    if (!sessionId) return c.json({ sessionId: null, messages: [] });
    const session = await deps.repos.sessions.get(sessionId);
    if (!session) return c.json({ error: 'Session not found' }, 404);
    const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500);
    const before = c.req.query('before');
    const messages = await deps.repos.messages.listBySession(sessionId, {
      limit,
      ...(before ? { before: asId<MessageId>(before) } : {}),
    });
    return c.json({ sessionId, messages: messages.map(toMessageDto) });
  });

  app.get('/api/turns/:id', async (c) => {
    const turn = await deps.repos.turns.get(asId<TurnId>(c.req.param('id')));
    if (!turn) return c.json({ error: 'Turn not found' }, 404);
    const p = turn.toProps();
    const dto: TurnDto = {
      id: p.id,
      sessionId: p.sessionId,
      status: p.status,
      error: p.error,
      createdAt: p.createdAt.toISOString(),
      startedAt: p.startedAt?.toISOString(),
      endedAt: p.endedAt?.toISOString(),
    };
    return c.json(dto);
  });

  app.post('/api/turns/:id/stop', async (c) =>
    c.json({ stopped: await deps.agent.stop(asId<TurnId>(c.req.param('id'))) }),
  );

  app.post('/api/pair', (c) => {
    const { code, expiresAt } = deps.pairing.issue(deps.ownerId);
    return c.json({ code, expiresAt: expiresAt.toISOString() } satisfies PairResponse);
  });

  app.get('/api/soul', async (c) => {
    const view = await deps.soul.view();
    const dto: SoulDto = {
      revision: view.revision.revision,
      body: view.revision.body,
      updatedAt: view.revision.createdAt.toISOString(),
      ...(view.pending && { pending: view.pending }),
    };
    return c.json(dto);
  });

  app.post('/api/soul/confirm', async (c) => {
    const parsed = confirmSoulBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Send the hash of the reviewed edit, from GET /api/soul' }, 400);
    }
    try {
      const revision = await deps.soul.confirmEdit(parsed.data.hash);
      return c.json({ revision: revision.revision } satisfies ConfirmSoulResponse);
    } catch (error) {
      // Nothing to apply is a conflict with the current state, not a server fault.
      if (error instanceof SoulNoPendingEdit || error instanceof SoulEditChanged) {
        return c.json({ error: error.message }, 409);
      }
      throw error;
    }
  });

  app.get('/api/activity', async (c) => {
    const parsed = activityQuery.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid query', issues: parsed.error.issues.map((i) => i.message) },
        400,
      );
    }
    const since = new Date(c.req.query('since') ?? deps.clock.now().getTime() - 7 * 24 * 3600_000);
    if (Number.isNaN(since.getTime())) return c.json({ error: 'since must be an ISO date' }, 400);
    const events = await deps.repos.turnEvents.listRecent(deps.ownerId, {
      kinds: ['tool_end'],
      since,
      limit: parsed.data.limit,
    });
    return c.json({
      since: since.toISOString(),
      receipts: events.map(toActivityReceipt),
    } satisfies ActivityResponse);
  });

  app.get('/api/usage', async (c) => {
    const since = new Date(c.req.query('since') ?? deps.clock.now().getTime() - 30 * 24 * 3600_000);
    if (Number.isNaN(since.getTime())) return c.json({ error: 'since must be an ISO date' }, 400);
    const rows = await deps.repos.usage.listSince(deps.ownerId, since);
    const priced = rows.filter((r) => r.cost);
    const currency = priced[0]?.cost!.currency ?? 'USD';
    const costMicros = priced
      .filter((r) => r.cost!.currency === currency)
      .reduce((n, r) => n + r.cost!.micros, 0);
    return c.json({
      since: since.toISOString(),
      calls: rows.length,
      inputTokens: rows.reduce((n, r) => n + r.inputTokens, 0),
      outputTokens: rows.reduce((n, r) => n + r.outputTokens, 0),
      cost: priced.length ? { micros: costMicros, currency } : null,
      rows: rows.map((r) => ({ ...r, cost: r.cost?.toJSON(), at: r.at.toISOString() })),
    } satisfies UsageDto);
  });

  app.post('/api/events/ticket', (c) => {
    const now = deps.clock.now().getTime();
    for (const [t, exp] of tickets) if (exp < now) tickets.delete(t);
    const ticket = randomBytes(24).toString('base64url');
    tickets.set(ticket, now + TICKET_TTL_MS);
    return c.json({ ticket, expiresInSeconds: TICKET_TTL_MS / 1000 });
  });

  if (upgradeWebSocket) {
    app.get(
      '/api/events',
      async (c, next) => {
        // A signed-in browser opens the socket with its session cookie; a client that keeps no
        // cookies still gets a single-use ticket over REST. Either credential is enough (S63).
        const ticket = c.req.query('ticket');
        const now = deps.clock.now().getTime();
        if (ticket) {
          const expiry = tickets.get(ticket);
          if (expiry && expiry >= now) {
            tickets.delete(ticket); // single use
            return next();
          }
        }
        if (!auth.sessionOf(c)) {
          return c.json({ error: 'Missing, used or expired ticket or session' }, 401);
        }
        // The cookie is ambient, unlike the single-use ticket: SameSite=Strict still lets a page on
        // another port of the same host open this socket, so the Origin must match like
        // /desktop/stream (S63).
        if (!sameOrigin(c)) {
          return c.json({ error: 'Cross-origin request refused' }, 403);
        }
        return next();
      },
      upgradeWebSocket(() => {
        const offs: (() => void)[] = [];
        return {
          onOpen(_event, ws) {
            for (const type of LIVE_EVENT_TYPES) {
              offs.push(
                deps.events.subscribe(type, (payload) => {
                  const { replyChannel: _r, ...visible } = payload as Record<string, unknown>;
                  ws.send(JSON.stringify({ type, ...visible } as LiveEvent));
                }),
              );
            }
          },
          onClose() {
            offs.forEach((off) => off());
          },
        };
      }),
    );
  }

  // Last, so it only sees what no API or viewer route matched (S63). Without a root nothing is
  // served and `/` answers 404, which keeps a source run without a built web app working.
  if (deps.webRoot) registerWebApp(app, deps.webRoot);

  async function resolveSession(id: string | undefined): Promise<SessionId | undefined> {
    if (id && id !== 'main') return asId<SessionId>(id);
    const thread = await deps.repos.threads.getOrCreateForOwner(deps.ownerId, deps.clock.now());
    return (await deps.repos.sessions.findMainChat(thread.id))?.id;
  }

  // The API is a transport, not a chat channel: its replies travel on /api/events. It still hands
  // messages over as InboundMessages, so every entry point speaks the same model (S30).
  const receive =
    deps.receive ??
    (async (message: InboundMessage): Promise<InboundResult> => {
      const submitted = await deps.agent.submit(message.text, {
        ...(message.sessionId && { sessionId: message.sessionId }),
        channel: message.channel,
        ...(message.images?.length && { images: message.images }),
      });
      return { kind: 'turn', ...submitted };
    });

  return app;
}

/** The Hono context a route receives, exported so route helpers can name it. */
export type ApiContext = Context;

/** The body of POST /api/messages, either JSON (no files) or multipart with `content` and `files`. */
interface ParsedMessageBody {
  content: string;
  sessionId?: string;
  files: File[];
}

/** A user-correctable attachment problem, with the status the route should answer. */
class AttachmentRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413,
  ) {
    super(message);
    this.name = 'AttachmentRefused';
  }
}

/**
 * Reads either the JSON body the API always accepted or the multipart body the web composer sends
 * when files ride along (S66). Limits are checked here, before anything is written, so a rejected
 * message leaves no file behind.
 */
async function parseMessageBody(
  c: Context,
): Promise<ParsedMessageBody | { error: string; status: 400 | 413 }> {
  const contentType = c.req.header('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    const parsed = postMessageBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return {
        error: `Invalid body: ${parsed.error.issues.map((issue) => issue.message).join(', ')}`,
        status: 400,
      };
    }
    return {
      content: parsed.data.content,
      files: [],
      ...(parsed.data.sessionId && { sessionId: parsed.data.sessionId }),
    };
  }

  const body = await c.req.parseBody().catch(() => undefined);
  if (!body) return { error: 'Could not read the form body.', status: 400 };
  const content = typeof body.content === 'string' ? body.content : '';
  if (content.length > 100_000) {
    return { error: 'That message is too long (the limit is 100,000 characters).', status: 400 };
  }
  const raw = body.files;
  const files = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(
    (value): value is File =>
      typeof value === 'object' && typeof (value as File).arrayBuffer === 'function',
  );
  if (files.length > ATTACHMENT_LIMITS.maxFiles) {
    return {
      error: `Attach at most ${ATTACHMENT_LIMITS.maxFiles} files to one message.`,
      status: 400,
    };
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > ATTACHMENT_LIMITS.maxTotalBytes) {
    return { error: 'Those files are too large together (the limit is 50 MB).', status: 413 };
  }
  if (!content.trim() && files.length === 0) {
    return { error: 'Send a message or attach a file.', status: 400 };
  }
  const sessionId =
    typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined;
  return { content, files, ...(sessionId && { sessionId }) };
}

/**
 * Stores one uploaded file: an image under the session's images folder as an image part reference,
 * anything else in the handoff folder with a note the model can read (S66).
 */
async function storeAttachment(
  file: File,
  sessionId: string,
  deps: Pick<ApiDeps, 'files' | 'handoff' | 'attachmentPath'>,
): Promise<
  | { image: { mediaType: string; ref: string; name: string } }
  | { attachment: { path: string; mediaType?: string } }
> {
  if (file.size > ATTACHMENT_LIMITS.maxFileBytes) {
    throw new AttachmentRefused('That file is larger than 25 MB.', 413);
  }
  const name = safeFileName(file.name || 'file');
  const guessed = presentationOf(name);
  const mediaType = file.type || guessed.mediaType.split(';')[0]!;
  const image = ATTACHMENT_LIMITS.imageTypes.includes(
    mediaType as (typeof ATTACHMENT_LIMITS.imageTypes)[number],
  );
  if (!image && (file.type.startsWith('image/') || guessed.kind === 'image')) {
    throw new AttachmentRefused('Images must be PNG, JPEG, WebP or GIF.', 400);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (image) {
    if (file.size > ATTACHMENT_LIMITS.maxImageBytes) {
      throw new AttachmentRefused('Images can be at most 5 MB.', 413);
    }
    const ref = `sessions/${sessionId}/images/${randomBytes(6).toString('hex')}-${name}`;
    await deps.files!.writeBytes(ref, bytes);
    return { image: { mediaType, ref, name } };
  }
  const saved = await deps.handoff!.save(name, bytes);
  const shown = deps.attachmentPath ? await deps.attachmentPath(saved.path) : saved.path;
  return { attachment: { path: shown, mediaType } };
}

/** A Content-Disposition that keeps the owner's file name, safely, for both inline and download. */
function contentDisposition(name: string, download: boolean): string {
  const kind = download ? 'attachment' : 'inline';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** A stored message as the API sends it: text and tool calls, never reasoning. */
export function toMessageDto(m: Message): MessageDto {
  return {
    id: m.id,
    role: m.role,
    author: m.author,
    text: textOf(m),
    ...(m.parts.some((part) => part.type === 'image') && {
      images: m.parts.flatMap((part) =>
        part.type === 'image' && part.ref
          ? [
              {
                mediaType: part.mediaType,
                ref: part.ref,
                ...(part.name && { name: part.name }),
              },
            ]
          : [],
      ),
    }),
    toolCalls: toolCallsOf(m).map((c) => ({ id: c.id, name: c.name })),
    toolResults: m.parts.flatMap((p) =>
      p.type === 'tool_result'
        ? [{ toolCallId: p.toolCallId, isError: p.isError, preview: p.content.slice(0, 200) }]
        : [],
    ),
    withdrawn: m.withdrawn,
    turnId: m.turnId,
    createdAt: m.createdAt.toISOString(),
  };
}

/** One stored tool_end event as the activity log shows it; missing fields stay missing. */
export function toActivityReceipt(event: TurnEvent): ActivityReceiptDto {
  const data = event.data;
  const text = (key: string): string | undefined =>
    typeof data[key] === 'string' ? (data[key] as string) : undefined;
  const rawBasis = data.allowedBy as
    { kind?: unknown; detail?: unknown; source?: unknown } | undefined;
  const allowedBy =
    rawBasis && typeof rawBasis.kind === 'string'
      ? {
          kind: rawBasis.kind,
          ...(typeof rawBasis.detail === 'string' && { detail: rawBasis.detail }),
          // The owner sentence behind a quote (#48); additive until @shitsuji/shared declares it.
          ...(typeof rawBasis.source === 'string' && { source: rawBasis.source }),
        }
      : undefined;
  const sessionId = text('sessionId');
  const effect = text('effect');
  const target = text('target');
  const args = text('args');
  const deniedBecause = text('deniedBecause');
  return {
    turnId: event.turnId,
    ...(sessionId ? { sessionId } : {}),
    tool: text('tool') ?? 'unknown',
    toolCallId: text('toolCallId') ?? '',
    ...(effect ? { effect } : {}),
    ...(target ? { target } : {}),
    outcome: text('outcome') ?? event.kind,
    ...(typeof data.ms === 'number' && { durationMs: data.ms }),
    ...(args ? { args } : {}),
    ...(allowedBy ? { allowedBy } : {}),
    ...(deniedBecause ? { deniedBecause } : {}),
    at: event.at.toISOString(),
  };
}

const toApprovalDto = (approval: Approval): ApprovalDto => {
  const p = approval.toProps();
  return {
    id: p.id,
    turnId: p.turnId,
    sessionId: p.sessionId,
    tool: p.tool,
    effect: p.effect,
    target: p.target,
    summary: p.summary,
    ...(p.reason && { reason: p.reason }),
    arguments: p.arguments,
    actionHash: p.actionHash,
    status: p.status,
    createdAt: p.createdAt.toISOString(),
    ...(p.decidedAt && { decidedAt: p.decidedAt.toISOString() }),
    ...(p.endedAt && { endedAt: p.endedAt.toISOString() }),
  };
};
