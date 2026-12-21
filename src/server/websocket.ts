import { createHash } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { type Decoder, decodeWith } from '../utils/decoder.ts';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// A client nonce is 16 random bytes, which encode to exactly 24 base64 characters ending in "==". Buffer.from skips characters outside the alphabet, so the shape is checked first, then the decoded length.
const WEBSOCKET_KEY = /^[A-Za-z0-9+/]{22}==$/;

export const decodeWebSocketKey: Decoder<string> = decodeWith(
  z.string().superRefine((key, ctx) => {
    if (!WEBSOCKET_KEY.test(key) || Buffer.from(key, 'base64').length !== 16)
      ctx.addIssue({ code: 'custom', message: 'invalid_format', params: { decode: 'invalid_format' } });
  }),
);

function frame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126 ? 2 : payload.length <= 0xffff ? 4 : 10;
  const result = Buffer.allocUnsafe(header + payload.length);
  result[0] = 0x80 | opcode;
  if (header === 2) result[1] = payload.length;
  else if (header === 4) {
    result[1] = 126;
    result.writeUInt16BE(payload.length, 2);
  } else {
    result[1] = 127;
    result.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  payload.copy(result, header);
  return result;
}

function originMatches(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!req.headers.host) return false;
  try {
    return new URL(origin).host.toLowerCase() === req.headers.host.toLowerCase();
  } catch {
    return false;
  }
}

// The check interval of the dashboard stream: each tick looks at the snapshot, and a client is sent it only when it changed.
export const DASHBOARD_TICK_MS = 3000;

// Starts a repeating check and returns the function that stops it. Tests pass a fake that they tick by hand.
export type WebSocketTimer = (tick: () => void, everyMs: number) => () => void;

export interface WebSocketLimits {
  /** Concurrent clients; the one above this is refused with close code 1013 after the handshake. */
  maxClients: number;
  timer?: WebSocketTimer;
  /** Reduces a snapshot to the part that counts as a change; the default compares the whole text. */
  comparable?: (text: string) => string;
}

const TRY_AGAIN_LATER = 1013;

const intervalTimer: WebSocketTimer = (tick, everyMs) => {
  const handle = setInterval(tick, everyMs);
  handle.unref();
  return () => clearInterval(handle);
};

function closeFrame(code: number, reason: string): Buffer {
  const text = Buffer.from(reason);
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return frame(8, payload);
}

export function attachWebSocket(
  server: Server,
  path: string,
  authorize: (request: IncomingMessage) => boolean,
  snapshot: () => string,
  limits: WebSocketLimits,
): void {
  const timer = limits.timer ?? intervalTimer;
  const comparable = limits.comparable ?? ((text: string) => text);
  // Each client keeps the comparable form of the last snapshot it was sent; a new client has none.
  const clients = new Map<Duplex, string | null>();
  const stopTicks = timer(() => {
    if (!clients.size) return;
    const text = snapshot();
    const key = comparable(text);
    let message: Buffer | null = null;
    for (const [client, sent] of clients) {
      if (client.destroyed || sent === key) continue;
      message ??= frame(1, Buffer.from(text));
      client.write(message);
      clients.set(client, key);
    }
  }, DASHBOARD_TICK_MS);
  server.once('close', () => stopTicks());

  server.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== path) {
      socket.destroy();
      return;
    }
    const key = decodeWebSocketKey(req.headers['sec-websocket-key']);
    if (
      req.method !== 'GET' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !key.ok ||
      req.headers['sec-websocket-version'] !== '13'
    ) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!originMatches(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!authorize(req)) {
      socket.end(
        'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="ForgeHands", charset="UTF-8"\r\nConnection: close\r\n\r\n',
      );
      return;
    }

    const accept = createHash('sha1')
      .update(key.value + GUID)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    // A refusal comes after the handshake so the browser gets a close code it can show, not a dropped connection.
    if (clients.size >= limits.maxClients) {
      socket.on('error', () => {});
      socket.end(closeFrame(TRY_AGAIN_LATER, 'too many dashboard clients'));
      return;
    }
    const text = snapshot();
    clients.set(socket, comparable(text));
    const remove = () => clients.delete(socket);
    socket.once('close', remove);
    socket.once('error', remove);
    // A client that closes its TCP side without a close frame would otherwise stay half-open: with no change to send, nothing writes to it and it is never dropped.
    socket.once('end', () => socket.destroy());
    socket.write(frame(1, Buffer.from(text)));

    let pending = Buffer.alloc(0);
    const consume = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const opcode = pending[0] & 0x0f;
        const masked = (pending[1] & 0x80) !== 0;
        let length = pending[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) return;
          const extended = pending.readBigUInt64BE(2);
          if (extended > 1_048_576n) {
            socket.destroy();
            return;
          }
          length = Number(extended);
          offset = 10;
        }
        if (!masked || length > 1_048_576) {
          socket.destroy();
          return;
        }
        if (pending.length < offset + 4 + length) return;
        const mask = pending.subarray(offset, offset + 4);
        const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
        pending = pending.subarray(offset + 4 + length);
        if (opcode === 8) {
          socket.end(frame(8, payload));
          return;
        }
        if (opcode === 9) socket.write(frame(10, payload));
      }
    };
    socket.on('data', (chunk) => consume(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    if (head.length) consume(head);
  });
}
