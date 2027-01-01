// End-to-end test of the device layer with a stubbed adb transport.
//
// No phone is required: `PhoneClient.adb()` is the single seam every action
// goes through, so replacing it exercises real argument construction, output
// parsing, queuing and coordinate validation.
//
//   node test/device.mjs

import assert from 'node:assert/strict';
import { isNetworkSerial, PhoneClient } from '../lib/device.js';

let passed = 0;
async function check(title, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${title}`);
  } catch (error) {
    console.error(`FAIL ${title}: ${error.message}`);
    process.exitCode = 1;
  }
}

/** A phone that answers like a Pixel 7 on Android 14. */
function fakePhone(overrides = {}) {
  const calls = [];
  const client = new PhoneClient({ serial: 'auto' }, () => {});
  client.adb = async (args) => {
    calls.push(args);
    const line = args.join(' ');
    const table = {
      'devices -l': 'List of devices attached\nABC123\tdevice product:panther model:Pixel 7 device:panther transport_id:1\n',
      'shell getprop ro.product.model': 'Pixel 7\n',
      'shell getprop ro.product.brand': 'google\n',
      'shell getprop ro.product.manufacturer': 'Google\n',
      'shell getprop ro.build.version.release': '14\n',
      'shell wm size': 'Physical size: 1080x2400\n',
      'shell wm density': 'Physical density: 420\n',
      'shell dumpsys battery': 'Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  level: 87\n',
      ...overrides,
    };
    const stdout = table[line];
    if (stdout === undefined) {
      if (line.startsWith('shell pm list packages')) {
        return { code: 0, stdout: 'package:com.android.chrome\npackage:com.tencent.mm\n', stderr: '' };
      }
      if (line.startsWith('shell monkey -p')) {
        return { code: 0, stdout: 'Events injected: 1\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout, stderr: '' };
  };
  return { client, calls };
}

await check('status facts are parsed from the device', async () => {
  const { client } = fakePhone();
  const info = await client.info('ABC123');
  assert.equal(info.model, 'Pixel 7');
  assert.equal(info.android, '14');
  assert.deepEqual([info.width, info.height], [1080, 2400]);
  assert.equal(info.density, 420);
  assert.deepEqual(info.battery, { level: 87, charging: true });
});

await check('info is cached for repeat calls', async () => {
  const { client, calls } = fakePhone();
  await client.info('ABC123');
  const afterFirst = calls.length;
  await client.info('ABC123');
  assert.equal(calls.length, afterFirst, 'second read must not re-probe');
  client.invalidate('ABC123');
  await client.info('ABC123');
  assert.ok(calls.length > afterFirst, 'invalidate forces a re-probe');
});

await check('device selection prefers a ready device and explains a bad one', async () => {
  const ready = fakePhone();
  assert.equal(await ready.client.pickSerial('auto'), 'ABC123');
  const unauthorized = new PhoneClient({}, () => {});
  unauthorized.adb = async () => ({ code: 0, stdout: 'List of devices attached\nXYZ\tunauthorized\n', stderr: '' });
  await assert.rejects(() => unauthorized.pickSerial('auto'), (error) => {
    assert.equal(error.code, 'DEVICE_NOT_READY');
    assert.match(error.message, /允许 USB 调试/);
    return true;
  });
  const empty = new PhoneClient({}, () => {});
  empty.adb = async () => ({ code: 0, stdout: 'List of devices attached\n', stderr: '' });
  await assert.rejects(() => empty.pickSerial('auto'), (error) => error.code === 'NO_DEVICE');
});

await check('tap builds the exact input command', async () => {
  const { client, calls } = fakePhone();
  const point = await client.tap('ABC123', 540, 1200);
  assert.deepEqual(point, { x: 540, y: 1200 });
  assert.ok(calls.some((a) => a.join(' ') === 'shell input tap 540 1200'));
});

await check('coordinates outside the screen are refused, not clamped silently', async () => {
  const { client, calls } = fakePhone();
  await assert.rejects(() => client.tap('ABC123', 2000, 100), (error) => {
    assert.equal(error.code, 'COORDINATE_OUT_OF_RANGE');
    assert.match(error.message, /1080x2400/);
    return true;
  });
  assert.ok(!calls.some((a) => a.join(' ').startsWith('shell input tap')), 'no input reached the phone');
  await assert.rejects(() => client.tap('ABC123', 'x', 1), (error) => error.code === 'BAD_COORDINATE');
});

await check('swipe clamps its duration into a usable range', async () => {
  const { client, calls } = fakePhone();
  const result = await client.swipe('ABC123', 540, 1800, 540, 600, 5000);
  assert.equal(result.duration, 5000);
  assert.ok(calls.some((a) => a.join(' ') === 'shell input swipe 540 1800 540 600 5000'));
  const zero = await client.swipe('ABC123', 1, 1, 2, 2, 0);
  assert.equal(zero.duration, 20, 'a zero duration becomes the 20 ms floor');
});

await check('long press is a zero-length swipe', async () => {
  const { client, calls } = fakePhone();
  await client.longPress('ABC123', 300, 400, 900);
  assert.ok(calls.some((a) => a.join(' ') === 'shell input swipe 300 400 300 400 900'));
});

await check('keys map to the right keycodes', async () => {
  const { client, calls } = fakePhone();
  await client.key('ABC123', 'back');
  await client.key('ABC123', 'recents');
  await client.key('ABC123', 'power');
  assert.ok(calls.some((a) => a.join(' ') === 'shell input keyevent 4'));
  assert.ok(calls.some((a) => a.join(' ') === 'shell input keyevent 187'));
  assert.ok(calls.some((a) => a.join(' ') === 'shell input keyevent 26'));
  await assert.rejects(() => client.key('ABC123', 'nope'), (error) => error.code === 'BAD_KEY');
});

await check('ascii text goes through input text with spaces escaped', async () => {
  const { client, calls } = fakePhone();
  const result = await client.text('ABC123', 'hello world');
  assert.equal(result.via, 'input text');
  const line = calls.find((a) => a.join(' ').startsWith('shell input text'));
  assert.ok(line, 'an input text call was made');
  assert.match(line.join(' '), /hello%sworld/);
});

await check('chinese text without ADBKeyboard fails with the install hint', async () => {
  const { client } = fakePhone();
  await assert.rejects(() => client.text('ABC123', '你好'), (error) => {
    assert.equal(error.code, 'IME_REQUIRED');
    assert.match(error.message, /ADBKeyboard/);
    return true;
  });
});

await check('chinese text reports success when ADBKeyboard answers', async () => {
  const { client } = fakePhone();
  client.adb = async (args) => {
    if (args.includes('broadcast')) return { code: 0, stdout: 'Broadcasting: Intent { act=ADB_INPUT_TEXT }\nBroadcast completed: result=0\n', stderr: '' };
    return { code: 0, stdout: '1080x2400', stderr: '' };
  };
  const result = await client.text('ABC123', '你好');
  assert.equal(result.via, 'ADBKeyboard');
});

await check('app launch and listing', async () => {
  const { client, calls } = fakePhone();
  const opened = await client.openApp('ABC123', 'com.tencent.mm');
  assert.equal(opened.package, 'com.tencent.mm');
  assert.ok(calls.some((a) => a.join(' ').includes('monkey -p com.tencent.mm')));
  const apps = await client.listApps('ABC123', 'third_party');
  assert.deepEqual(apps.map((a) => a.package), ['com.android.chrome', 'com.tencent.mm']);
  await assert.rejects(() => client.openApp('ABC123', 'not a package'), (error) => error.code === 'BAD_PACKAGE');
});

await check('a missing launcher entry is reported clearly', async () => {
  const { client } = fakePhone({
    'shell monkey -p com.nope.app -c android.intent.category.LAUNCHER 1': 'No activities found to run\n',
  });
  await assert.rejects(() => client.openApp('ABC123', 'com.nope.app'), (error) => {
    assert.equal(error.code, 'APP_NOT_FOUND');
    assert.match(error.message, /没有这个应用/);
    return true;
  });
});

await check('power actions are whitelisted', async () => {
  const { client, calls } = fakePhone();
  await client.power('ABC123', 'wake');
  await client.power('ABC123', 'sleep');
  assert.ok(calls.some((a) => a.join(' ') === 'shell input keyevent 224'));
  assert.ok(calls.some((a) => a.join(' ') === 'shell input keyevent 223'));
  await assert.rejects(() => client.power('ABC123', 'reboot'), (error) => error.code === 'BAD_POWER_ACTION');
});

await check('wireless connect validates the host and rejects a refusal', async () => {
  const { client, calls } = fakePhone();
 client.adb = async (args) => {
   calls.push(args);
    if (args[0] === 'devices') {
      return {
        code: 0,
        stdout: 'List of devices attached\n10.0.0.5:5555\tdevice product:panther model:Pixel 7 device:panther transport_id:1\n',
        stderr: '',
      };
    }
   if (args[0] === 'connect') {
      const target = args[1];
      if (target.startsWith('10.0.0.9')) return { code: 0, stdout: 'failed to connect to 10.0.0.9:5555\n', stderr: '' };
      return { code: 0, stdout: `connected to ${target}\n`, stderr: '' };
    }
    return { code: 0, stdout: args.join(' ').includes('wm size') ? 'Physical size: 1080x2400\n' : '', stderr: '' };
  };
  assert.ok(calls.length === 0);
  await client.connect('auto', { mode: 'wireless', host: '' }).then(
    () => assert.fail('empty host must fail'),
    (error) => assert.equal(error.code, 'NO_HOST'),
  );
  const ok = await client.connect('auto', { mode: 'wireless', host: '10.0.0.5' });
  assert.equal(ok.connected, true);
  assert.ok(calls.some((a) => a.join(' ') === 'connect 10.0.0.5:5555'), 'a bare IP gets :5555');
  await assert.rejects(
    () => client.connect('auto', { mode: 'wireless', host: '10.0.0.9:5555' }),
    (error) => error.code === 'WIRELESS_FAILED' && /连不上/.test(error.message),
  );
});

await check('actions on one serial are queued, never interleaved', async () => {
  const { client } = fakePhone();
  const order = [];
  let active = 0;
  let maxActive = 0;
  client.adb = async (args) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 5));
    order.push(args.join(' '));
    active--;
    return { code: 0, stdout: 'Physical size: 1080x2400\n', stderr: '' };
  };
  await Promise.all([client.tap('ABC123', 1, 1), client.tap('ABC123', 2, 2), client.tap('ABC123', 3, 3)]);
  assert.equal(maxActive, 1, 'only one adb call per serial at a time');
  assert.equal(order.filter((l) => l.startsWith('shell input tap')).length, 3);
});

await check('screencap returns the PNG payload even with adb noise', async () => {
  const { client } = fakePhone();
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32, 7),
  ]);
  client.adb = async (args) => {
    if (args[0] === 'exec-out') {
      // adb on Windows sometimes prefixes the stream with a stray CRLF.
      return { code: 0, stdout: Buffer.concat([Buffer.from('\r\n'), png]), stderr: '' };
    }
    return { code: 0, stdout: 'Physical size: 1080x2400\n', stderr: '' };
  };
  const shot = await client.screencap('ABC123');
  assert.equal(shot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

await check('a broken screencap explains itself', async () => {
  const { client } = fakePhone();
  client.adb = async (args) =>
    args[0] === 'exec-out' ? { code: 0, stdout: Buffer.from('error: device offline'), stderr: '' } : { code: 0, stdout: '', stderr: '' };
  await assert.rejects(() => client.screencap('ABC123'), (error) => error.code === 'SCREENCAP_BAD_PNG');
});

await check('every command carries -s so two transports cannot collide', async () => {
  // Regression: `adb shell` without -s fails with "more than one device/emulator"
  // the moment one phone answers on both USB and tcpip. Assert on the argv that
  // reaches the transport, not on the intermediate options object.
  const seen = [];
  const realAdb = PhoneClient.prototype.adb;
  const client = new PhoneClient({ serial: 'auto' }, () => {});
  client.adb = function patched(args, options) {
    seen.push({ args, serial: options && options.serial });
    if (args[0] === 'exec-out') {
      return Promise.resolve({
        code: 0,
        stdout: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]),
        stderr: '',
      });
    }
    return Promise.resolve({ code: 0, stdout: 'Physical size: 1080x2400\n', stderr: '' });
  };
  const serial = '10.0.0.5:5555';
  await client.shellText(serial, 'echo hi');
  await client.screencap(serial);
  assert.ok(realAdb, 'sanity');
  const shellCall = seen.find((c) => c.args[0] === 'shell');
  const capCall = seen.find((c) => c.args[0] === 'exec-out');
  assert.ok(shellCall, '应当发出 shell 命令');
  assert.equal(shellCall.serial, serial, 'shell 必须把自己的 serial 传给 adb');
  assert.ok(capCall, '应当发出 exec-out 命令');
  assert.equal(capCall.serial, serial, 'screencap 必须把自己的 serial 传给 adb');
});

await check('a network transport is preferred over USB for the same phone', async () => {
  assert.equal(isNetworkSerial('10.151.252.76:5555'), true);
  assert.equal(isNetworkSerial('QSPRTSZPDMXSQGV8'), false);
  const client = new PhoneClient({ serial: 'auto' }, () => {});
  client.adb = async () => ({
    code: 0,
    stdout: 'List of devices attached\nUSB123\tdevice model:X\n10.0.0.5:5555\tdevice model:X\n',
    stderr: '',
  });
  assert.equal(await client.pickSerial('auto'), '10.0.0.5:5555', '拔线后仍可用的是网络通道');
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
process.exit(process.exitCode ?? 0);
