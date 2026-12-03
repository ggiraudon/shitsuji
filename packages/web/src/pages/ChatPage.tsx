import { ChatThread } from '../chat/ChatThread';
import { Composer } from '../chat/Composer';
import { useChat } from '../chat/useChat';

/** The owner's main chat, shared with Telegram (U4): history, streaming, steering and Stop (S64). */
export function ChatPage() {
  const chat = useChat();

  return (
    <section className="chat" aria-labelledby="chat-title">
      <h1 id="chat-title" className="sr-only">
        Chat
      </h1>

      {chat.error ? (
        <div className="chat-error" role="alert">
          <p className="error">{chat.error}</p>
          <button type="button" className="secondary" onClick={() => void chat.retry()}>
            Try again
          </button>
        </div>
      ) : null}

      {chat.connection !== 'open' ? (
        <p className="chat-banner" role="status">
          {chat.connection === 'connecting'
            ? 'Connecting to live updates…'
            : 'Live updates paused; reconnecting…'}
        </p>
      ) : null}

      {chat.loading ? (
        <p className="chat-loading" role="status">
          Loading your conversation…
        </p>
      ) : (
        <ChatThread
          messages={chat.messages}
          live={chat.live}
          running={chat.running}
          status={chat.status}
          hasOlder={chat.hasOlder}
          loadingOlder={chat.loadingOlder}
          onLoadOlder={() => void chat.loadOlder()}
        />
      )}

      <Composer
        running={chat.running}
        stopping={chat.stopping}
        onSend={chat.send}
        onStop={() => void chat.stop()}
      />
    </section>
  );
}
