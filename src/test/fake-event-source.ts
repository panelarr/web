// SPDX-License-Identifier: GPL-3.0-or-later

import { currentUser } from "@/mocks/db";
import { onMockEvent } from "@/mocks/events";

/**
 * jsdom has no EventSource. This one receives the mock server's events directly, so tests
 * see live updates as the app would.
 */
export class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;

  /** The streams not closed yet, oldest first. */
  static readonly open = new Set<FakeEventSource>();

  readyState = FakeEventSource.CONNECTING;
  onerror: ((event: Event) => void) | null = null;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly withCredentials: boolean;
  private readonly off: () => void;

  constructor(
    readonly url: string,
    init?: EventSourceInit,
  ) {
    super();
    this.withCredentials = init?.withCredentials ?? false;
    FakeEventSource.open.add(this);
    this.off = onMockEvent((type, data) => {
      if (this.readyState === FakeEventSource.OPEN)
        this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    });
    queueMicrotask(() => {
      if (this.readyState === FakeEventSource.CLOSED) return;
      // As the server: no stream without a session.
      if (!currentUser()) return this.refuse();
      this.readyState = FakeEventSource.OPEN;
      this.dispatchEvent(new MessageEvent("ready", { data: "{}" }));
    });
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
    FakeEventSource.open.delete(this);
    this.off();
  }

  /** The server refuses the stream (an HTTP error): closed for good, and no reason given. */
  refuse(): void {
    this.close();
    this.onerror?.(new Event("error"));
  }

  /** The connection drops, or the server ends it: the browser will connect again by itself. */
  drop(): void {
    this.readyState = FakeEventSource.CONNECTING;
    this.onerror?.(new Event("error"));
  }

  /** The browser's reconnect got through. */
  reconnect(): void {
    this.readyState = FakeEventSource.OPEN;
    this.dispatchEvent(new MessageEvent("ready", { data: "{}" }));
  }
}
