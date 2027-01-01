// Auth isolation test: a browser context that has never logged in must not see
// the console, and a valid cookie must survive a reload. Uses fresh browser
// contexts so no cookie can leak between cases.
//
//   node test/auth.mjs [consoleUrl]

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'phone-bridge', 'console.json');
const url = process.argv[2] || JSON.parse(readFileSync(STATE, 'utf8')).url;
const PUPPETEER = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules', 'puppeteer-core');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(
  (p) => {
    try {
      readFileSync(p);
      return true;
    } catch {
      return false;
    }
  },
);

const { default: puppeteer } = await import(
  new URL(`file:///${PUPPETEER.replace(/\\/g, '/')}/lib/puppeteer/puppeteer-core.js`).href
);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });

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

/** Is the console UI (not the login gate) visible? */
async function consoleVisible(page) {
  return page.evaluate(() => {
    const text = document.body.innerText;
    const hasControls = /返回/.test(text) && /桌面/.test(text);
    const hasLoginField = document.querySelector('input[type="password"], input[name="token"], #token') !== null;
    return { hasControls, hasLoginField, snippet: text.slice(0, 120).replace(/\n/g, ' | ') };
  });
}

try {
  // 1. Fresh context with a wrong token: must be gated.
  {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.goto(url.replace(/t=[^&]+/, 't=definitely-wrong'), { waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    const state = await consoleVisible(page);
    check('wrong token does not expose the console', !state.hasControls, state.snippet);
    check('wrong token leaves a way in (token field)', state.hasLoginField, state.snippet);
    await ctx.close();
  }

  // 2. Fresh context with no token at all: must be gated.
  {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.goto(url.split('?')[0], { waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
    const state = await consoleVisible(page);
    check('no token is gated', !state.hasControls, state.snippet);
    await ctx.close();
  }

  // 3. Correct token: console appears, and the token is scrubbed from the URL.
  {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 2500));
    const state = await consoleVisible(page);
    check('valid token shows the console', state.hasControls, state.snippet);
    const scrubbed = await page.evaluate(() => location.search === '' || !location.search.includes('t='));
    check('token is removed from the address bar', scrubbed, await page.evaluate(() => location.search));

    // 4. Reload keeps the session via the cookie.
    await page.reload({ waitUntil: 'networkidle2' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await consoleVisible(page);
    check('cookie keeps the console after a reload', afterReload.hasControls, afterReload.snippet);
    await ctx.close();
  }
} finally {
  await browser.close();
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
process.exit(process.exitCode ?? 0);
