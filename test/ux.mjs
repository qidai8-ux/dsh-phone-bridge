// Regression tests for the UX review findings. Each case names the defect it
// pins down, so a future change that reintroduces one fails loudly.
//
//   node test/ux.mjs

import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConsoleServer } from '../lib/console.js';
import { PhoneClient } from '../lib/device.js';
import { encodePng, downscalePng } from '../lib/png.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = readFileSync(join(HERE, '..', 'web', 'index.html'), 'utf8');

const stateDir = mkdtempSync(join(tmpdir(), 'phone-ux-'));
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

// --- #1 反馈：手机上日志看不见，必须有常驻反馈条 -------------------------
check('#1 a status line exists inside the stage, above the controls', () => {
  assert.match(PAGE, /id="statusLine"[^>]*role="status"[^>]*aria-live="polite"/);
  const stage = PAGE.slice(PAGE.indexOf('class="stage-wrap"'), PAGE.indexOf('<!-- 右栏'));
  assert.ok(stage.includes('id="statusLine"'), '状态条必须在画面卡片里，而不是右栏');
});

check('#1 warn/err messages are pushed to the status line, not only the log', () => {
  const logBody = PAGE.slice(PAGE.indexOf('function log('), PAGE.indexOf('// ===== 1b'));
  assert.match(logBody, /if \(level !== 'info'\) showStatus\(level, text\)/);
});

// --- #2 坐标：拿不到设备尺寸时不许退回帧尺寸 ----------------------------
check('#2 deviceSize never falls back to the downscaled frame size', () => {
  const fn = PAGE.slice(PAGE.indexOf('function deviceSize('), PAGE.indexOf('function mapPoint('));
  assert.ok(!/return \{ w: f\.w, h: f\.h \}/.test(fn), '不得把帧尺寸当作设备尺寸');
  assert.match(fn, /rotated/, '旋转后应交换宽高');
});

check('#2 a frame arriving without device info triggers an info reload', () => {
  const fn = PAGE.slice(PAGE.indexOf('function applyFrame('), PAGE.indexOf('function setPaused('));
  assert.match(fn, /if \(!state\.device \|\| !state\.device\.width\) loadInfo\(\)/);
});

// --- #3 断线：冻结帧必须收起 -------------------------------------------
check('#3 disconnecting clears the frozen frame', () => {
  const fn = PAGE.slice(PAGE.indexOf('function applyDeviceState('), PAGE.indexOf('async function loadInfo('));
  assert.match(fn, /el\.screen\.removeAttribute\('src'\)/, '断线后必须清掉画面');
});

check('#3 paintConn no longer fights the paused overlay', () => {
  const fn = PAGE.slice(PAGE.indexOf('function paintConn('), PAGE.indexOf('function renderFps('));
  assert.ok(!/el\.paused\.classList/.test(fn), 'paintConn 不应操作 #paused，否则遮罩每 15 秒闪一次');
});

// --- #4 截图下载：必须走 fetch 才能报告失败 -----------------------------
check('#4 screenshot download reports failures instead of dying silently', () => {
  assert.ok(!/<a[^>]+href="\/api\/frame\?download=1"/.test(PAGE), '不要用裸 <a download>');
  assert.match(PAGE, /btnShot\.addEventListener\('click'/);
  const start = PAGE.indexOf('el.btnShot.addEventListener');
  const handler = PAGE.slice(start, PAGE.indexOf("el.btnUsb.addEventListener", start));
  assert.ok(handler.length > 200, '找不到截图下载的处理函数');
  assert.match(handler, /fetch\('\/api\/frame\?download=1'/);
  assert.match(handler, /showStatus\('ok'/, '成功要有反馈');
});

// --- #5 无线连接：超时与配对 ------------------------------------------
check('#5 wireless failure after a timeout is explained, not reported as "(空)"', () => {
  const src = readFileSync(join(HERE, '..', 'lib', 'device.js'), 'utf8');
  const fn = src.slice(src.indexOf("if (mode === 'wireless')"), src.indexOf("if (mode === 'pair')"));
  assert.match(fn, /timeoutMs: 30000/, 'win32 上 adb 要 20 秒才失败，超时不能设 15 秒');
  assert.match(fn, /result\.timedOut/, '超时要单独给出原因');
  assert.match(fn, /adb pair|配对码/, '要提到 Android 11+ 的配对路径');
});

check('#5 pairing is supported end to end', () => {
  const src = readFileSync(join(HERE, '..', 'lib', 'device.js'), 'utf8');
  assert.match(src, /mode === 'pair'/);
  assert.match(src, /\['pair', host, code\]/);
  assert.match(PAGE, /id="pairHost"/);
  assert.match(PAGE, /id="btnPair"/);
});

// --- #6 令牌：登录失败不能抹掉地址栏里的令牌 ---------------------------
check('#6 the token is only stripped from the URL after a successful login', () => {
  const boot = PAGE.slice(PAGE.indexOf('(async function boot()'));
  const replaceIdx = boot.indexOf('history.replaceState');
  const okIdx = boot.indexOf('if (ok) {');
  assert.ok(okIdx >= 0 && replaceIdx > okIdx, 'replaceState 必须在 if (ok) 分支内');
});

// --- #7/#8 手机端可用性 ------------------------------------------------
check('#7 the page no longer forbids zooming', () => {
  assert.ok(!/user-scalable=no/.test(PAGE), '去掉 user-scalable=no，否则点不中就没办法放大');
});

check('#7 the image is not clamped to a narrow band on phones', () => {
  const media = PAGE.slice(PAGE.indexOf('@media (max-width:919px)'), PAGE.indexOf('@media (max-height:520px)'));
  assert.ok(!/max-height:58vh/.test(media), '58vh 会把 48dp 按钮缩到 10 CSS px 以下');
});

check('#8 there is a lock to stop mis-taps from stealing page scroll', () => {
  assert.match(PAGE, /id="btnLock"/);
  assert.match(PAGE, /if \(state\.locked\) return;/, '锁定时手势不能发给手机');
});

check('#8 the console keeps the screen awake while connected', () => {
  assert.match(PAGE, /navigator\.wakeLock\.request\('screen'\)/);
  assert.match(PAGE, /if \(ok\) requestWakeLock\(\); else releaseWakeLock\(\)/);
});

// --- #11 桌面布局 ------------------------------------------------------
check('#9/#11 the stage has real height on desktop', () => {
  assert.match(PAGE, /min-height:min\(74vh, ?720px\)/, '空状态时画面卡片不该只有 240px 高');
});

// --- 诊断：#TEMP 不可写时不能报成「没检测到手机」 --------------------
{
  const client = new PhoneClient({ serial: 'auto' }, () => {});
  client.adb = async () => ({
    code: 1,
    stdout: '',
    stderr:
      '11-15 19:47:18.438 10824 16552 F adb     : main.cpp:54 cannot open C:\\Users\\X\\AppData\\Local\\Temp\\adb.log: Permission denied\n' +
      'could not read ok from ADB Server\n* failed to start daemon\nerror: cannot connect to daemon',
  });
  let caught;
  try {
    await client.listDevices();
  } catch (error) {
    caught = error;
  }
  check('#diag daemon failures get their own error code', () => {
    assert.ok(caught, '应当抛错');
    assert.equal(caught.code, 'ADB_SERVER_FAILED');
    assert.match(caught.message, /adb 后台服务启动失败/);
    assert.match(caught.message, /TEMP|临时目录/, '要提示 TEMP 可能是原因');
    assert.ok(!/没有检测到手机/.test(caught.message), '不能误报成没插手机');
  });
}

{
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TEMP = 'Z:\\definitely\\not\\writable';
  process.env.TMP = process.env.TEMP;
  const probe = new PhoneClient({}, () => {});
  check('#diag adb gets a fallback TEMP when the inherited one is broken', () => {
    assert.ok(probe.adbEnv, '应当给出替代 TEMP');
    assert.ok(!String(probe.adbEnv.TEMP).startsWith('Z:'), '不能用坏路径');
  });
  process.env.TEMP = saved.TEMP;
  process.env.TMP = saved.TMP;
}

// --- live server: generated assets and pair/connect shapes --------------
const PNG = encodePng({
  width: 16,
  height: 32,
  channels: 3,
  data: Buffer.alloc(16 * 32 * 3, 90),
});
const phone = new PhoneClient({ serial: 'auto' }, () => {});
phone.adb = async (args) => {
  if (args[0] === 'exec-out') return { code: 0, stdout: PNG, stderr: '' };
  if (args[0] === 'pair') return { code: 0, stdout: args[2] === '123456' ? 'Successfully paired to 10.0.0.5:37123\n' : 'Failed: wrong password\n', stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
};

const server = await new ConsoleServer({
  config: { host: '127.0.0.1', port: 0, fps: 2, maxWidth: 540, accessToken: 'ux-token-123456' },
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
const auth = { authorization: 'Bearer ux-token-123456' };

try {
  for (const [path, type] of [
    ['/favicon.ico', 'image/svg+xml'],
    ['/favicon.svg', 'image/svg+xml'],
    ['/apple-touch-icon.png', 'image/png'],
    ['/manifest.webmanifest', 'application/manifest+json'],
    ['/robots.txt', 'text/plain'],
  ]) {
    const res = await fetch(base + path);
    check(`static asset ${path} is served (no browser 404 noise)`, () => {
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', new RegExp(type.replace('+', '\\+')));
    });
  }

  const manifest = await (await fetch(base + '/manifest.webmanifest')).json();
  check('the web app manifest points at real icons', () => {
    assert.ok(manifest.icons.some((i) => i.src === '/apple-touch-icon.png'));
    assert.equal(manifest.display, 'standalone');
  });

  const badPair = await fetch(base + '/api/connect', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'pair', host: '10.0.0.5:37123', code: '000000' }),
  });
  const badBody = await badPair.json();
  check('a wrong pairing code is reported clearly', () => {
    assert.equal(badBody.ok, false);
    assert.match(badBody.error, /配对失败|wrong password/);
  });

  const okPair = await (await fetch(base + '/api/connect', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'pair', host: '10.0.0.5:37123', code: '123456' }),
  })).json();
  check('a successful pairing reports paired, not a device payload', () => {
    assert.equal(okPair.ok, true);
    assert.equal(okPair.paired, true);
    assert.equal(okPair.device, undefined);
  });

  // 注意：check() 是同步断言器，异步体必须先 await 再断言，不能直接传 async 函数。
  const malformed = await fetch(base + '/api/connect', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'pair', host: '10.0.0.5:37123', code: 'abc' }),
  });
  const malformedBody = await malformed.json();
  check('a malformed pairing code is rejected before running adb', () => {
    assert.equal(malformedBody.ok, false);
    assert.match(malformedBody.error, /6 位数字/);
  });
} finally {
  await server.stop();
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
// 不要显式 process.exit()：这个套件起过 HTTP 服务，stop() 之后仍有句柄在收尾，
// 立刻退出会触发 libuv 断言（0xC0000409）。设置 exitCode 让进程自己退。

