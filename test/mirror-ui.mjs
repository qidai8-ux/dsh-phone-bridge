// Live UI verification for the sidebar mirror.
//
// Opens the running DSH page, opens the mirror tab through the sidebar
// controller (or the header button), and asserts what actually renders:
// the device header, the narration line, the mirrored image, and the key row.
// Screenshots land in test/screens/ for review.
//
//   node test/mirror-ui.mjs [dshUrl]
//
// Requires: the plugin installed and enabled, a phone connected, Chrome present.

import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'screens');
mkdirSync(OUT, { recursive: true });

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const PUPPETEER = join(HOME, 'profiles', 'desktop', 'node_modules', 'puppeteer-core');
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
});

const base = (process.argv[2] || 'http://127.0.0.1:3455').replace(/\/+$/, '');
console.log('DSH:', base);

const { default: puppeteer } = await import(
  new URL(`file:///${PUPPETEER.replace(/\\/g, '/')}/lib/puppeteer/puppeteer-core.js`).href
);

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

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 950, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });

  await page.goto(base, { waitUntil: 'networkidle2', timeout: 45000 });
  await new Promise((r) => setTimeout(r, 4000));

  check('the DSH page loads', await page.evaluate(() => document.body.childElementCount > 0));

  // Slot registration happens on the client; the sidebar pill is the signal
  // that our tab type is live. Try the controller first, then the button.
  const opened = await page.evaluate(async () => {
    const findCtx = () => {
      // The client runtime keeps the root context reachable from the DOM in
      // some builds; otherwise we fall back to clicking the header button.
      return globalThis.__DSH_CTX__ || globalThis.__dshCtx || null;
    };
    const ctx = findCtx();
    if (ctx?.sidebarRight?.openTab) {
      try {
        ctx.sidebarRight.openTab('phone-bridge-mirror');
        return 'controller';
      } catch (e) {
        return `controller-failed: ${e.message}`;
      }
    }
    const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '') === '打开手机镜像面板');
    if (btn) {
      btn.click();
      return 'button';
    }
    return 'none';
  });
  console.log('open path:', opened);
  await new Promise((r) => setTimeout(r, 3000));

  const rendered = await page.evaluate(() => {
    const panel = document.querySelector('[data-phone-panel]');
    const img = panel?.querySelector('img');
    return {
      panel: Boolean(panel),
      text: panel?.innerText?.slice(0, 400) ?? '',
      hasImg: Boolean(img && img.src.startsWith('data:image/png')),
      imgW: img?.naturalWidth ?? 0,
      imgH: img?.naturalHeight ?? 0,
      buttons: panel ? [...panel.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
      status: panel?.querySelector('[role="status"]')?.innerText ?? '',
    };
  });

  check('the mirror panel renders in the right sidebar', rendered.panel, opened);
  if (rendered.panel) {
    check('the narration line is present and non-empty', Boolean(rendered.status), rendered.status);
    check('the mirror shows a live image', rendered.hasImg, `${rendered.imgW}x${rendered.imgH}`);
    check('the key row is rendered', rendered.buttons.includes('返回') && rendered.buttons.includes('桌面'), rendered.buttons.join(','));
    check('the header reports the device', /已连接|未连接/.test(rendered.text), rendered.text.slice(0, 80));
    console.log('--- panel text ---\n' + rendered.text);
  }

  await page.screenshot({ path: join(OUT, 'mirror-panel.png') });
  console.log('saved', join(OUT, 'mirror-panel.png'));

  // Driving the mirror: click its centre and confirm the API saw a tap.
  if (rendered.panel && rendered.hasImg) {
    const box = await page.evaluate(() => {
      const img = document.querySelector('[data-phone-panel] img');
      if (!img) return null;
      const r = img.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    if (box) {
      const before = await page.evaluate(() => document.querySelector('[role="status"]')?.innerText ?? '');
      await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
      await page.mouse.down();
      await page.mouse.up();
      await new Promise((r) => setTimeout(r, 2200));
      const after = await page.evaluate(() => document.querySelector('[role="status"]')?.innerText ?? '');
      check('clicking the mirror narrates the tap', /点击/.test(after) && after !== before, after);
      await page.screenshot({ path: join(OUT, 'mirror-after-tap.png') });
    }
  }

  const fatal = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
  check('no client-side errors from the panel', fatal.length === 0, fatal.slice(0, 3).join(' | '));
  if (fatal.length > 0) console.log('errors:', fatal.slice(0, 6));
} finally {
  await browser.close();
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
