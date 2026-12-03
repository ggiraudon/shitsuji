import { useEffect, useRef, useState } from 'react';
import type { ApprovalDto, LiveEvent, MessageDto } from '@shitsuji/shared';
import { decideApproval, loadApprovals } from '../api/approvals';
import { loadMessages, loadTurn, sendMessage, stopTurn } from '../api/chat';
import { fetchActivity } from '../api/usage';
import { takeoverSubjectOf, type TakeoverRequest } from '../computer/TakeoverContext';
import type { ToolStep } from './ToolSteps';

/** How many messages one page holds, and the API's cap for a single read. */
const PAGE_SIZE = 50;
const MAX_PAGE = 500;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 10_000;
/** The default activity window, matching the API's own when no since is given. */
const ACTIVITY_WINDOW_MS = 7 * 24 * 3600 * 1000;

/** The reply being streamed, before the stored message replaces it. */
export interface LiveReply {
  turnId: string;
  text: string;
}

export type ConnectionState = 'connecting' | 'open' | 'closed';

/** Everything the chat screen needs, from history to the live socket. */
export interface ChatController {
  messages: MessageDto[];
  live: LiveReply | null;
  running: boolean;
  /** The live status line, e.g. "Reading the page…". */
  status: string | null;
  connection: ConnectionState;
  loading: boolean;
  loadingOlder: boolean;
  hasOlder: boolean;
  error: string | null;
  stopping: boolean;
  /** Pending approvals for the main session, oldest first (S65). */
  approvals: ApprovalDto[];
  /** The approval whose answer is in flight. */
  decidingId: string | null;
  /** A failed answer, tied to its card so the card can say so. */
  approvalError: { id: string; message: string } | null;
  /** A turn's tool steps, from the activity receipts (S65). */
  steps: Record<string, ToolStep[]>;
  /** The running turn's tool steps as the events arrive. */
  liveSteps: ToolStep[];
  /** The latest takeover request the agent made in this chat (S65). */
  takeover: TakeoverRequest | null;
  /** Sends a message and its files, steering a running turn; false when not accepted. */
  send(text: string, files?: readonly File[]): Promise<boolean>;
  stop(): Promise<void>;
  loadOlder(): Promise<void>;
  /** Reloads the history after a failed first load. */
  retry(): Promise<void>;
  decide(id: string, decision: 'approve' | 'decline'): Promise<void>;
}

function isActive(status: string): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting';
}

/** A short sentence for the tool the agent is running, so the status line reads naturally. */
export function toolStatus(toolName: string): string {
  if (toolName.startsWith('browser.')) return 'Reading the page…';
  if (toolName.startsWith('shell.')) return 'Running a command…';
  if (toolName.startsWith('files.') || toolName.startsWith('workspace.')) {
    return 'Working with files…';
  }
  return `Using ${toolName}…`;
}

function socketUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/api/events`;
}

/**
 * The main chat (U4): history paged from the API, the live events socket, streaming replies, steering,
 * Stop, a reconnect that resyncs the open turn (S64), and the approval cards, tool steps and takeover
 * request (S65).
 */
export function useChat(): ChatController {
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [live, setLive] = useState<LiveReply | null>(null);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalDto[]>([]);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<{ id: string; message: string } | null>(null);
  const [steps, setSteps] = useState<Record<string, ToolStep[]>>({});
  const [liveSteps, setLiveSteps] = useState<ToolStep[]>([]);
  const [takeover, setTakeover] = useState<TakeoverRequest | null>(null);

  const messagesRef = useRef<MessageDto[]>([]);
  const sessionRef = useRef<string | null>(null);
  const runningRef = useRef<string | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number | null>(null);
  const attemptRef = useRef(0);
  const mountedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const decidingRef = useRef<string | null>(null);

  function replaceMessages(next: MessageDto[]): void {
    messagesRef.current = next;
    setMessages(next);
  }

  function clearRetry(): void {
    if (retryRef.current !== null) {
      window.clearTimeout(retryRef.current);
      retryRef.current = null;
    }
  }

  async function refresh(depth = messagesRef.current.length): Promise<void> {
    const limit = Math.min(Math.max(depth, PAGE_SIZE), MAX_PAGE);
    const page = await loadMessages({ limit });
    if (!mountedRef.current) return;
    if (page.sessionId) sessionRef.current = page.sessionId;
    replaceMessages(page.messages);
    setHasOlder(page.messages.length >= limit && limit < MAX_PAGE);
  }

  async function refreshApprovals(): Promise<void> {
    const session = sessionRef.current;
    if (!session) {
      setApprovals([]);
      return;
    }
    const list = await loadApprovals();
    if (!mountedRef.current) return;
    setApprovals(
      list
        .filter((approval) => approval.sessionId === session && approval.status === 'pending')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    );
  }

  async function refreshSteps(): Promise<void> {
    const session = sessionRef.current;
    if (!session) return;
    const oldest = messagesRef.current[0]?.createdAt;
    const since = oldest ? new Date(oldest) : new Date(Date.now() - ACTIVITY_WINDOW_MS);
    const response = await fetchActivity(since, 500);
    if (!mountedRef.current) return;

    const byTurn: Record<string, ToolStep[]> = {};
    for (const receipt of response.receipts) {
      if (receipt.sessionId && receipt.sessionId !== session) continue;
      const list = (byTurn[receipt.turnId] ??= []);
      list.push({
        key: receipt.toolCallId || `${receipt.turnId}-${receipt.at}-${receipt.tool}`,
        tool: receipt.tool,
        ...(receipt.target ? { target: receipt.target } : {}),
        outcome: receipt.outcome,
        at: receipt.at,
        ...(receipt.durationMs !== undefined && { durationMs: receipt.durationMs }),
      });
    }
    // The receipts arrive newest first; a turn's steps read best in the order they ran.
    for (const list of Object.values(byTurn)) list.reverse();
    setSteps(byTurn);
  }

  function startLiveStep(turnId: string, tool: string, toolCallId: string): void {
    setLiveSteps((current) => {
      if (current.some((step) => step.key === toolCallId)) return current;
      return [
        ...current,
        {
          key: toolCallId || `${turnId}-${tool}-${Date.now()}`,
          tool,
          outcome: 'running',
          at: new Date().toISOString(),
        },
      ];
    });
  }

  function finishLiveStep(toolCallId: string, ok: boolean, errorText?: string): void {
    setLiveSteps((current) =>
      current.map((step) =>
        step.key === toolCallId
          ? {
              ...step,
              outcome: ok ? 'ok' : (errorText ?? 'failed'),
              durationMs: Date.now() - new Date(step.at).getTime(),
            }
          : step,
      ),
    );
  }

  function handleEvent(event: LiveEvent): void {
    if (!mountedRef.current) return;
    const session = sessionRef.current;
    // Another session (a task or a routine) shares the socket; the chat only shows the main one.
    // Without a main chat yet, a turn starting elsewhere can be the one that creates it.
    if (!session) {
      if (event.type === 'turn.status') {
        void refresh().catch(() => {
          // The next event or a manual retry will try again.
        });
      }
      return;
    }
    if (event.sessionId !== session) return;

    switch (event.type) {
      case 'turn.status': {
        if (isActive(event.status)) {
          if (runningRef.current !== event.turnId) setLiveSteps([]);
          runningRef.current = event.turnId;
          setRunning(true);
          setStatus(event.status === 'waiting' ? (event.question ?? 'Waiting for you') : null);
          setLive((current) =>
            current?.turnId === event.turnId ? current : { turnId: event.turnId, text: '' },
          );
          return;
        }
        if (runningRef.current === event.turnId) runningRef.current = null;
        setRunning(false);
        setStatus(null);
        if (event.status === 'failed') {
          setError(
            event.error ? `That turn failed: ${event.error}` : 'That turn failed. Try again.',
          );
        }
        // Keep the final text on screen while the stored messages are fetched.
        setLive(
          event.status === 'succeeded' && event.reply
            ? { turnId: event.turnId, text: event.reply }
            : null,
        );
        void refresh()
          .then(() => {
            if (!mountedRef.current) return;
            setLive(null);
            setLiveSteps([]);
            void refreshApprovals().catch(() => undefined);
            void refreshSteps().catch(() => undefined);
          })
          .catch(() => {
            // The reply stays visible even when the refresh fails.
          });
        return;
      }
      case 'turn.text_delta': {
        if (runningRef.current !== event.turnId) setLiveSteps([]);
        runningRef.current = event.turnId;
        setRunning(true);
        setStatus((current) => (current === 'Steering the running turn…' ? null : current));
        setLive((current) =>
          current?.turnId === event.turnId
            ? { turnId: event.turnId, text: current.text + event.text }
            : { turnId: event.turnId, text: event.text },
        );
        return;
      }
      case 'turn.steered': {
        setStatus('Steering the running turn…');
        return;
      }
      case 'tool.started': {
        setStatus(toolStatus(event.toolName));
        startLiveStep(event.turnId, event.toolName, event.toolCallId);
        const subject = takeoverSubjectOf(event.toolName);
        if (subject) setTakeover({ subject, at: new Date().toISOString() });
        return;
      }
      case 'tool.finished': {
        const finished = toolStatus(event.toolName);
        setStatus((current) => (current === finished ? null : current));
        finishLiveStep(event.toolCallId, event.ok, event.error);
        return;
      }
      case 'approval.requested': {
        // The event carries only a summary; the list has the target and the reason.
        void refreshApprovals().catch(() => undefined);
        return;
      }
      case 'approval.resolved': {
        setApprovals((current) => current.filter((approval) => approval.id !== event.approvalId));
        setApprovalError((current) => (current?.id === event.approvalId ? null : current));
        return;
      }
      default:
        return;
    }
  }

  function scheduleRetry(): void {
    clearRetry();
    const delay = Math.min(RETRY_BASE_MS * 2 ** attemptRef.current, RETRY_MAX_MS);
    attemptRef.current += 1;
    retryRef.current = window.setTimeout(() => {
      retryRef.current = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (!mountedRef.current) return;

    const previous = socketRef.current;
    socketRef.current = null;
    if (previous) {
      previous.onopen = null;
      previous.onmessage = null;
      previous.onclose = null;
      previous.onerror = null;
      try {
        previous.close();
      } catch {
        // Already closed; the new socket below is what matters.
      }
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(socketUrl());
    } catch {
      setConnection('closed');
      scheduleRetry();
      return;
    }

    socketRef.current = socket;
    setConnection('connecting');

    socket.onopen = () => {
      if (!mountedRef.current || socketRef.current !== socket) return;
      attemptRef.current = 0;
      setConnection('open');
      void resync();
    };
    socket.onmessage = (message) => {
      if (socketRef.current !== socket) return;
      try {
        handleEvent(JSON.parse(String(message.data)) as LiveEvent);
      } catch {
        // A malformed frame is not a reason to drop the live stream.
      }
    };
    socket.onclose = () => {
      if (socketRef.current === socket) socketRef.current = null;
      if (!mountedRef.current) return;
      setConnection('closed');
      scheduleRetry();
    };
    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // onclose reports the failure and schedules the retry.
      }
    };
  }

  async function resync(): Promise<void> {
    try {
      await refresh();
      if (mountedRef.current) {
        void refreshApprovals().catch(() => undefined);
        void refreshSteps().catch(() => undefined);
      }
    } catch {
      if (mountedRef.current) setError('Shitsuji could not refresh the chat after reconnecting.');
    }
    const turnId = runningRef.current;
    if (!turnId) return;

    try {
      const turn = await loadTurn(turnId);
      if (!mountedRef.current) return;
      if (isActive(turn.status)) {
        setRunning(true);
        return;
      }
    } catch {
      // The turn is gone (the server restarted, for example): clear it below.
    }
    if (!mountedRef.current) return;
    runningRef.current = null;
    setRunning(false);
    setStatus(null);
    setLive(null);
    setLiveSteps([]);
    try {
      // The turn may have finished during the drop; fetch the reply it stored.
      await refresh();
      void refreshApprovals().catch(() => undefined);
      void refreshSteps().catch(() => undefined);
    } catch {
      // The first refresh above is enough when this one fails.
    }
  }

  async function send(text: string, files: readonly File[] = []): Promise<boolean> {
    const content = text.trim();
    if (!content && files.length === 0) return false;

    setError(null);
    setStatus('Sending…');
    const optimistic: MessageDto = {
      id: `pending-${Date.now()}`,
      role: 'user',
      author: 'owner',
      text: content,
      toolCalls: [],
      toolResults: [],
      withdrawn: false,
      createdAt: new Date().toISOString(),
    };
    replaceMessages([...messagesRef.current, optimistic]);

    try {
      const result = await sendMessage(content, files);
      if (!mountedRef.current) return true;
      sessionRef.current = result.sessionId;
      if (runningRef.current !== result.turnId) setLiveSteps([]);
      runningRef.current = result.turnId;
      setRunning(true);
      setLive((current) =>
        current?.turnId === result.turnId ? current : { turnId: result.turnId, text: '' },
      );
      setStatus(null);
      await refresh();
      return true;
    } catch {
      if (mountedRef.current) {
        replaceMessages(messagesRef.current.filter((message) => message.id !== optimistic.id));
        setStatus(null);
        setError('Shitsuji could not send that message. Check that it is running, then try again.');
      }
      return false;
    }
  }

  async function stop(): Promise<void> {
    const turnId = runningRef.current;
    if (!turnId || stopping) return;
    setStopping(true);
    setError(null);
    try {
      await stopTurn(turnId);
    } catch {
      if (mountedRef.current) setError('Shitsuji could not stop the turn. Try again.');
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  }

  async function decide(id: string, decision: 'approve' | 'decline'): Promise<void> {
    if (decidingRef.current) return;
    decidingRef.current = id;
    setDecidingId(id);
    setApprovalError(null);
    try {
      await decideApproval(id, decision);
      if (!mountedRef.current) return;
      setApprovals((current) => current.filter((approval) => approval.id !== id));
    } catch {
      if (mountedRef.current) {
        setApprovalError({ id, message: 'Shitsuji could not answer that approval. Try again.' });
      }
    } finally {
      decidingRef.current = null;
      if (mountedRef.current) setDecidingId(null);
    }
  }

  async function loadOlder(): Promise<void> {
    const oldest = messagesRef.current[0]?.id;
    if (!oldest || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await loadMessages({ limit: PAGE_SIZE, before: oldest });
      if (!mountedRef.current) return;
      const known = new Set(messagesRef.current.map((message) => message.id));
      replaceMessages([
        ...page.messages.filter((message) => !known.has(message.id)),
        ...messagesRef.current,
      ]);
      setHasOlder(page.messages.length >= PAGE_SIZE);
      void refreshSteps().catch(() => undefined);
    } catch {
      if (mountedRef.current) setError('Shitsuji could not load older messages.');
    } finally {
      loadingOlderRef.current = false;
      if (mountedRef.current) setLoadingOlder(false);
    }
  }

  async function retry(): Promise<void> {
    setError(null);
    setLoading(true);
    try {
      await refresh(PAGE_SIZE);
      void refreshApprovals().catch(() => undefined);
      void refreshSteps().catch(() => undefined);
    } catch {
      if (mountedRef.current) {
        setError('Shitsuji could not load the chat. Check that it is running, then try again.');
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
    if (!socketRef.current) connect();
  }

  useEffect(() => {
    mountedRef.current = true;
    void refresh()
      .then(() => {
        if (!mountedRef.current) return;
        void refreshApprovals().catch(() => undefined);
        void refreshSteps().catch(() => undefined);
      })
      .catch(() => {
        if (mountedRef.current) {
          setError('Shitsuji could not load the chat. Check that it is running, then try again.');
        }
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
    connect();

    function wake(): void {
      if (document.visibilityState !== 'visible') return;
      // A laptop that slept may come back with a socket that only looks open, so reconnect a stale
      // one and resync the transcript either way.
      const socket = socketRef.current;
      if (!socket || socket.readyState !== 1) connect();
      else void resync();
    }
    function online(): void {
      const socket = socketRef.current;
      if (!socket || socket.readyState !== 1) connect();
      else void resync();
    }

    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', online);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', online);
      clearRetry();
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try {
          socket.close();
        } catch {
          // Nothing left to close.
        }
      }
    };
    // The socket and history start once per mount; the callbacks above read refs, not props.
  }, []);

  return {
    messages,
    live,
    running,
    status,
    connection,
    loading,
    loadingOlder,
    hasOlder,
    error,
    stopping,
    approvals,
    decidingId,
    approvalError,
    steps,
    liveSteps,
    takeover,
    send,
    stop,
    loadOlder,
    retry,
    decide,
  };
}
