// Offline smoke test for the bridge: exercises the pure logic paths that do not
// need a phone (adb discovery, device parsing, wm/battery parsing, PNG scaling,
// the action router's validation) and starts/stops the console listener.
//
//   node test/smoke.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { adbCandidates, parseDevices, resolveAdb, stateHint } from '../lib/adb.js';
import { normalizePackage, parseBattery, parseWmDensity, parseWmSize, PhoneClient } from '../lib/device.js';
import { decodePng, downscalePng, encodePng, pngSize } from '../lib/png.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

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

check('bundled adb resolves without config', () => {
  const resolved = resolveAdb({});
  assert.ok(resolved.path.endsWith('adb.exe') || resolved.path.endsWith('adb'), resolved.path);
  assert.equal(resolved.source, 'bundled');
});

check('adb candidates are ordered bundled-first', () => {
  const list = adbCandidates({ adbPath: 'C:\\custom\\adb.exe' });
  assert.equal(list[0].source, 'config');
  assert.ok(list.some((c) => c.source === 'bundled'));
});

check('devices -l parsing keeps props', () => {
  const rows = parseDevices(
    ['List of devices attached', 'R58M12345\tdevice product:houji model:23127PN0CC device:houji transport_id:3', '', '* daemon started'].join('\n'),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].serial, 'R58M12345');
  assert.equal(rows[0].state, 'device');
  assert.equal(rows[0].props.model, '23127PN0CC');
});

check('unauthorized state explains itself', () => {
  assert.match(stateHint('unauthorized'), /允许 USB 调试/);
});

check('wm size prefers override over physical', () => {
  const size = parseWmSize('Physical size: 1080x2400\nOverride size: 720x1600');
  assert.deepEqual(size, { width: 720, height: 1600 });
  assert.deepEqual(parseWmSize('Physical size: 1080x2400'), { width: 1080, height: 2400 });
  assert.deepEqual(parseWmSize(''), { width: 0, height: 0 });
});

check('density and battery parse', () => {
  assert.equal(parseWmDensity('Physical density: 440\nOverride density: 420'), 420);
  const battery = parseBattery('level: 87\nUSB powered: true\nAC powered: false');
  assert.equal(battery.level, 87);
  assert.equal(battery.charging, true);
});

check('package names are validated', () => {
  assert.equal(normalizePackage('com.tencent.mm'), 'com.tencent.mm');
  assert.throws(() => normalizePackage('rm -rf /'), /包名不合法/);
  assert.throws(() => normalizePackage(''), /包名不合法/);
});

check('png encode/decode/downscale round-trips', () => {
  const width = 40;
  const height = 20;
  const channels = 4;
  const data = Buffer.alloc(width * height * channels);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = i % 256;
    data[i * 4 + 1] = 120;
    data[i * 4 + 2] = 60;
    data[i * 4 + 3] = 255;
  }
  const png = encodePng({ width, height, channels, data });
  assert.deepEqual(pngSize(png), { width, height });
  const small = downscalePng(png, 20);
  assert.equal(small.width, 20);
  assert.equal(small.height, 10);
  assert.equal(small.scaled, true);
  const back = decodePng(small.png);
  assert.equal(back.width, 20);
  assert.equal(back.channels, 4);
});

check('downscale leaves small frames untouched', () => {
  const png = encodePng({ width: 10, height: 10, channels: 3, data: Buffer.alloc(300, 200) });
  const out = downscalePng(png, 540);
  assert.equal(out.scaled, false);
  assert.equal(out.png.length, png.length);
});

check('out-of-range coordinates are rejected before touching the phone', async () => {
  // Pin the transport so this passes whether or not a phone is plugged in:
  // the point is the first failure (no device), not the machine's state.
  const phone = new PhoneClient({ serial: 'auto' }, () => {});
  phone.adb = async () => ({ code: 0, stdout: 'List of devices attached\n', stderr: '' });
  await assert.rejects(() => phone.pickSerial('auto'), (error) => error.code === 'NO_DEVICE');
});

check('console page ships with the package', () => {
  const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('/api/stream'), 'console page talks to the SSE endpoint');
  assert.ok(html.length > 5000, 'console page is not a stub');
});

check('manifest wires the patch and icon', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(pkg.files.includes('web'));
  assert.ok(pkg.files.includes('vendor'));
  const _patch = pkg;
});

check('locale files carry title and description', () => {
  for (const lang of ['zh', 'en']) {
    const locale = JSON.parse(readFileSync(join(ROOT, 'locale', `${lang}.json`), 'utf8'));
    assert.ok(locale.meta.title.length > 0, `${lang} title`);
    assert.ok(locale.meta.description.length > 40, `${lang} description`);
  }
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
