import type { LiveEvent } from '@shitsuji/shared';

/**
 * A WebSocket stand-in for component tests: the test opens it, pushes live events and drops it by
 * hand, so the chat's reconnect and resync paths run without a server.
 */
export class FakeSocket {
  /** Every socket the page created, oldest first. */
  static instances: FakeSocket[] = [];

  readonly url: string;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeSocket.instances.push(this);
  }

  /** Simulates the server accepting the upgrade. */
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  /** Sends one live event frame. */
  emit(event: LiveEvent): void {
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }

  /** Simulates the connection dropping. */
  drop(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.(new Event('close'));
  }

  close(): void {
    this.drop();
  }
}
