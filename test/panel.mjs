// Sidebar mirror + activity narration: the 1.1.0 features.
//
// Covers the parts that can be checked without a browser:
//  - describeAction wording (what the panel narrates),
//  - ActivityLog begin/end/note bookkeeping and its bounded snapshot,
//  - the /phone-bridge/* routes over real HTTP against a fake phone,
//  - the client module's registration contract (tab type + slot keys),
//  - the manifest's dsh.client section.
//
//   node test/panel.mjs

import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

import { ActivityLog, describeAction } from '../lib/activity.js';
import { BridgeRoutes } from '../lib/bridge.js';
import { PhoneClient } from '../lib/device.js';
import { encodePng } from '../lib/png.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const stateDir = mkdtempSync(join(tmpdir(), 'phone-panel-'));
process.env.DSH_PHONE_BRIDGE_STATE = join(stateDir, 'console.json');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

// ---- describeAction: what a person reads in the panel ---------------------

check('actions are narrated with their real arguments', () => {
  assert.equal(describeAction('tap', { x: 540, y: 1200 }), '点击 (540, 1200)');
  assert.equal(describeAction('swipe', { x: 1, y: 2, x2: 3, y2: 4 }), '滑动 (1, 2) → (3, 4)');
  assert.equal(describeAction('long_press', { x: 9, y: 8 }), '长按 (9, 8)');
  assert.equal(describeAction('key', { key: 'back' }), '按键 返回');
  assert.equal(describeAction('key', { key: 'volume_up' }), '按键 音量+');
  assert.equal(describeAction('text', { text: 'hello' }), '输入「hello」');
  assert.equal(describeAction('open_app', { package: 'com.tencent.mm' }), '打开应用 com.tencent.mm');
  assert.equal(describeAction('shell', { cmd: 'getprop ro.product.model' }), '执行命令 getprop ro.product.model');
  assert.equal(describeAction('status', {}), '读取设备状态');
});

check('long text and long commands are truncated for the narrow panel', () => {
  const long = '这是一段很长的输入内容超过十六个字符了';
  const narrated = describeAction('text', { text: long });
  assert.ok(narrated.length < long.length + 6, narrated);
  assert.ok(narrated.includes('…'), narrated);
  const cmd = 'a'.repeat(60);
  assert.ok(describeAction('shell', { cmd }).includes('…'));
});

check('an unknown action still reads like a label', () => {
  assert.equal(describeAction('frobnicate', {}), 'frobnicate');
});

// ---- ActivityLog ---------------------------------------------------------

check('a running action is exposed as current, then settles into history', () => {
  const log = new ActivityLog();
  const id = log.begin('tap', { x: 1, y: 2 });
  const during = log.snapshot();
  assert.equal(during.current.text, '点击 (1, 2)');
  assert.equal(during.events.length, 0);
  log.end(id, true, '已轻点');
  const after = log.snapshot();
  assert.equal(after.current, null);
  assert.equal(after.events.length, 1);
  assert.equal(after.events[0].ok, true);
  assert.equal(after.events[0].detail, '已轻点');
  assert.equal(after.last.text, '点击 (1, 2)');
});

check('a failed action is recorded as failed and keeps its reason', () => {
  const log = new ActivityLog();
  const id = log.begin('open_app', { package: 'com.nope' });
  log.end(id, false, '打不开：没有这个应用');
  const snap = log.snapshot();
  assert.equal(snap.events[0].ok, false);
  assert.match(snap.events[0].detail, /没有这个应用/);
});

check('history is bounded so a long run cannot grow without limit', () => {
  const log = new ActivityLog();
  for (let i = 0; i < 200; i++) {
    const id = log.begin('tap', { x: i, y: i });
    log.end(id, true);
  }
  const snap = log.snapshot();
  assert.ok(snap.events.length <= 20, `snapshot carries ${snap.events.length}`);
  assert.equal(log.events.length, 60, 'internal ring holds 60');
  assert.equal(snap.last.text, '点击 (199, 199)');
});

check('an out-of-order end is ignored instead of corrupting the current action', () => {
  const log = new ActivityLog();
  const first = log.begin('tap', { x: 1, y: 1 });
  const second = log.begin('tap', { x: 2, y: 2 });
  log.end(first, true); // stale id
  const snap = log.snapshot();
  assert.equal(snap.current.text, '点击 (2, 2)', 'the newer action is still running');
  assert.equal(snap.events.length, 0);
  log.end(second, true);
  assert.equal(log.snapshot().events.length, 1);
});

check('notes and connection changes are recorded and published', () => {
  const log = new ActivityLog();
  const seen = [];
  const off = log.subscribe((snap) => seen.push(snap));
  log.note('控制台已启动');
  log.setConnection(true, undefined, '10.0.0.5:5555');
  assert.ok(seen.length >= 2, 'subscribers see changes');
  const snap = log.snapshot();
  assert.equal(snap.connected, true);
  assert.equal(snap.serial, '10.0.0.5:5555');
  assert.ok(snap.events.some((e) => e.text === '控制台已启动'));
  off();
});

check('an unchanged connection state does not spam subscribers', () => {
  const log = new ActivityLog();
  let calls = 0;
  log.subscribe(() => calls++);
  log.setConnection(true, undefined, 'x');
  const after = calls;
  log.setConnection(true, undefined, 'x');
  assert.equal(calls, after, 'identical state is a no-op');
});

// ---- client module contract ---------------------------------------------

const CLIENT = readFileSync(join(ROOT, 'client.js'), 'utf8').replace(/\r\n/g, '\n');

check('the client registers a tab type before its body', () => {
  assert.match(CLIENT, /sidebarRightTabs\.register\(/);
  assert.match(CLIENT, /kind:\s*TAB_KIND/);
  assert.match(CLIENT, /id:\s*TYPE_ID/);
  // The body and title must be keyed by the SAME id the type registered.
  assert.match(CLIENT, /name:\s*'sidebar\.right\.pane\.tab',\s*key:\s*TYPE_ID/);
  assert.match(CLIENT, /name:\s*'sidebar\.right\.pane\.tab\.title',\s*key:\s*TYPE_ID/);
});

check('the tab is opened through the captured sidebar controller', () => {
  // The open button reads the CTX captured in apply(), synchronously on click.
  assert.match(CLIENT, /CTX = ctx/);
  assert.match(CLIENT, /CTX\.sidebarRight/);
  assert.match(CLIENT, /openTab\(TAB_KIND\)/);
});

check('the panel never hardcodes colors outside the theme tokens', () => {
  // Literal hex colors are for artwork only; a themed panel uses tokens.
  const styleBlock = CLIENT.slice(CLIENT.indexOf('const S = {'), CLIENT.indexOf('function usePhoneStream'));
  const hex = styleBlock.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  assert.equal(hex.length, 0, `hardcoded colors: ${hex.join(', ')}`);
  assert.ok((styleBlock.match(/--dsw-alias-/g) ?? []).length > 10, 'uses theme tokens');
});

check('the panel computes coordinates from device pixels, not the scaled frame', () => {
  const fn = CLIENT.slice(CLIENT.indexOf('const toDevice'), CLIENT.indexOf('const send ='));
  assert.match(fn, /deviceSize\.w \/ rect\.width/);
  // Guard: falling back to frame dimensions would silently tap at half offset.
  assert.ok(!/frame\.w \/ rect\.width/.test(fn), 'must not use frame size for coordinates');
});

check('the panel surfaces a stale mirror instead of a frozen picture', () => {
  assert.match(CLIENT, /setStale\(/);
  assert.match(CLIENT, /画面已暂停/);
});

check('the narration line is an accessible live region', () => {
  assert.match(CLIENT, /role:\s*'status'/);
  assert.match(CLIENT, /'aria-live':\s*'polite'/);
  assert.match(CLIENT, /正在\$\{current\.text\}…/);
});

check('the client module is syntactically valid JavaScript', () => {
  // load() wrapper is not executable here; parse the factory body instead.
  const body = CLIENT.slice(CLIENT.indexOf('factory(require) {') + 'factory(require) {'.length);
  const trimmed = body.slice(0, body.lastIndexOf('},\n});'));
  assert.doesNotThrow(() => new Function('require', trimmed));
});

// ---- manifest -----------------------------------------------------------

check('the manifest declares the client half and ships it', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'));
  assert.ok(pkg.exports['./client'], 'exports ./client');
  assert.ok(pkg.files.includes('client.js'), 'client.js is packaged');
  assert.ok(pkg.files.includes('lib'));
});

check('the manifest exports ./package.json so the scanner can locate it', () => {
  // client-modules resolves `<pkg>/package.json` through the package's own
  // exports map. Without this subpath the whole client half 404s and the
  // sidebar tab silently never appears.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./package.json'], './package.json');
});

check('dsh.client.inject lists the modules service the loader needs', () => {
  // Better-sidebar, which also contributes a right-sidebar tab, injects these.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  for (const dep of [
    '@deepseek-ai/dsh-client-modules',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-sidebar-right',
  ]) {
    assert.ok(pkg.dsh.client.inject.includes(dep), `missing inject entry ${dep}`);
  }
});

check('the client bundle path resolves from the installed package', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const rel = pkg.exports['./client'];
  const full = join(ROOT, rel);
  assert.ok(readFileSync(full, 'utf8').includes('__ModuleLoader__.load'), 'bundle uses the loader');
});

// ---- routes over real HTTP ---------------------------------------------

const FRAME = encodePng({ width: 32, height: 64, channels: 3, data: Buffer.alloc(32 * 64 * 3, 120) });
const actionCalls = [];

function fakePhone() {
  const client = new PhoneClient({ serial: 'auto' }, () => {});
  client.adb = async (args) => {
    actionCalls.push(args.join(' '));
    if (args[0] === 'exec-out') return { code: 0, stdout: FRAME, stderr: '' };
    const line = args.join(' ');
    const table = {
      'devices -l': 'List of devices attached\nPANEL01\tdevice model:TestPhone\n',
      'shell getprop ro.product.model': 'TestPhone\n',
      'shell getprop ro.product.brand': 'TestBrand\n',
      'shell getprop ro.product.manufacturer': 'TestBrand\n',
      'shell getprop ro.build.version.release': '14\n',
      'shell wm size': 'Physical size: 1080x2400\n',
      'shell wm density': 'Physical density: 420\n',
      'shell dumpsys battery': '  level: 77\n  USB powered: true\n',
    };
    return { code: 0, stdout: table[line] ?? '', stderr: '' };
  };
  return client;
}

const activity = new ActivityLog();
const consoleState = {
  summary: () => ({ running: true, url: 'http://10.0.0.2:47800/?t=abc', port: 47800 }),
};
const bridge = new BridgeRoutes({
  phone: fakePhone(),
  config: { serial: 'auto', panelFps: 1, panelWidth: 240 },
  activity,
  consoleState,
  log: () => {},
});

// Minimal webServer stub that records exact routes.
const routes = new Map();
const webServer = {
  register(route) {
    routes.set(route.path, route.handler);
    return () => routes.delete(route.path);
  },
};
const fakeCtx = { webServer, inject: undefined, get: () => undefined };
bridge.register(fakeCtx);

check('the bridge registers its five same-origin routes', () => {
  assert.deepEqual(
    [...routes.keys()].sort(),
    ['/phone-bridge/frame', '/phone-bridge/input', '/phone-bridge/open', '/phone-bridge/state', '/phone-bridge/stream'],
  );
});

// Drive the handlers through a real listener so request plumbing is exercised.
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const handler = routes.get(path);
  if (!handler) {
    res.writeHead(404).end();
    return;
  }
  Promise.resolve(handler(req, res)).catch((e) => {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(e));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const stateRes = await fetch(`${base}/phone-bridge/state`);
  const stateBody = await stateRes.json();
  check('GET /state reports device, activity and console together', () => {
    assert.equal(stateRes.status, 200);
    assert.equal(stateBody.ok, true);
    assert.equal(stateBody.device.connected, true);
    assert.equal(stateBody.device.model, 'TestPhone');
    assert.equal(stateBody.device.width, 1080);
    assert.ok(Array.isArray(stateBody.events));
    assert.equal(stateBody.console.running, true);
    assert.match(stateBody.console.url, /47800/);
  });

  const frameRes = await fetch(`${base}/phone-bridge/frame`);
  const frameBytes = Buffer.from(await frameRes.arrayBuffer());
  check('GET /frame returns a PNG at panel scale', () => {
    assert.equal(frameRes.status, 200);
    assert.match(frameRes.headers.get('content-type'), /image\/png/);
    assert.equal(frameBytes.subarray(0, 4).toString('hex'), '89504e47');
    // Downscaled from 32 wide: still a valid small PNG, never the raw bytes.
    assert.ok(frameBytes.length > 0);
  });

  const fullRes = await fetch(`${base}/phone-bridge/frame?full=1`);
  const fullBytes = Buffer.from(await fullRes.arrayBuffer());
  check('GET /frame?full=1 serves the native-size capture', () => {
    assert.equal(fullBytes.length, FRAME.length, 'full frame is the raw capture');
  });

  actionCalls.length = 0;
  const tapRes = await fetch(`${base}/phone-bridge/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'tap', x: 540, y: 1200 }),
  });
  const tapBody = await tapRes.json();
  check('POST /input performs the action and narrates it', () => {
    assert.equal(tapBody.ok, true);
    assert.ok(actionCalls.some((c) => c === 'shell input tap 540 1200'), actionCalls.join(' ; '));
    const last = activity.snapshot().last;
    assert.equal(last.text, '点击 (540, 1200)');
    assert.equal(last.ok, true);
  });

  const badRes = await fetch(`${base}/phone-bridge/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'tap', x: 99999, y: 1 }),
  });
  const badBody = await badRes.json();
  check('a rejected action is narrated as a failure', () => {
    assert.equal(badBody.ok, false);
    assert.match(badBody.error, /超出屏幕/);
    const last = activity.snapshot().last;
    assert.equal(last.ok, false);
    assert.match(last.text, /点击 \(99999, 1\)/);
  });

  const keyRes = await fetch(`${base}/phone-bridge/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'key', key: 'back' }),
  });
  check('key presses work from the panel', async () => {
    assert.equal((await keyRes.json()).ok, true);
    assert.ok(actionCalls.some((c) => c.includes('input keyevent 4')));
    assert.equal(activity.snapshot().last.text, '按键 返回');
  });

  const unknownRes = await fetch(`${base}/phone-bridge/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'reboot_now' }),
  });
  check('an unsupported panel action is refused, not silently ignored', async () => {
    const body = await unknownRes.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /面板不支持|不支持/);
  });

  const openRes = await fetch(`${base}/phone-bridge/open`);
  check('GET /open reports the console address', async () => {
    const body = await openRes.json();
    assert.equal(body.ok, true);
    assert.match(body.url, /47800/);
  });

  // SSE: greeting, state and a frame must all arrive.
  const controller = new AbortController();
  const streamRes = await fetch(`${base}/phone-bridge/stream`, { signal: controller.signal });
  check('GET /stream is an event stream', () => {
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type'), /text\/event-stream/);
  });
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !(text.includes('event: hello') && text.includes('event: state') && text.includes('event: frame'))) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  controller.abort();
  check('the stream greets, reports state and pushes frames', () => {
    assert.match(text, /event: hello/);
    assert.match(text, /event: state/);
    assert.match(text, /event: frame/);
    const frameLine = text.split('\n').find((l) => l.startsWith('data: ') && l.includes('"png"'));
    assert.ok(frameLine, 'a frame payload is present');
    const payload = JSON.parse(frameLine.slice(6));
    assert.ok(payload.w > 0 && payload.h > 0);
    assert.ok(payload.png.length > 100, 'base64 png is non-trivial');
  });

  // `close` on the server side arrives a tick after the client aborts.
  await new Promise((resolve) => setTimeout(resolve, 300));
  check('the stream stops pumping once the panel disconnects', () => {
    assert.equal(bridge.clients.size, 0, `still holding ${bridge.clients.size} client(s)`);
  });
} finally {
  bridge.stopPump();
  await new Promise((resolve) => server.close(resolve));
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
