import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeDashboardAssetPath, decodeJsonContentType } from '#src/server/app.js';
import { decodeWebSocketKey } from '#src/server/websocket.js';

const VALID_KEY = Buffer.alloc(16, 1).toString('base64');

test('a JSON content type is accepted with or without parameters, whatever the letter case', () => {
  for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON', 'APPLICATION/JSON']) {
    assert.deepEqual(decodeJsonContentType(type), { ok: true, value: type }, type);
  }
});

test('a content type that is not JSON is rejected as unexpected_value', () => {
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', '', ' application/json']) {
    assert.deepEqual(
      decodeJsonContentType(type),
      { ok: false, issues: [{ path: [], code: 'unexpected_value' }] },
      type,
    );
  }
});

test('a media type that only starts with application/json is rejected as unexpected_value', () => {
  for (const type of [
    'application/jsonp',
    'application/json-seq',
    'application/jsonx; charset=utf-8',
    'application/json ',
  ]) {
    assert.deepEqual(
      decodeJsonContentType(type),
      { ok: false, issues: [{ path: [], code: 'unexpected_value' }] },
      type,
    );
  }
});

test('a content type that is not a string is rejected as invalid_type', () => {
  for (const type of [undefined, null, 42, ['application/json']]) {
    assert.deepEqual(decodeJsonContentType(type), { ok: false, issues: [{ path: [], code: 'invalid_type' }] });
  }
});

test('a dashboard asset path maps the root to index.html and a plain asset name to itself', () => {
  assert.deepEqual(decodeDashboardAssetPath('/'), { ok: true, value: 'index.html' });
  assert.deepEqual(decodeDashboardAssetPath('/assets/app.js'), { ok: true, value: 'app.js' });
  assert.deepEqual(decodeDashboardAssetPath('/assets/index-3f2a.css'), { ok: true, value: 'index-3f2a.css' });
  assert.deepEqual(decodeDashboardAssetPath('/assets/logo_v2.svg'), { ok: true, value: 'logo_v2.svg' });
});

test('a dashboard asset path with a parent-directory segment is rejected', () => {
  for (const path of ['/assets/../package.json', '/assets/..%2fpackage.json', '/assets/x/../../secret']) {
    assert.deepEqual(
      decodeDashboardAssetPath(path),
      { ok: false, issues: [{ path: [], code: 'invalid_format' }] },
      path,
    );
  }
});

test('a dashboard asset path whose name is only dots is rejected, so . and .. never name a folder', () => {
  for (const path of ['/assets/..', '/assets/.', '/assets/...']) {
    assert.deepEqual(
      decodeDashboardAssetPath(path),
      { ok: false, issues: [{ path: [], code: 'invalid_format' }] },
      path,
    );
  }
});

test('a percent-encoded traversal in a dashboard asset path is rejected', () => {
  for (const path of [
    '/assets/%2e%2e/package.json',
    '/assets/%2E%2E%2Fpackage.json',
    '/assets/%2e%2e%5cpackage.json',
  ]) {
    assert.deepEqual(
      decodeDashboardAssetPath(path),
      { ok: false, issues: [{ path: [], code: 'invalid_format' }] },
      path,
    );
  }
});

test('a backslash in a dashboard asset path is rejected', () => {
  for (const path of ['/assets/..\\package.json', '/assets/a\\b.css', '/assets\\app.js']) {
    assert.deepEqual(
      decodeDashboardAssetPath(path),
      { ok: false, issues: [{ path: [], code: 'invalid_format' }] },
      path,
    );
  }
});

test('a null byte in a dashboard asset path is rejected, raw or encoded', () => {
  for (const path of ['/assets/app.js\u0000.css', '/assets/app.js%00.css', '/assets/app.js\0']) {
    assert.deepEqual(
      decodeDashboardAssetPath(path),
      { ok: false, issues: [{ path: [], code: 'invalid_format' }] },
      path,
    );
  }
});

test('an absolute path or a nested path is not a dashboard asset', () => {
  for (const path of [
    '/etc/passwd',
    '//assets/app.js',
    'assets/app.js',
    '/assets/nested/app.js',
    '/assets/',
    '/assets',
  ]) {
    assert.deepEqual(
      decodeDashboardAssetPath(path),
      { ok: false, issues: [{ path: [], code: 'invalid_format' }] },
      path,
    );
  }
});

test('a rejected dashboard asset path is reported without echoing the input', () => {
  const result = decodeDashboardAssetPath('/assets/SECRET-TRAVERSAL/../x');
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET-TRAVERSAL/);
});

test('a dashboard asset path that is not a string is rejected as invalid_type', () => {
  assert.deepEqual(decodeDashboardAssetPath(undefined), { ok: false, issues: [{ path: [], code: 'invalid_type' }] });
});

test('a WebSocket key that decodes to 16 bytes is accepted and returned unchanged', () => {
  assert.deepEqual(decodeWebSocketKey(VALID_KEY), { ok: true, value: VALID_KEY });
});

test('a WebSocket key that decodes to fewer or more than 16 bytes is rejected as invalid_format', () => {
  const short = Buffer.alloc(8, 1).toString('base64');
  const long = Buffer.alloc(32, 1).toString('base64');
  for (const key of ['', short, long, 'AAAA']) {
    assert.deepEqual(decodeWebSocketKey(key), { ok: false, issues: [{ path: [], code: 'invalid_format' }] }, key);
  }
});

test('a 24-character WebSocket key with characters outside the base64 alphabet is rejected', () => {
  // Node's base64 decoder accepts the URL-safe "-" and skips "*", so these keys decode to 16 bytes but are not base64.
  for (const key of ['AQE-AQEBAQEBAQEBAQEBAQ==', 'AQE*AQEBAQEBAQEBAQEBAQ==']) {
    assert.deepEqual(decodeWebSocketKey(key), { ok: false, issues: [{ path: [], code: 'invalid_format' }] }, key);
  }
});

test('a WebSocket key without the "==" padding is rejected as invalid_format', () => {
  for (const key of ['AQEBAQEBAQEBAQEBAQEBAQ', 'AQEBAQEBAQEBAQEBAQEBAQ=A']) {
    assert.deepEqual(decodeWebSocketKey(key), { ok: false, issues: [{ path: [], code: 'invalid_format' }] }, key);
  }
});

test('a WebSocket key with no decodable base64 content is rejected as invalid_format', () => {
  assert.deepEqual(decodeWebSocketKey('!!!!!!!!!!!!!!!!!!!!!!!!'), {
    ok: false,
    issues: [{ path: [], code: 'invalid_format' }],
  });
});

test('a WebSocket key that is not a string is rejected as invalid_type', () => {
  for (const key of [undefined, 16, ['a'], null]) {
    assert.deepEqual(decodeWebSocketKey(key), { ok: false, issues: [{ path: [], code: 'invalid_type' }] });
  }
});
