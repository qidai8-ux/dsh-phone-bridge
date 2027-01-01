// Diagnose whether the client half actually reached the page.
//
// Prints the boot graph entries the page received, whether our factory ran,
// and which sidebar tab types exist. Read-only.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const PUPPETEER = join(HOME, 'profiles', 'desktop', 'node_modules', 'puppeteer-core');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => {
  try { readFileSync(p); return true; } catch { return false; }
});
const base = (process.argv[2] || 'http://127.0.0.1:3455').replace(/\/+$/, '');

const { default: puppeteer } = await import(
  new URL(`file:///${PUPPETEER.replace(/\\/g, '/')}/lib/puppeteer/puppeteer-core.js`).href
);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 950 });
  const logs = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`.slice(0, 300)));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${String(e).slice(0, 300)}`));

  await page.goto(base, { waitUntil: 'networkidle2', timeout: 45000 });
  await new Promise((r) => setTimeout(r, 5000));

  const diag = await page.evaluate(() => {
    const boot = globalThis.__DSH_BOOT__;
    const entries = boot?.entries?.map((e) => e.id) ?? [];
    const batches = boot?.batches?.map((b) => `${b.phase}:${b.entries?.length ?? 0}`) ?? [];
    return {
      hasBoot: Boolean(boot),
      entries,
      phoneEntries: entries.filter((id) => /phone/i.test(id)),
      batches,
      loaderMode: globalThis.__ModuleLoader__?.mode,
      loaderHasLoad: typeof globalThis.__ModuleLoader__?.load,
      // Any element that looks like our panel or header button.
      headerButtons: [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.textContent?.trim()?.slice(0, 20)).filter(Boolean).slice(0, 40),
      rightbar: Boolean(document.querySelector('[class*="rightbar"], [class*="right-sidebar"], [class*="rightbar"]')),
    };
  });

  console.log('=== boot graph ===');
  console.log('hasBoot:', diag.hasBoot);
  console.log('entries:', diag.entries.length);
  console.log('phone entries:', diag.phoneEntries);
  console.log('batches:', diag.batches.join(', '));
  console.log('loader mode:', diag.loaderMode, '| load:', diag.loaderHasLoad);
  console.log('rightbar element present:', diag.rightbar);
  console.log('header buttons:', diag.headerButtons.join(' | '));
  console.log('\n=== console ===');
  for (const l of logs.slice(0, 25)) console.log(l);
} finally {
  await browser.close();
}
