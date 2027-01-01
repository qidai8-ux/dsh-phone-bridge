// Full-stack test of the console against a fake phone: real HTTP, real SSE,
// real coordinate math — only the adb transport is replaced.
//
// This is the closest we get to "the page really drives a phone" without a
// device on the desk. A 320x640 synthetic screen is served as the frame; a tap
// at the page's CSS pixel is checked against the device-pixel command that
// reaches adb.
//
//   node test/e2e.mjs

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

import { ConsoleServer } from '../lib/console.js';
import { PhoneClient } from '../lib/device.js';
import { downscalePng, encodePng } from '../lib/png.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUPPETEER = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules', 'puppeteer-core');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
});

// ---- a synthetic 320x640 "phone" -----------------------------------------
const DEVICE_W = 320;
const DEVICE_H = 640;
const rgba = Buffer.alloc(DEVICE_W * DEVICE_H * 4);
for (let y = 0; y < DEVICE_H; y++) {
  for (let x = 0; x < DEVICE_W; x++) {
    const i = (y * DEVICE_W + x) * 4;
    rgba[i] = 26 + ((x / DEVICE_W) * 40) | 0;
    rgba[i + 1] = 30 + ((y / DEVICE_H) * 40) | 0;
    rgba[i + 2] = 40;
    rgba[i + 3] = 255;
  }
}
const FRAME_PNG = encodePng({ width: DEVICE_W, height: DEVICE_H, channels: 4, data: rgba });

const calls = [];
function fakePhone() {
  const client = new PhoneClient({ serial: 'auto' }, () => {});
  client.adb = async (args, options = {}) => {
    calls.push(args.join(' '));
    if (args[0] === 'exec-out') return { code: 0, stdout: FRAME_PNG, stderr: '' };
    const line = args.join(' ');
    const table = {
      'devices -l': 'List of devices attached\nFAKE01\tdevice product:test model:Test Phone device:test\n',
      'shell getprop ro.product.model': 'Test Phone\n',
      'shell getprop ro.product.brand': 'TestBrand\n',
      'shell getprop ro.product.manufacturer': 'TestBrand\n',
      'shell getprop ro.build.version.release': '14\n',
      'shell wm size': `Physical size: ${DEVICE_W}x${DEVICE_H}\n`,
      'shell wm density': 'Physical density: 320\n',
      'shell dumpsys battery': '  level: 64\n  USB powered: true\n',
    };
    if (table[line] !== undefined) return { code: 0, stdout: table[line], stderr: '' };
    if (line.startsWith('shell pm list packages')) {
      return { code: 0, stdout: 'package:com.example.one\npackage:com.example.two\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return client;
}

// ---- console on an ephemeral port ---------------------------------------
const stateDir = mkdtempSync(join(tmpdir(), 'phone-e2e-'));
process.env.DSH_PHONE_BRIDGE_STATE = join(stateDir, 'console.json');

const config = { host: '127.0.0.1', port: 0, fps: 5, maxWidth: 320, accessToken: 'e2e-token-abcdef', serial: 'auto' };
const phone = fakePhone();
const server = await new ConsoleServer({
  config,
  phone,
  tools: {
    version: '1.0.0',
    encodeFrame: async (raw, maxWidth) => {
      const scaled = downscalePng(raw, maxWidth);
      return { png: scaled.png, width: scaled.width, height: scaled.height };
    },
  },
  log: () => {},
}).start();

const base = `http://127.0.0.1:${server.port}`;
const url = `${base}/?t=e2e-token-abcdef`;

let passed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
    process.exitCode = 1;
  }
}

// ---- API level -----------------------------------------------------------
{
  const info = await (await fetch(`${base}/api/info`, { headers: { authorization: 'Bearer e2e-token-abcdef' } })).json();
  check('info reports the fake device', info.device?.connected === true && info.device.model === 'Test Phone', JSON.stringify(info.device));
  check('info reports the device resolution', info.device.width === DEVICE_W && info.device.height === DEVICE_H);

  const frame = await fetch(`${base}/api/frame`, { headers: { authorization: 'Bearer e2e-token-abcdef' } });
  const bytes = Buffer.from(await frame.arrayBuffer());
  check('frame endpoint returns a PNG', bytes.subarray(0, 4).toString('hex') === '89504e47', frame.headers.get('content-type'));

  const apps = await (await fetch(`${base}/api/apps`, { headers: { authorization: 'Bearer e2e-token-abcdef' } })).json();
  check('apps endpoint lists packages', apps.apps?.length === 2, JSON.stringify(apps));

  const bad = await (await fetch(`${base}/api/input`, {
    method: 'POST',
    headers: { authorization: 'Bearer e2e-token-abcdef', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'tap', x: 9999, y: 10 }),
  })).json();
  check('out-of-range tap is refused by the API', bad.ok === false && /超出屏幕/.test(bad.error), JSON.stringify(bad));
}

// ---- browser level -------------------------------------------------------
const { default: puppeteer } = await import(
  new URL(`file:///${PUPPETEER.replace(/\\/g, '/')}/lib/puppeteer/puppeteer-core.js`).href
);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 1000, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 3000));

  const state = await page.evaluate(() => {
    const img = document.querySelector('#screen');
    return {
      hasSrc: Boolean(img && img.src && img.src.startsWith('data:image/png')),
      naturalW: img?.naturalWidth ?? 0,
      naturalH: img?.naturalHeight ?? 0,
      text: document.body.innerText.slice(0, 200),
    };
  });
  check('a frame arrives over SSE and is painted', state.hasSrc, state.text);
  check('the frame has device-shaped dimensions', state.naturalW === DEVICE_W && state.naturalH === DEVICE_H, `${state.naturalW}x${state.naturalH}`);

  // Click the CENTRE of the displayed image: the device-pixel command must land
  // on the device centre, whatever CSS scaling the layout applied.
  const box = await page.evaluate(() => {
    const r = document.querySelector('#screen').getBoundingClientRect();
    const viewportH = window.innerHeight;
    // 画面可能比视口高（窄窗下宽度决定尺寸，页面可滚）；只取视口内可见的那段，
    // 否则鼠标事件落在视口外，什么都不会发生。
    const top = Math.max(r.top, 0);
    const bottom = Math.min(r.bottom, viewportH);
    return { x: r.x, top, w: r.width, h: r.height, visibleTop: top, visibleBottom: bottom, viewportH };
  });
  const cx = box.x + box.w / 2;
  const cy = (box.visibleTop + box.visibleBottom) / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 600));

  const tapCall = calls.find((c) => c.startsWith('shell input tap'));
  check('a click on the frame issues a tap', Boolean(tapCall), tapCall || calls.slice(-3).join(' ; '));
  if (tapCall) {
    // "shell input tap <x> <y>"
    const parts = tapCall.split(' ');
    const nx = Number(parts[3]);
    const ny = Number(parts[4]);
    // 期望值来自「点在画面里的相对位置」：画面可能比视口高，所以不能用设备正中，
    // 要用被点击的那个 CSS 点占整幅画面的比例去换算设备像素。
    const fracX = (cx - box.x) / box.w;
    const fracY = (cy - box.top) / box.h;
    const expectedX = fracX * DEVICE_W;
    const expectedY = fracY * DEVICE_H;
    check(
      'tap coordinates land where the user clicked',
      Math.abs(nx - expectedX) <= 4 && Math.abs(ny - expectedY) <= 4,
      `got (${nx}, ${ny}) expected (${Math.round(expectedX)}, ${Math.round(expectedY)}) — ` +
        `clicked ${(fracX * 100).toFixed(1)}%, ${(fracY * 100).toFixed(1)}% of a ${Math.round(box.w)}x${Math.round(box.h)} CSS image`,
    );
  }

  // Drag across the frame: must become a swipe, not a tap.
  calls.length = 0;
  const dragX = box.x + box.w * 0.5;
  const dragTop = box.visibleTop + (box.visibleBottom - box.visibleTop) * 0.75;
  const dragSpan = (box.visibleBottom - box.visibleTop) * 0.5;
  await page.mouse.move(dragX, dragTop);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) {
    await page.mouse.move(dragX, dragTop - (dragSpan * i) / 6);
    await new Promise((r) => setTimeout(r, 30));
  }
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 600));
  const swipeCall = calls.find((c) => c.startsWith('shell input swipe'));
  check('a drag issues a swipe', Boolean(swipeCall), calls.slice(-3).join(' ; ') || 'no command reached adb');
  if (swipeCall) {
    // "shell input swipe <x1> <y1> <x2> <y2> <ms>"
    const [, , , x1, y1, x2, y2, ms] = swipeCall.split(' ');
    check(
      'swipe moves upward on the device',
      Number(y2) < Number(y1),
      `from (${x1},${y1}) to (${x2},${y2}) in ${ms}ms`,
    );
    check('swipe duration is plausible', Number(ms) >= 20 && Number(ms) <= 2000, `${ms}ms`);
  }

  // The 返回 button must send the back keycode.
  calls.length = 0;
  await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    const back = buttons.find((b) => (b.textContent || '').trim() === '返回');
    back?.click();
  });
  await new Promise((r) => setTimeout(r, 600));
  check('the back button sends keyevent 4', calls.some((c) => c.includes('input keyevent 4')), calls.join(' ; '));

  check('no uncaught page errors during the run', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  await server.stop();
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
// 让进程自然退出：浏览器和控制台刚关闭，立刻 process.exit() 会在 Windows 上触发
// libuv 的 handle 断言。设置 exitCode 就够了。

