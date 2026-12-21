import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLogger, type LogSink } from '#src/logging/logger.js';
import { fileSink, stdioSink } from '#src/logging/sink.js';
import { noTracing } from '#src/trace.js';

function memorySink() {
  const lines: { line: string; level: string }[] = [];
  const sink: LogSink = {
    write(line, level) {
      lines.push({ line, level });
    },
  };
  return { sink, lines, parsed: () => lines.map(({ line }) => JSON.parse(line)) };
}

const fixedNow = () => new Date('2026-12-14T10:00:00.000Z');

test('each log line is one JSON object with time, level and msg', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'debug', now: fixedNow });
  logger.info('started', { port: 8080 });
  logger.warn('slow');
  const [first, second] = memory.parsed();
  assert.deepEqual(first, { port: 8080, time: '2026-12-14T10:00:00.000Z', level: 'info', msg: 'started' });
  assert.deepEqual(second, { time: '2026-12-14T10:00:00.000Z', level: 'warn', msg: 'slow' });
  assert.ok(memory.lines.every(({ line }) => line.endsWith('\n') && line.indexOf('\n') === line.length - 1));
});

test('lines below LOG_LEVEL are dropped and every kept line carries its level', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'warn', now: fixedNow });
  logger.debug('noise');
  logger.info('noise');
  logger.warn('kept');
  logger.error('kept too');
  assert.deepEqual(
    memory.parsed().map((entry) => entry.level),
    ['warn', 'error'],
  );
  assert.deepEqual(
    memory.lines.map(({ level }) => level),
    ['warn', 'error'],
  );
});

test('console-style arguments keep working: strings join the message, errors keep only name and message', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  const error = new TypeError('bad value');
  logger.error('dispatcher start failed:', error);
  logger.log('count', 3, 'items');
  const [failed, counted] = memory.parsed();
  assert.equal(failed.msg, 'dispatcher start failed: TypeError: bad value');
  assert.equal(failed.level, 'error');
  assert.equal(failed.stack, undefined);
  assert.equal(counted.msg, 'count 3 items');
  assert.equal(counted.level, 'info');
});

test('secret-named fields are redacted and nested secrets too', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  logger.info('call', {
    OPENHANDS_API_KEY: 'sk-live',
    Authorization: 'Bearer abc',
    request: { headers: { cookie: 'session=1' }, path: '/x' },
    repository: 'owner/repo',
  });
  const [entry] = memory.parsed();
  assert.equal(entry.OPENHANDS_API_KEY, '[redacted]');
  assert.equal(entry.Authorization, '[redacted]');
  assert.deepEqual(entry.request, { headers: { cookie: '[redacted]' }, path: '/x' });
  assert.equal(entry.repository, 'owner/repo');
  assert.ok(!memory.lines[0].line.includes('sk-live'));
  assert.ok(!memory.lines[0].line.includes('Bearer abc'));
});

test('forge text with line breaks stays inside one JSON line', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  logger.info('comment from forge', { body: 'ok\n{"level":"error","msg":"forged"}' });
  assert.equal(memory.lines.length, 1);
  assert.equal(memory.parsed()[0].level, 'info');
  assert.equal(memory.parsed()[0].body, 'ok\n{"level":"error","msg":"forged"}');
});

test('a field cannot replace the time, the level or the trace ids', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  logger.bindTracing({ spanIds: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }) });
  logger.info('check', { level: 'error', trace_id: 'forged', time: 'yesterday' });
  const [entry] = memory.parsed();
  assert.equal(entry.level, 'info');
  assert.equal(entry.trace_id, 'a'.repeat(32));
  assert.equal(entry.time, '2026-12-14T10:00:00.000Z');
});

test('trace_id and span_id appear only while a span is active', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  logger.bindTracing(noTracing);
  logger.info('outside');
  logger.bindTracing({ spanIds: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16) }) });
  logger.info('inside');
  const [outside, inside] = memory.parsed();
  assert.equal(outside.trace_id, undefined);
  assert.equal(outside.span_id, undefined);
  assert.equal(inside.trace_id, '1'.repeat(32));
  assert.equal(inside.span_id, '2'.repeat(16));
});

test('a value that cannot be serialised and a failing sink do not stop the caller', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  logger.info('cyclic', { cycle: 1n });
  logger.info('circular', { value: cycle });
  assert.equal(memory.parsed()[1].serialize_error, true);

  const broken = createLogger({
    sink: {
      write() {
        throw new Error('disk full');
      },
    },
    level: 'info',
  });
  assert.doesNotThrow(() => broken.info('still runs'));
});

test('the file sink appends one line per log call and leaves the fallback unused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'forgehands.log');
  const fallback = memorySink();
  const sink = fileSink(path, fallback.sink);
  const logger = createLogger({ sink, level: 'info', now: fixedNow });
  logger.info('first');
  logger.info('second');
  await sink.close();
  const written = (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).msg);
  assert.deepEqual(written, ['first', 'second']);
  assert.equal(fallback.lines.length, 0);
});

test('an unwritable LOG_FILE stops the start instead of losing lines silently', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.throws(() => fileSink(join(dir, 'missing', 'forgehands.log')), { code: 'ENOENT' });
});

test('after the file is closed, further lines go to the fallback instead of being lost', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'forgehands.log');
  await writeFile(path, '');
  const fallback = memorySink();
  const sink = fileSink(path, fallback.sink);
  await sink.close();
  sink.write('{"msg":"after close"}\n', 'info');
  assert.equal(fallback.lines.at(-1)?.line, '{"msg":"after close"}\n');
});

test('stdio sink sends warnings and errors to stderr', () => {
  const out: string[] = [];
  const err: string[] = [];
  const sink = stdioSink(
    { write: (chunk: string) => (out.push(chunk), true) } as never,
    {
      write: (chunk: string) => (err.push(chunk), true),
    } as never,
  );
  sink.write('a\n', 'info');
  sink.write('b\n', 'warn');
  sink.write('c\n', 'error');
  assert.deepEqual(out, ['a\n']);
  assert.deepEqual(err, ['b\n', 'c\n']);
});

test('an active tracing span supplies real ids to the log line', async () => {
  const { createTracing } = await import('#src/trace.js');
  const tracing = await createTracing({ url: 'http://127.0.0.1:9/v1/traces', timeoutMs: 100 });
  try {
    const memory = memorySink();
    const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
    logger.bindTracing(tracing);
    const span = tracing.start('dispatch.job');
    tracing.run(span, () => logger.info('inside the span'));
    span.end('dequeued');
    const [entry] = memory.parsed();
    assert.match(entry.trace_id, /^[0-9a-f]{32}$/);
    assert.match(entry.span_id, /^[0-9a-f]{16}$/);
  } finally {
    await tracing.shutdown();
  }
});

test('a secret value inside a message string is masked, and a normal message is unchanged', () => {
  const memory = memorySink();
  const logger = createLogger({ sink: memory.sink, level: 'info', now: fixedNow });
  const token = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB';
  logger.error('forge call failed:', new Error(`401 for token ${token}`));
  logger.warn('request failed, password=hunter2 in the query');
  logger.info('dispatch started for owner/repo issue 12 at 3 retries');
  const [failed, leaked, normal] = memory.parsed();
  assert.equal(failed.msg, 'forge call failed: Error: 401 for token [redacted]');
  assert.equal(leaked.msg, 'request failed, password=[redacted] in the query');
  assert.equal(normal.msg, 'dispatch started for owner/repo issue 12 at 3 retries');
  assert.ok(!memory.lines.some(({ line }) => line.includes(token) || line.includes('hunter2')));
});
