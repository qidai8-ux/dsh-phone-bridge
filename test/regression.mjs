// Regression checks for connection bugs fixed after DSH 0.4.0-rc.2.
// No real phone is needed: adb/phone layers are stubbed.

import assert from 'node:assert/strict';
import { PhoneClient } from '../lib/device.js';
import { createTools, runPhoneAction } from '../lib/tools.js';
import { stateHint } from '../lib/adb.js';

let passed = 0;
async function check(title, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${title}`);
  } catch (error) {
    console.error(`FAIL ${title}: ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

const basePhone = { info: { connected: true, serial: '10.0.0.5:5555', model: 'Pixel 7', android: '14', width: 1080, height: 2400 } };
const baseConfig = { serial: 'auto' };
const noop = async () => ({});

await check('phone tool schema exposes wireless pair mode and code', () => {
  const { tool } = createTools({ phone: basePhone, config: baseConfig, consoleUrl: () => '', saveImage: noop });
  assert.ok(tool.parameters.properties.mode.enum.includes('pair'), 'pair mode must be selectable');
  assert.ok(tool.parameters.properties.code, 'pairing code argument must exist');
});

await check('connect wireless reaches adb connect even when no phone is currently connected', async () => {
  const calls = [];
  const phone = {
    async pickSerial() {
      throw Object.assign(new Error('没有检测到手机'), { code: 'NO_DEVICE' });
    },
    async connect(serial, request) {
      calls.push({ serial, request });
      return basePhone.info;
    },
  };
  const result = await runPhoneAction({
    action: 'connect',
    args: { mode: 'wireless', host: '10.0.0.5:5555' },
    phone,
    config: baseConfig,
    consoleUrl: () => '',
    saveImage: noop,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.mode, 'wireless');
  assert.equal(calls[0].request.host, '10.0.0.5:5555');
  assert.match(result.text, /已通过无线连接/);
});

await check('connect pair forwards host and 6-digit code without needing a ready device', async () => {
  const calls = [];
  const phone = {
    async pickSerial() {
      throw new Error('pickSerial must not be called');
    },
    async connect(serial, request) {
      calls.push(request);
      return { paired: true, host: request.host };
    },
  };
  const result = await runPhoneAction({
    action: 'connect',
    args: { mode: 'pair', host: '10.0.0.5:37123', code: '123456' },
    phone,
    config: baseConfig,
    consoleUrl: () => '',
    saveImage: noop,
  });
  assert.deepEqual(calls[0], { mode: 'pair', host: '10.0.0.5:37123', code: '123456' });
  assert.match(result.text, /配对成功/);
});

await check('connect usb still works through the same tool path', async () => {
  const calls = [];
  const phone = {
    async pickSerial() {
      throw new Error('pickSerial must not be called');
    },
    async connect(serial, request) {
      calls.push({ serial, request });
      return basePhone.info;
    },
  };
  const result = await runPhoneAction({
    action: 'connect',
    args: { mode: 'usb' },
    phone,
    config: { serial: 'USB123' },
    consoleUrl: () => '',
    saveImage: noop,
  });
  assert.equal(calls[0].serial, 'USB123');
  assert.equal(calls[0].request.mode, 'usb');
  assert.match(result.text, /已通过 USB 连接/);
});

await check('adb cold start is normal, not an ADB_SERVER_FAILED error', async () => {
  const client = new PhoneClient({}, () => {});
  client.adb = async () => ({
    code: 0,
    stdout: '* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\nABC123\tdevice\n',
    stderr: '',
  });
  const devices = await client.listDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].state, 'device');
});

await check('genuinely failed adb daemon start is still reported as ADB_SERVER_FAILED', async () => {
  const client = new PhoneClient({}, () => {});
  client.adb = async () => ({ code: 1, stdout: '', stderr: '* failed to start daemon\nerror: cannot connect to daemon' });
  await assert.rejects(() => client.listDevices(), (error) => error.code === 'ADB_SERVER_FAILED');
});

function wirelessClient(states) {
  let poll = 0;
  const client = new PhoneClient({}, () => {});
  client.adb = async (args) => {
    if (args[0] === 'connect') return { code: 0, stdout: `connected to ${args[1]}\n`, stderr: '' };
    if (args[0] === 'devices') {
      const state = states[Math.min(poll++, states.length - 1)];
      const line = state ? `10.0.0.5:5555\t${state}\n` : '';
      return { code: 0, stdout: `List of devices attached\n${line}`, stderr: '' };
    }
    const line = args.join(' ');
    if (line.includes('wm size')) return { code: 0, stdout: 'Physical size: 1080x2400\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { client, polls: () => poll };
}

await check('wireless connect waits for offline device to become ready', async () => {
  const { client, polls } = wirelessClient(['offline', 'offline', 'device']);
  client.connectWaitMs = 2000;
  const info = await client.connect(undefined, { mode: 'wireless', host: '10.0.0.5' });
  assert.equal(info.connected, true);
  assert.equal(info.serial, '10.0.0.5:5555');
  assert.ok(polls() >= 3, 'should poll until device is ready');
});

await check('wireless connect reports unauthorized instead of pretending to connect', async () => {
  const { client } = wirelessClient(['unauthorized']);
  client.connectWaitMs = 0;
  await assert.rejects(
    () => client.connect(undefined, { mode: 'wireless', host: '10.0.0.5' }),
    (error) => error.code === 'DEVICE_NOT_READY' && /允许 USB 调试/.test(error.message),
  );
});

await check('coordinates at width/height are out of range; last pixel is valid', async () => {
  const client = new PhoneClient({}, () => {});
  client.info = async () => ({ width: 1080, height: 2400 });
  const point = await client.checkPoint('ABC123', 1079, 2399);
  assert.deepEqual(point, { x: 1079, y: 2399 });
  await assert.rejects(() => client.checkPoint('ABC123', 1080, 10), (error) => error.code === 'COORDINATE_OUT_OF_RANGE');
  await assert.rejects(() => client.checkPoint('ABC123', 10, 2400), (error) => error.code === 'COORDINATE_OUT_OF_RANGE');
});

await check('Chinese text without ADBKeyboard does not send bogus key events', async () => {
  const calls = [];
  const client = new PhoneClient({}, () => {});
  client.adb = async (args) => {
    calls.push(args);
    return { code: 0, stdout: 'Broadcast completed: result=0\n', stderr: 'Error: receiver not found' };
  };
  await assert.rejects(() => client.text('ABC123', '你好'), (error) => error.code === 'IME_REQUIRED');
  assert.ok(!calls.some((args) => args.join(' ').includes('keyevent')), 'must not type fallback key events');
});

await check('no-permissions adb state gets a permission hint', () => {
  assert.match(stateHint('no'), /权限/);
});

console.log(`\n${passed} regression checks passed`);
if (process.exitCode) process.exit(process.exitCode);
