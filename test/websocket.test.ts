// @ts-nocheck -- raw sockets and wire fixtures are deliberately loose; src/ is checked strictly.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { attachWebSocket } from '#src/server/websocket.js';

const KEY = Buffer.alloc(16, 1).toString('base64');

async function listen(server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function connectRaw(port: number): ReturnType<typeof connect> {
  return connect(port, '127.0.0.1');
}

function upgrade(port: number, headers = {}): Promise<{ socket; response: string }> {
  const socket = connectRaw(port);
  socket.on('error', () => {});
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WebSocket handshake timed out'));
    }, 2000);
    socket.once('error', reject);
    socket.once('connect', () => {
      const defaults = {
        Host: '127.0.0.1:' + port,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': KEY,
        'Sec-WebSocket-Version': '13',
      };
      const requestHeaders = { ...defaults, ...headers };
      const lines = Object.entries(requestHeaders)
        .filter(([, value]) => value !== null)
        .map(([name, value]) => name + ': ' + value);
      socket.write('GET /dashboard/ws HTTP/1.1\r\n' + lines.join('\r\n') + '\r\n\r\n');
    });
    let response = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, chunk]);
      const end = response.indexOf('\r\n\r\n');
      if (end < 0) return;
      clearTimeout(timer);
      socket.removeListener('error', reject);
      socket.on('error', () => {});
      resolve({ socket, response: response.subarray(0, end).toString('utf8').split('\r\n')[0] });
    });
  });
}

function maskedFrame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[1] = 0x80 | payload.length;
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(8);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(14);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = opcode;
  header.subarray(header.length - 4).set(mask);
  const result = Buffer.alloc(header.length + payload.length);
  header.copy(result);
  for (let index = 0; index < payload.length; index += 1) {
    result[header.length + index] = payload[index] ^ mask[index % 4];
  }
  return result;
}

test('WebSocket handshake rejects invalid upgrade requests', async (t) => {
  const server = createServer();
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => '{"snapshot":true}',
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const missingKey = await upgrade(port, { 'Sec-WebSocket-Key': null });
  assert.equal(missingKey.response, 'HTTP/1.1 400 Bad Request');
  missingKey.socket.destroy();

  const badKey = await upgrade(port, { 'Sec-WebSocket-Key': 'not-a-16-byte-key' });
  assert.equal(badKey.response, 'HTTP/1.1 400 Bad Request');
  badKey.socket.destroy();

  const urlSafeKey = await upgrade(port, { 'Sec-WebSocket-Key': 'AQE-AQEBAQEBAQEBAQEBAQ==' });
  assert.equal(urlSafeKey.response, 'HTTP/1.1 400 Bad Request');
  urlSafeKey.socket.destroy();

  const badUpgrade = await upgrade(port, { Upgrade: 'h2c' });
  assert.equal(badUpgrade.response, 'HTTP/1.1 400 Bad Request');
  badUpgrade.socket.destroy();

  const badVersion = await upgrade(port, { 'Sec-WebSocket-Version': '12' });
  assert.equal(badVersion.response, 'HTTP/1.1 400 Bad Request');
  badVersion.socket.destroy();

  const badOrigin = await upgrade(port, { Origin: 'https://attacker.example', Host: '127.0.0.1:' + port });
  assert.equal(badOrigin.response, 'HTTP/1.1 403 Forbidden');
  badOrigin.socket.destroy();

  const malformedOrigin = await upgrade(port, { Origin: 'not a URL', Host: '127.0.0.1:' + port });
  assert.equal(malformedOrigin.response, 'HTTP/1.1 403 Forbidden');
  malformedOrigin.socket.destroy();

  const missingHost = await upgrade(port, { Origin: 'https://example.com', Host: null });
  assert.equal(missingHost.response, 'HTTP/1.1 403 Forbidden');
  missingHost.socket.destroy();

  const socket = connectRaw(port);
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.write(
    'GET /wrong HTTP/1.1\r\nHost: 127.0.0.1:' +
      port +
      '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' +
      KEY +
      '\r\nSec-WebSocket-Version: 13\r\n\r\n',
  );
  await closed;
});

test('WebSocket handshake authorizes, sends snapshots and handles client frames', async (t) => {
  const server = createServer();
  let authorized = true;
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => authorized,
    () => '{"snapshot":"' + 'x'.repeat(65536) + '"}',
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  authorized = false;
  const unauthorized = await upgrade(port);
  assert.equal(unauthorized.response, 'HTTP/1.1 401 Unauthorized');
  unauthorized.socket.destroy();

  authorized = true;
  const accepted = await upgrade(port, { Origin: 'http://127.0.0.1:' + port });
  assert.equal(accepted.response, 'HTTP/1.1 101 Switching Protocols');
  accepted.socket.on('error', () => {});
  await new Promise((resolve) => setTimeout(resolve, 20));

  accepted.socket.write(maskedFrame(9, Buffer.from('ping')));
  accepted.socket.write(maskedFrame(1, Buffer.alloc(126, 1)));
  accepted.socket.write(maskedFrame(9, Buffer.alloc(127, 2)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  accepted.socket.destroy();
});
