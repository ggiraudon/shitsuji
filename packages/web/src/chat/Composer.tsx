import { useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { attachmentProblem, formatBytes } from '../api/attachments';

interface ComposerProps {
  running: boolean;
  stopping: boolean;
  onSend: (text: string, files?: readonly File[]) => Promise<boolean>;
  onStop: () => void;
}

/** One pending file, with a stable key for React even when two files share a name. */
interface PendingFile {
  key: number;
  file: File;
}

/**
 * The message box never blocks: while a turn runs, Send steers it instead of waiting (S64). Files
 * can be attached with the button, by dropping them on the composer, or by pasting them; images
 * become image parts, other files land in the handoff folder (S66).
 */
export function Composer({ running, stopping, onSend, onStop }: ComposerProps) {
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nextKey = useRef(0);

  function addFiles(incoming: readonly File[]): void {
    if (incoming.length === 0) return;
    const accepted: PendingFile[] = [];
    let problem: string | undefined;
    for (const file of incoming) {
      const reason = attachmentProblem(file, files.length + accepted.length);
      if (reason) {
        problem ??= reason;
        continue;
      }
      accepted.push({ key: nextKey.current++, file });
    }
    setAttachmentError(problem ?? null);
    if (accepted.length > 0) setFiles((current) => [...current, ...accepted]);
    inputRef.current?.focus();
  }

  function removeFile(key: number): void {
    setFiles((current) => current.filter((entry) => entry.key !== key));
    setAttachmentError(null);
  }

  async function submit(): Promise<void> {
    const text = draft;
    const attached = files.map((entry) => entry.file);
    if ((!text.trim() && attached.length === 0) || sending) return;
    setSending(true);
    setDraft('');
    setFiles([]);
    const sent = await onSend(text, attached);
    if (!sent) {
      setDraft(text);
      setFiles((current) => [
        ...attached.map((file) => ({ key: nextKey.current++, file })),
        ...current,
      ]);
    }
    setSending(false);
    inputRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    // A pasted image has no text to insert; keep any text the clipboard also carries.
    if (pasted.some((file) => file.type.startsWith('image/'))) event.preventDefault();
    addFiles(pasted);
  }

  function handleDrop(event: DragEvent<HTMLFormElement>): void {
    event.preventDefault();
    setDragging(false);
    addFiles([...event.dataTransfer.files]);
  }

  return (
    <form
      className={`composer${dragging ? ' dragging' : ''}`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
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
        onPaste={handlePaste}
      />

      {files.length > 0 ? (
        <ul className="composer-files" aria-label="Attached files">
          {files.map(({ key, file }) => (
            <li key={key}>
              <span className="composer-file-name">{file.name}</span>
              <span className="composer-file-size">{formatBytes(file.size)}</span>
              <button
                type="button"
                className="link-button"
                onClick={() => removeFile(key)}
                aria-label={`Remove ${file.name}`}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {attachmentError ? (
        <p className="error" role="alert">
          {attachmentError}
        </p>
      ) : null}

      <input
        ref={fileRef}
        className="sr-only"
        type="file"
        multiple
        aria-label="Attach files"
        onChange={(event) => {
          addFiles([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
      />

      <div className="composer-actions">
        <button
          type="button"
          className="secondary attach"
          onClick={() => fileRef.current?.click()}
          disabled={sending}
        >
          Attach files
        </button>
        {running ? (
          <button type="button" className="secondary" onClick={onStop} disabled={stopping}>
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        ) : null}
        <button
          type="submit"
          disabled={(!draft.trim() && files.length === 0) || sending}
          className="send"
        >
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
      {running ? <p className="hint">Sending adds to the running turn.</p> : null}
      <p className="hint composer-hint">Drop files here, or paste an image.</p>
    </form>
  );
}
