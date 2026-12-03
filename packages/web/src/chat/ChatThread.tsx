import { useEffect, useLayoutEffect, useRef } from 'react';
import type { MessageDto } from '@shitsuji/shared';
import { fileUrl } from '../api/files';
import { FileReferences } from './FilePreview';
import { Markdown } from './Markdown';

interface ChatThreadProps {
  messages: MessageDto[];
  live: { turnId: string; text: string } | null;
  running: boolean;
  status: string | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
}

function authorName(author: MessageDto['author']): string {
  return author === 'owner' ? 'You' : 'Shitsuji';
}

/** A stored message or a streamed reply as one bubble. */
function Bubble({ message }: { message: MessageDto }) {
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
    </article>
  );
}

/**
 * The transcript, newest at the bottom: it sticks to the bottom while new text arrives, and an
 * earlier page is fetched when the owner scrolls to the top (S64).
 */
export function ChatThread({
  messages,
  live,
  running,
  status,
  hasOlder,
  loadingOlder,
  onLoadOlder,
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
  }, [messages, live?.text]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const height = heightRef.current;
    if (list && height !== null) {
      // Keep the reader where they were when an older page is prepended.
      list.scrollTop += list.scrollHeight - height;
      heightRef.current = null;
    }
  }, [messages]);

  function loadOlder(): void {
    const list = listRef.current;
    if (list) heightRef.current = list.scrollHeight;
    onLoadOlder();
  }

  function handleScroll(): void {
    const list = listRef.current;
    if (!list) return;
    stickRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (list.scrollTop < 40 && hasOlder && !loadingOlder) loadOlder();
  }

  return (
    <div className="chat-thread" ref={listRef} onScroll={handleScroll} role="log" aria-label="Chat">
      {hasOlder ? (
        <button type="button" className="load-older" onClick={loadOlder} disabled={loadingOlder}>
          {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
        </button>
      ) : null}

      {visible.length === 0 && !live && !running && !status ? (
        <p className="chat-empty">Say hello to start the conversation.</p>
      ) : null}

      {visible.map((message) => (
        <Bubble key={message.id} message={message} />
      ))}

      {live && live.text ? (
        <article className="message from-assistant" aria-live="polite">
          <p className="message-author">Shitsuji</p>
          <div className="message-text">
            <Markdown text={live.text} />
            {running ? <span className="cursor" aria-hidden="true" /> : null}
          </div>
        </article>
      ) : null}

      {running || status ? (
        <p className="chat-status" role="status" aria-live="polite">
          {status ?? 'Thinking…'}
        </p>
      ) : null}
    </div>
  );
}
