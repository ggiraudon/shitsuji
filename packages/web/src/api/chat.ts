import type { MessageDto, PostMessageResponse, TurnDto } from '@shitsuji/shared';

/** A page of the main chat's transcript, oldest first. */
export interface MessagesPage {
  /** Null on a fresh install, before the first message creates the chat. */
  sessionId: string | null;
  messages: MessageDto[];
}

/** The newest messages of the owner's main chat, or the ones older than `before`. */
export async function loadMessages(options: {
  limit: number;
  /** Only messages older than this id; the chat pages with it when scrolled to the top. */
  before?: string;
}): Promise<MessagesPage> {
  const query = new URLSearchParams({ limit: String(options.limit) });
  if (options.before) query.set('before', options.before);
  const response = await fetch(`/api/sessions/main/messages?${query.toString()}`, {
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`History refused with HTTP ${response.status}`);
  return (await response.json()) as MessagesPage;
}

/**
 * Hands the owner's text and attached files to the runtime; a running turn receives it as a steer
 * (S66). Files go as multipart so their bytes never pass through JSON or the transcript.
 */
export async function sendMessage(
  content: string,
  files: readonly File[] = [],
): Promise<PostMessageResponse> {
  const response =
    files.length === 0
      ? await fetch('/api/messages', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content }),
        })
      : await fetch('/api/messages', {
          method: 'POST',
          credentials: 'same-origin',
          body: formBody(content, files),
        });
  if (!response.ok) throw new Error(`Send refused with HTTP ${response.status}`);
  return (await response.json()) as PostMessageResponse;
}

/** The multipart body the API reads: `content` first, then one `files` part per attachment. */
export function formBody(content: string, files: readonly File[]): FormData {
  const body = new FormData();
  body.set('content', content);
  for (const file of files) body.append('files', file, file.name);
  return body;
}

/** Asks the runtime to cancel a turn; false when it had already finished. */
export async function stopTurn(turnId: string): Promise<boolean> {
  const response = await fetch(`/api/turns/${encodeURIComponent(turnId)}/stop`, {
    method: 'POST',
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`Stop refused with HTTP ${response.status}`);
  return ((await response.json()) as { stopped: boolean }).stopped;
}

/** The state of a turn, used to resync one that was streaming when the socket dropped. */
export async function loadTurn(turnId: string): Promise<TurnDto> {
  const response = await fetch(`/api/turns/${encodeURIComponent(turnId)}`, {
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`Turn refused with HTTP ${response.status}`);
  return (await response.json()) as TurnDto;
}
