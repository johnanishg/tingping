import type { RawData, WebSocket } from 'ws';
import type { ServerFrame } from '../types.js';

/**
 * A framework-neutral view of one WebSocket connection. The engine only talks to
 * this interface, so any WebSocket server library can be plugged in.
 */
export interface SocketTransport {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Registers the message listener; `null` signals a binary frame. Queued frames are replayed. */
  onMessage(listener: (text: string | null) => void): void;
  /** Registers the close listener. Fires immediately if the socket already closed. */
  onClose(listener: (code: number) => void): void;
}

let nextSessionId = 1;

/** One authenticated connection of a device. */
export class SocketSession {
  readonly id: number;
  private open = true;

  constructor(
    readonly userId: string,
    readonly deviceId: string,
    private readonly transport: SocketTransport,
  ) {
    this.id = nextSessionId;
    nextSessionId += 1;
  }

  get isOpen(): boolean {
    return this.open;
  }

  /** Sends a frame. Returns false when the socket is already gone. */
  send(frame: ServerFrame): boolean {
    if (!this.open) return false;
    try {
      this.transport.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  close(code: number, reason: string): void {
    if (!this.open) return;
    this.open = false;
    try {
      this.transport.close(code, reason);
    } catch {
      // The socket is already torn down.
    }
  }

  markClosed(): void {
    this.open = false;
  }
}

/** Tracks live sessions per device token. A device may hold several (e.g. browser tabs). */
export class SocketRegistry {
  private readonly byDevice = new Map<string, Set<SocketSession>>();

  add(session: SocketSession): void {
    let sessions = this.byDevice.get(session.deviceId);
    if (sessions === undefined) {
      sessions = new Set();
      this.byDevice.set(session.deviceId, sessions);
    }
    sessions.add(session);
  }

  remove(session: SocketSession): void {
    const sessions = this.byDevice.get(session.deviceId);
    if (sessions === undefined) return;
    sessions.delete(session);
    if (sessions.size === 0) this.byDevice.delete(session.deviceId);
  }

  sessionsFor(deviceId: string): SocketSession[] {
    return [...(this.byDevice.get(deviceId) ?? [])].filter((s) => s.isOpen);
  }

  isConnected(deviceId: string): boolean {
    return this.sessionsFor(deviceId).length > 0;
  }

  closeDevice(deviceId: string, code: number, reason: string): void {
    for (const session of this.sessionsFor(deviceId)) session.close(code, reason);
  }

  closeAll(code: number, reason: string): void {
    for (const sessions of [...this.byDevice.values()]) {
      for (const session of [...sessions]) session.close(code, reason);
    }
  }

  get deviceCount(): number {
    return this.byDevice.size;
  }

  get sessionCount(): number {
    let total = 0;
    for (const sessions of this.byDevice.values()) total += sessions.size;
    return total;
  }
}

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/** Adapts a `ws` WebSocket to {@link SocketTransport}. */
export class WsTransport implements SocketTransport {
  private queue: (string | null)[] = [];
  private messageListener: ((text: string | null) => void) | undefined;
  private closeListener: ((code: number) => void) | undefined;
  private closedWith: number | undefined;

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const text = isBinary ? null : rawDataToString(data);
      if (this.messageListener !== undefined) this.messageListener(text);
      else this.queue.push(text);
    });
    ws.on('close', (code: number) => {
      this.closedWith = code;
      this.closeListener?.(code);
    });
    ws.on('error', () => {
      // A 'close' event always follows; nothing to do here.
    });
  }

  send(text: string): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(text);
  }

  close(code: number, reason: string): void {
    if (this.ws.readyState === this.ws.CLOSED || this.ws.readyState === this.ws.CLOSING) return;
    this.ws.close(code, reason);
  }

  onMessage(listener: (text: string | null) => void): void {
    this.messageListener = listener;
    const pending = this.queue;
    this.queue = [];
    for (const text of pending) listener(text);
  }

  onClose(listener: (code: number) => void): void {
    if (this.closedWith !== undefined) listener(this.closedWith);
    else this.closeListener = listener;
  }
}
