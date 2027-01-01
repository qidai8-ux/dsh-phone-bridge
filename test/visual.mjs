// Visual verification of the console page: loads the real running console in
// Chrome, drives a few interactions, and writes screenshots for review.
//
//   node test/visual.mjs [consoleUrl]
//
// Uses the puppeteer-core already installed in the DSH profile plus the local
// Chrome. It never touches the DSH GUI; it only opens the phone console URL.

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'test', 'screens');
const STATE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'phone-bridge', 'console.json');

function consoleUrl() {
  if (process.argv[2]) return process.argv[2];
  const state = JSON.parse(readFileSync(STATE, 'utf8'));
  return state.url;
}

const CHROME =
  process.env.CHROME_PATH ||
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find((p) => {
    try {
      return readFileSync(p, { flag: 'r' }) !== undefined;
    } catch {
      return false;
    }
  });

const PUPPETEER = join(
  process.env.DSH_HOME || join(homedir(), '.dsh'),
  'profiles',
  'desktop',
  'node_modules',
  'puppeteer-core',
);

const { default: puppeteer } = await import(
  new URL(`file:///${PUPPETEER.replace(/\\/g, '/')}/lib/puppeteer/puppeteer-core.js`).href
);

mkdirSync(OUT, { recursive: true });
const url = consoleUrl();
console.log('console:', url.replace(/t=[^&]+/, 't=<token>'));
console.log('chrome :', CHROME);

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const results = [];
async function shot(page, name, label) {
  const file = join(OUT, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  results.push({ name, label, file });
  console.log(`saved ${file}`);
}

try {
  // --- phone viewport (the primary target: the phone's own browser) ---------
  const phone = await browser.newPage();
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errors = [];
  phone.on('pageerror', (e) => errors.push(String(e)));
  phone.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await phone.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2500));
  await shot(phone, 'phone-empty', '手机竖屏：未连手机时的空状态');

  const body = await phone.evaluate(() => document.body.innerText);
  const hasToken = /令牌|token/i.test(body);
  const hasEnableSteps = /USB|调试|开发者/.test(body);
  console.log('phone view: tokenPrompt=', hasToken, 'usbSteps=', hasEnableSteps, 'errors=', errors.length);
  if (errors.length) console.log('page errors:', errors.slice(0, 5));

  // The console must surface the "no phone" state rather than a blank frame.
  const emptyState = await phone.evaluate(() => {
    const text = document.body.innerText;
    return {
      hasReconnect: /重连|刷新/.test(text),
      hasWireless: /无线|IP/.test(text),
      hasLog: /日志|log/i.test(text),
    };
  });
  console.log('empty state controls:', JSON.stringify(emptyState));

  // --- desktop viewport ----------------------------------------------------
  const desk = await browser.newPage();
  await desk.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await desk.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2000));
  await shot(desk, 'desktop', '桌面宽屏：左右两栏');

  // --- interaction: open the app drawer and the wireless panel -------------
  const clicked = await desk.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    const apps = buttons.find((b) => /应用/.test(b.textContent || ''));
    if (apps) {
      apps.click();
      return apps.textContent.trim();
    }
    return null;
  });
  console.log('app drawer button:', clicked);
  await new Promise((r) => setTimeout(r, 1800));
  await shot(desk, 'desktop-apps', '点击「应用」后的抽屉/面板');

  const wireless = await desk.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    const w = buttons.find((b) => /无线/.test(b.textContent || ''));
    if (w) {
      w.click();
      return w.textContent.trim();
    }
    return null;
  });
  console.log('wireless button:', wireless);
  await new Promise((r) => setTimeout(r, 1200));
  await shot(desk, 'desktop-wireless', '无线连接面板');

  // --- a wrong token must be rejected, not silently accepted ---------------
  const bad = await browser.newPage();
  const badUrl = url.replace(/t=[^&]+/, 't=wrong-token-value');
  await bad.goto(badUrl, { waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  const badText = await bad.evaluate(() => document.body.innerText);
  await shot(bad, 'bad-token', '错误令牌：应当留在登录层');
  console.log('bad token stays on login:', /令牌|token/i.test(badText), '| leaked console:', /返回|桌面/.test(badText));

  const summary = { url: url.replace(/t=[^&]+/, 't=<token>'), shots: results.length, pageErrors: errors };
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('done:', JSON.stringify(summary));
} finally {
  await browser.close();
}
