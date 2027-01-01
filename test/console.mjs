// Live console test: start the console server with no phone attached and probe
// every route's auth and error behaviour. No device required.
//
//   node test/console.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConsoleServer } from '../lib/console.js';
import { PhoneClient } from '../lib/device.js';
import { downscalePng, pngSize } from '../lib/png.js';

// Point the state file at a throwaway directory BEFORE the module reads it:
// otherwise running tests would rewrite the token of a live console.
const stateDir = mkdtempSync(join(tmpdir(), 'phone-console-test-'));
process.env.DSH_PHONE_BRIDGE_STATE = join(stateDir, 'console.json');

const config = {
  host: '127.0.0.1',
  port: 0, // ephemeral
  fps: 2,
  maxWidth: 540,
  accessToken: 'test-token-12345',
  serial: 'auto',
};

const log = [];
const phone = new PhoneClient(config, (m) => log.push(m));
// Pin the transport: this suite asserts the "no device" behaviour, so it must
// not depend on whether a real phone happens to be plugged into this machine.
phone.adb = async (args) => {
  if (args[0] === 'devices') return { code: 0, stdout: 'List of devices attached\n', stderr: '' };
  if (args[0] === 'exec-out') return { code: 0, stdout: Buffer.from('not a png'), stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
};
const tools = {
  version: '1.0.0',
  encodeFrame: async (raw, maxWidth) => {
    const scaled = downscalePng(raw, maxWidth);
    return { png: scaled.png, width: scaled.width, height: scaled.height };
  },
};

const server = await new ConsoleServer({ config, phone, tools, log: (m) => log.push(m) }).start();
const base = `http://127.0.0.1:${server.port}`;
const auth = { authorization: 'Bearer test-token-12345' };

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

await check('console page is served without a token (it asks for one)', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('令牌') || html.includes('token'));
});

await check('api rejects an anonymous request', async () => {
  const res = await fetch(`${base}/api/info`);
  assert.equal(res.status, 401);
});

await check('api accepts a bearer token', async () => {
  const res = await fetch(`${base}/api/info`, { headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.device.connected, false, 'no phone is attached in CI');
  assert.equal(body.version, '1.0.0');
});

await check('login sets a cookie and rejects a wrong token', async () => {
  const bad = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'nope' }),
  });
  assert.equal(bad.status, 403);
  const good = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'test-token-12345' }),
  });
  assert.equal(good.status, 200);
  const cookie = good.headers.get('set-cookie');
  assert.match(cookie, /phone_token=/);
  const viaCookie = await fetch(`${base}/api/info`, { headers: { cookie: cookie.split(';')[0] } });
  assert.equal(viaCookie.status, 200);
});

await check('input on a missing device reports NO_DEVICE, not a crash', async () => {
  const res = await fetch(`${base}/api/input`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'tap', x: 10, y: 10 }),
  });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /没有检测到手机|USB 调试/);
});

await check('unknown api path is a clean 404', async () => {
  const res = await fetch(`${base}/api/nope`, { headers: auth });
  assert.equal(res.status, 404);
});

await check('static traversal is refused', async () => {
  const res = await fetch(`${base}/..%2f..%2fpackage.json`);
  assert.ok([403, 404].includes(res.status), `status ${res.status}`);
});

await check('SSE stream opens, greets and reports state', async () => {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/stream`, { headers: auth, signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(text.includes('event: hello') && text.includes('event: state'))) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  controller.abort();
  assert.match(text, /event: hello/);
  assert.match(text, /event: state/);
});

await server.stop();
rmSync(stateDir, { recursive: true, force: true });
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
// 同样不要 process.exit()：刚关掉的服务器还有句柄在收尾。

