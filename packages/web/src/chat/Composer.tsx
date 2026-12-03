import { useRef, useState, type KeyboardEvent } from 'react';

interface ComposerProps {
  running: boolean;
  stopping: boolean;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
}

/**
 * The message box never blocks: while a turn runs, Send steers it instead of waiting (S64). Enter
 * sends and Shift+Enter starts a new line.
 */
export function Composer({ running, stopping, onSend, onStop }: ComposerProps) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  async function submit(): Promise<void> {
    const text = draft;
    if (!text.trim() || sending) return;
    setSending(true);
    setDraft('');
    const sent = await onSend(text);
    if (!sent) setDraft(text);
    setSending(false);
    inputRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="sr-only" htmlFor="composer">
        Message
      </label>
      <textarea
        id="composer"
        ref={inputRef}
        rows={2}
        value={draft}
        placeholder="Message Shitsuji…"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <div className="composer-actions">
        {running ? (
          <button type="button" className="secondary" onClick={onStop} disabled={stopping}>
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        ) : null}
        <button type="submit" disabled={!draft.trim() || sending}>
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
      {running ? <p className="hint">Sending adds to the running turn.</p> : null}
    </form>
  );
}
