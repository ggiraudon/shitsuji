import { useEffect, useState } from 'react';
import { useComputerActions } from '../computer/TakeoverContext';
import { ChatThread } from '../chat/ChatThread';
import { Composer } from '../chat/Composer';
import { useChat } from '../chat/useChat';

/**
 * The owner's main chat, shared with Telegram (U4): history, streaming, steering, Stop (S64), the
 * approval cards, a turn's tool steps and the takeover request (S65).
 */
export function ChatPage() {
  const chat = useChat();
  const { request, reportTakeoverRequest, clearTakeoverRequest, openComputer } =
    useComputerActions();
  const [atBottom, setAtBottom] = useState(true);
  const [scrollRequest, setScrollRequest] = useState(0);

  useEffect(() => {
    if (chat.takeover) reportTakeoverRequest(chat.takeover);
  }, [chat.takeover, reportTakeoverRequest]);

  const pending = chat.approvals.length;

  function showApprovals(): void {
    setAtBottom(true);
    setScrollRequest((current) => current + 1);
  }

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
          approvals={chat.approvals}
          decidingId={chat.decidingId}
          approvalError={chat.approvalError}
          onDecide={(id, decision) => void chat.decide(id, decision)}
          steps={chat.steps}
          liveSteps={chat.liveSteps}
          takeover={request}
          onOpenComputer={() => openComputer({ takeControl: true })}
          onDismissTakeover={clearTakeoverRequest}
          scrollRequest={scrollRequest}
          onStickChange={setAtBottom}
        />
      )}

      {pending > 0 && !atBottom ? (
        <button type="button" className="approval-badge" onClick={showApprovals}>
          {pending === 1 ? '1 approval needs you' : `${pending} approvals need you`}
        </button>
      ) : null}

      <Composer
        running={chat.running}
        stopping={chat.stopping}
        onSend={chat.send}
        onStop={() => void chat.stop()}
      />
    </section>
  );
}
