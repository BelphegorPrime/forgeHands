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
    { maxClients: 5 },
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
    { maxClients: 5 },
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

// Opens a dashboard socket and keeps every byte the server sends, so frames that follow the handshake are not lost.
async function openDashboard(port: number, headers = {}) {
  const socket = connectRaw(port);
  socket.on('error', () => {});
  let raw = Buffer.alloc(0);
  let bodyStart = -1;
  let status = '';
  const handshake = new Promise<void>((resolve) => {
    socket.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (bodyStart >= 0) return;
      const end = raw.indexOf('\r\n\r\n');
      if (end < 0) return;
      bodyStart = end + 4;
      status = raw.subarray(0, end).toString('utf8').split('\r\n')[0];
      resolve();
    });
  });
  await once(socket, 'connect');
  const defaults = {
    Host: '127.0.0.1:' + port,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': KEY,
    'Sec-WebSocket-Version': '13',
  };
  const lines = Object.entries({ ...defaults, ...headers })
    .filter(([, value]) => value !== null)
    .map(([name, value]) => name + ': ' + value);
  socket.write('GET /dashboard/ws HTTP/1.1\r\n' + lines.join('\r\n') + '\r\n\r\n');
  await handshake;
  return {
    socket,
    status: () => status,
    frames: () => serverFrames(raw.subarray(bodyStart)),
    texts: () => serverFrames(raw.subarray(bodyStart)).map((frame) => frame.payload.toString('utf8')),
  };
}

// Parses the unmasked frames the server writes: opcode and payload, in order.
function serverFrames(buffer: Buffer): { opcode: number; payload: Buffer }[] {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset] & 0x0f;
    let length = buffer[offset + 1] & 0x7f;
    let header = 2;
    if (length === 126) {
      if (buffer.length - offset < 4) break;
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (buffer.length - offset < 10) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      header = 10;
    }
    if (buffer.length - offset < header + length) break;
    frames.push({ opcode, payload: buffer.subarray(offset + header, offset + header + length) });
    offset += header + length;
  }
  return frames;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

// A timer the test drives by hand: the tick runs when the test calls it.
function manualTimer() {
  const ticks: (() => void)[] = [];
  return {
    timer: (tick: () => void) => {
      ticks.push(tick);
      return () => {};
    },
    tick: () => ticks.forEach((tick) => tick()),
  };
}

test('WebSocket refuses a client over the cap with close code 1013 and frees the slot when one leaves', async (t) => {
  const server = createServer();
  const clock = manualTimer();
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => '{"n":1}',
    { maxClients: 1, timer: clock.timer },
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const first = await openDashboard(port);
  assert.equal(first.status(), 'HTTP/1.1 101 Switching Protocols');
  await settle();

  const refused = await openDashboard(port);
  assert.equal(refused.status(), 'HTTP/1.1 101 Switching Protocols', 'the refusal comes after the handshake');
  await settle();
  const close = refused.frames().find((frame) => frame.opcode === 8);
  assert.ok(close, 'the refused client gets a close frame');
  assert.equal(close.payload.readUInt16BE(0), 1013);
  assert.equal(close.payload.subarray(2).toString('utf8'), 'too many dashboard clients');
  assert.equal(refused.frames().filter((frame) => frame.opcode === 1).length, 0, 'no snapshot is sent to it');
  assert.equal(refused.socket.readableEnded, true, 'the server ends the refused connection');

  first.socket.destroy();
  await settle();
  const later = await openDashboard(port);
  assert.equal(later.status(), 'HTTP/1.1 101 Switching Protocols', 'a slot freed by a client that left is used again');
  later.socket.destroy();
});

test('WebSocket frees the slot of a client that closes its TCP side without a close frame', async (t) => {
  const server = createServer();
  const clock = manualTimer();
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => '{"n":1}',
    { maxClients: 1, timer: clock.timer },
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const first = await openDashboard(port);
  await settle();
  first.socket.end();
  await settle();
  clock.tick();
  await settle();

  const later = await openDashboard(port);
  assert.equal(later.status(), 'HTTP/1.1 101 Switching Protocols', 'the half-closed client no longer holds the cap');
  await settle();
  assert.equal(
    later.frames().filter((frame) => frame.opcode === 8).length,
    0,
    'the new client is not refused with a close frame',
  );
  later.socket.destroy();
});

test('WebSocket sends a changed snapshot on the next tick', async (t) => {
  const server = createServer();
  const clock = manualTimer();
  let value = 1;
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => JSON.stringify({ value }),
    { maxClients: 5, timer: clock.timer },
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const client = await openDashboard(port);
  await settle();
  assert.deepEqual(client.texts(), ['{"value":1}']);

  value = 2;
  clock.tick();
  await settle();
  assert.deepEqual(client.texts(), ['{"value":1}', '{"value":2}']);
  client.socket.destroy();
});

test('WebSocket does not send an unchanged snapshot on a tick', async (t) => {
  const server = createServer();
  const clock = manualTimer();
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => '{"value":1}',
    { maxClients: 5, timer: clock.timer },
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const client = await openDashboard(port);
  await settle();
  clock.tick();
  clock.tick();
  await settle();
  assert.deepEqual(client.texts(), ['{"value":1}'], 'only the snapshot sent on connect');
  client.socket.destroy();
});

test('WebSocket ignores the fields the comparison leaves out when deciding a snapshot changed', async (t) => {
  const server = createServer();
  const clock = manualTimer();
  let generated = 1;
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => JSON.stringify({ generated: 'time-' + generated++, runs: 0 }),
    {
      maxClients: 5,
      timer: clock.timer,
      comparable: (text) => {
        const body = JSON.parse(text);
        delete body.generated;
        return JSON.stringify(body);
      },
    },
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const client = await openDashboard(port);
  await settle();
  clock.tick();
  await settle();
  assert.equal(client.texts().length, 1, 'a new timestamp alone is not a change');
  client.socket.destroy();
});

test('WebSocket keeps the message format: a text frame with the snapshot JSON, unmasked, for every send', async (t) => {
  const server = createServer();
  const clock = manualTimer();
  let value = 'a';
  attachWebSocket(
    server,
    '/dashboard/ws',
    () => true,
    () => JSON.stringify({ value }),
    { maxClients: 5, timer: clock.timer },
  );
  const port = await listen(server);
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const client = await openDashboard(port);
  await settle();
  value = 'b';
  clock.tick();
  await settle();

  const frames = client.frames();
  assert.equal(frames.length, 2);
  for (const frame of frames) assert.equal(frame.opcode, 1, 'text frames');
  assert.deepEqual(
    frames.map((frame) => frame.payload.toString('utf8')),
    ['{"value":"a"}', '{"value":"b"}'],
  );
  client.socket.destroy();
});
