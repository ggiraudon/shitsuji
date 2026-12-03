import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ApprovalDto, MessageDto } from '@shitsuji/shared';
import { fileUrl } from '../api/files';
import { FileReferences } from './FilePreview';
import type { TakeoverRequest } from '../computer/TakeoverContext';
import { ApprovalCard } from './ApprovalCard';
import { Markdown } from './Markdown';
import { TakeoverCard } from './TakeoverCard';
import { ToolSteps, type ToolStep } from './ToolSteps';

interface ChatThreadProps {
  messages: MessageDto[];
  live: { turnId: string; text: string } | null;
  running: boolean;
  status: string | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  approvals?: ApprovalDto[];
  decidingId?: string | null;
  approvalError?: { id: string; message: string } | null;
  onDecide?: (id: string, decision: 'approve' | 'decline') => void;
  steps?: Record<string, ToolStep[]>;
  liveSteps?: ToolStep[];
  takeover?: TakeoverRequest | null;
  onOpenComputer?: () => void;
  onDismissTakeover?: () => void;
  /** Bumped by the "approvals need you" badge to bring the cards back into view. */
  scrollRequest?: number;
  /** Whether the reader is at the bottom, so the chat can hide the badge while the cards show. */
  onStickChange?: (stuck: boolean) => void;
}

function authorName(author: MessageDto['author']): string {
  return author === 'owner' ? 'You' : 'Shitsuji';
}

/** A stored message or a streamed reply as one bubble, with its tool steps when it has any. */
function Bubble({ message, steps }: { message: MessageDto; steps?: ToolStep[] }) {
  return (
    <article className={`message ${message.author === 'owner' ? 'from-owner' : 'from-assistant'}`}>
      <p className="message-author">{authorName(message.author)}</p>
      <div className="message-text">
        {message.images?.length ? (
          <div className="message-images">
            {message.images.map((image) => (
              <img
                key={image.ref}
                className="message-image"
                src={fileUrl(image.ref)}
                alt={image.name ?? 'Attached image'}
              />
            ))}
          </div>
        ) : null}
        <Markdown text={message.text} />
        <FileReferences text={message.text} />
      </div>
      {message.author === 'assistant' && steps && steps.length > 0 ? (
        <ToolSteps steps={steps} />
      ) : null}
    </article>
  );
}

/**
 * The transcript, newest at the bottom: it sticks to the bottom while new text or an approval card
 * arrives, and an earlier page is fetched when the owner scrolls to the top (S64, S65).
 */
export function ChatThread({
  messages,
  live,
  running,
  status,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  approvals = [],
  decidingId = null,
  approvalError = null,
  onDecide = () => undefined,
  steps = {},
  liveSteps = [],
  takeover = null,
  onOpenComputer = () => undefined,
  onDismissTakeover = () => undefined,
  scrollRequest = 0,
  onStickChange,
}: ChatThreadProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const heightRef = useRef<number | null>(null);

  const visible = messages.filter(
    (message) =>
      !message.withdrawn &&
      message.role !== 'tool' &&
      (message.text.trim() !== '' || Boolean(message.images?.length)),
  );

  useEffect(() => {
    const list = listRef.current;
    if (list && stickRef.current) list.scrollTop = list.scrollHeight;
  }, [messages, live?.text, approvals.length, takeover, liveSteps.length]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const height = heightRef.current;
    if (list && height !== null) {
      // Keep the reader where they were when an older page is prepended.
      list.scrollTop += list.scrollHeight - height;
      heightRef.current = null;
    }
  }, [messages]);

  useEffect(() => {
    if (scrollRequest === 0) return;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
    stickRef.current = true;
    onStickChange?.(true);
  }, [scrollRequest, onStickChange]);

  function loadOlder(): void {
    const list = listRef.current;
    if (list) heightRef.current = list.scrollHeight;
    onLoadOlder();
  }

  function handleScroll(): void {
    const list = listRef.current;
    if (!list) return;
    const stuck = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (stuck !== stickRef.current) {
      stickRef.current = stuck;
      onStickChange?.(stuck);
    }
    if (list.scrollTop < 40 && hasOlder && !loadingOlder) loadOlder();
  }

  return (
    <div className="chat-thread" ref={listRef} onScroll={handleScroll} role="log" aria-label="Chat">
      {hasOlder ? (
        <button type="button" className="load-older" onClick={loadOlder} disabled={loadingOlder}>
          {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
        </button>
      ) : null}

      {visible.length === 0 && !live && !running && approvals.length === 0 && !takeover ? (
        <p className="chat-empty">Say hello to start the conversation.</p>
      ) : null}

      {visible.map((message) => (
        <Bubble
          key={message.id}
          message={message}
          steps={message.turnId ? (steps[message.turnId] ?? []) : []}
        />
      ))}

      {live && live.text ? (
        <article className="message from-assistant" aria-live="polite">
          <p className="message-author">Shitsuji</p>
          <div className="message-text">
            <Markdown text={live.text} />
            {running ? <span className="cursor" aria-hidden="true" /> : null}
          </div>
          <ToolSteps steps={liveSteps} />
        </article>
      ) : null}

      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          deciding={decidingId === approval.id}
          error={approvalError?.id === approval.id ? approvalError.message : null}
          onDecide={onDecide}
        />
      ))}

      {takeover ? (
        <TakeoverCard request={takeover} onOpen={onOpenComputer} onDismiss={onDismissTakeover} />
      ) : null}

      {running || status ? (
        <p className="chat-status" role="status" aria-live="polite">
          {status ?? 'Thinking…'}
        </p>
      ) : null}
    </div>
  );
}
