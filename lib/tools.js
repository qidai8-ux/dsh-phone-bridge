// Model-facing tools. Kept deliberately few: one workhorse (`phone`) plus a
// screen reader, so the schema cost per request stays low.
//
// The `phone` tool covers every action in one flat argument bag, mirroring how
// the desktop computer-use tool works; `phone_screen` exists separately because
// it returns an image attachment rather than text.

import { pngSize } from './png.js';

export const TOOL_NAMES = ['phone', 'phone_screen'];

const actionEnum = [
  'status',
  'screenshot',
  'tap',
  'swipe',
  'long_press',
  'key',
  'text',
  'open_app',
  'stop_app',
  'list_apps',
  'wake',
  'sleep',
  'connect',
  'shell',
  'console_url',
];

const keyEnum = [
  'back',
  'home',
  'recents',
  'power',
  'volume_up',
  'volume_down',
  'enter',
  'delete',
  'wakeup',
  'sleep',
  'menu',
  'notification',
  'camera',
  'search',
  'tab',
];

const coordinate = {
  type: 'integer',
  description: '设备像素坐标，取自 phone_screen 截图；不是 CSS 像素。',
};

const actionProperty = {
  type: 'string',
  enum: actionEnum,
  description:
    '要做什么。status=设备与连接状态；screenshot=截一张图（同 phone_screen）；tap/swipe/long_press=触摸；key=系统按键；text=输入文字；open_app/stop_app/list_apps=应用；wake/sleep=点亮或熄灭屏幕；connect=切换 USB/无线连接；shell=在手机上执行一条 shell 命令；console_url=拿浏览器控制台地址。',
};

function buildProperties() {
  return {
    action: actionProperty,
    x: { ...coordinate, description: '起点 X（tap/swipe/long_press）。' },
    y: { ...coordinate, description: '起点 Y（tap/swipe/long_press）。' },
    x2: { ...coordinate, description: '终点 X（swipe）。' },
    y2: { ...coordinate, description: '终点 Y（swipe）。' },
    duration: {
      type: 'integer',
      description: '动作时长毫秒：swipe 默认 300，long_press 默认 800。',
    },
    key: { type: 'string', enum: keyEnum, description: 'key 动作要按的键。' },
    text: { type: 'string', description: 'text 动作要输入的文字。含中文时手机需装 ADBKeyboard。' },
    package: { type: 'string', description: '应用包名，如 com.tencent.mm（open_app/stop_app）。' },
    kind: {
      type: 'string',
      enum: ['third_party', 'system', 'all'],
      description: 'list_apps 的范围，默认 third_party。',
    },
    mode: {
      type: 'string',
      enum: ['usb', 'wireless', 'pair'],
      description: 'connect 的方式：usb（默认，重新激活 USB）/ wireless（无线连接）/ pair（Android 11+ 无线调试配对）。',
    },
    host: {
      type: 'string',
      description: 'connect 且 mode=wireless 时手机的 IP:端口，如 192.168.1.20:5555；mode=pair 时填 IP:配对端口。',
    },
    code: { type: 'string', description: 'connect 且 mode=pair 时手机「无线调试」屏幕上显示的 6 位配对码。' },
    cmd: { type: 'string', description: 'shell 动作要执行的命令（直接交给 adb shell，请自担风险）。' },
    serial: { type: 'string', description: '多台设备时指定序列号；省略用配置里的默认设备。' },
    quality: {
      type: 'string',
      enum: ['full', 'console'],
      description: 'screenshot 的尺寸：full 原图（默认），console 压到控制台宽度省流量。',
    },
  };
}

function render(result) {
  return [{ type: 'text', text: result.text }];
}

export function createTools({ phone, config, consoleUrl, saveImage, log = () => {}, activity }) {
  const pick = (args) => (args.serial && args.serial !== 'auto' ? args.serial : config.serial);

  const tool = {
    name: 'phone',
    description:
      '操控一台通过 USB 或 Wi-Fi 连到这台电脑的 Android 手机：看屏幕、点击、滑动、输入、开关应用、读取设备状态。坐标一律用手机真实像素（先 phone_screen 拿一张图再量）。控制台地址用 action=console_url 获取，手机浏览器打开即可远程操作。',
    parameters: {
      type: 'object',
      properties: buildProperties(),
      required: ['action'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => render(value),
    },
    timeoutMs: 180000,
    async execute(args) {
      const action = String(args?.action || '');
      // Every model-driven action lands in the activity log so the side panel
      // can narrate it while it runs and show the outcome afterwards.
      const id = activity?.begin(action, args);
      try {
        const result = await runPhoneAction({ action, args, phone, config, consoleUrl, saveImage, log });
        activity?.end(id, true, result?.text?.split('\n')[0]);
        return result;
      } catch (error) {
        const code = error?.code || 'PHONE_ERROR';
        const hint = errorHint(code);
        activity?.end(id, false, error?.message ?? String(error));
        return { text: `[${code}] ${error?.message ?? error}${hint ? `\n${hint}` : ''}` };
      }
    },
  };

  const screenTool = {
    name: 'phone_screen',
    description:
      '截一张手机当前的屏幕并作为图片返回，同时给出设备像素尺寸，供点击坐标换算。设备没连接时会说明原因。',
    parameters: {
      type: 'object',
      properties: {
        serial: { type: 'string', description: '多台设备时指定序列号；省略用默认设备。' },
        quality: {
          type: 'string',
          enum: ['full', 'console'],
          description: 'full 返回原尺寸（默认，测量最准），console 缩到控制台宽度。',
        },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) =>
        value?.image
          ? [{ type: 'text', text: value.text }, { type: 'image', attachment: value.image }]
          : [{ type: 'text', text: value?.text ?? '截图失败' }],
    },
    timeoutMs: 120000,
    async execute(args) {
      const id = activity?.begin('screenshot', args);
      try {
        const shot = await takeScreen({ args, phone, config, saveImage });
        activity?.end(id, true);
        return shot;
      } catch (error) {
        const code = error?.code || 'PHONE_ERROR';
        const hint = errorHint(code);
        activity?.end(id, false, error?.message ?? String(error));
        return { text: `[${code}] ${error?.message ?? error}${hint ? `\n${hint}` : ''}`, image: undefined };
      }
    },
  };

  return { tool, screenTool, pick };
}

async function takeScreen({ args, phone, config, saveImage }) {
  const serial = await phone.pickSerial(args?.serial && args.serial !== 'auto' ? args.serial : config.serial);
  const info = await phone.info(serial);
  const raw = await phone.screencap(serial);
  const size = pngSize(raw) ?? { width: info.width, height: info.height };
  const ref = await saveImage(raw, `phone-${serial.replace(/[^\w.-]/g, '_')}-${Date.now()}.png`);
  const batteryText =
    info.battery?.level === undefined
      ? ''
      : `，电量 ${info.battery.level}%${info.battery.charging ? '（充电中）' : ''}`;
  return {
    text: `${info.brand ? `${info.brand} ` : ''}${info.model}（Android ${info.android}）屏幕 ${size.width}x${size.height}${batteryText}。坐标用这个像素尺寸。`,
    image: ref,
  };
}

const KNOWN_ACTIONS = new Set(actionEnum);

export async function runPhoneAction({ action, args = {}, phone, config, consoleUrl, saveImage, log }) {
  // Validate before touching the device: an unknown action is a caller mistake,
  // not a reason to report "no phone connected".
  if (!KNOWN_ACTIONS.has(action)) {
    throw Object.assign(new Error(`不支持的 action：${action}（可用：${actionEnum.join(', ')}）`), {
      code: 'BAD_ACTION',
    });
  }
  // `console_url` is about the browser console, so it must answer even when no
  // phone is plugged in yet — that is exactly when you need to know where to go.
 if (action === 'console_url') {
   const url = consoleUrl();
   return {
     text: [
       `控制台：${url}`,
       '在手机浏览器里打开这个地址（同一 Wi-Fi 或 USB 网络共享下可直接访问），即可触屏操控这台手机。',
       '要公网访问，用 cloudflared / tailscale 之类把这个端口暴露出去，页面会带上令牌。',
     ].join('\n'),
   };
 }
  // 连接动作必须在 pickSerial 之前处理：手机还没连上时 pickSerial 必然报
  // NO_DEVICE，那样 wireless/pair 永远走不到 adb connect / adb pair。
  if (action === 'connect') {
    const mode = args.mode || 'usb';
    if (mode === 'wireless') {
      const host = String(args.host ?? '').trim();
      const info = await phone.connect(undefined, { mode, host });
      return {
        text: `已通过无线连接到 ${info.serial ?? host}：${info.model ?? '未知机型'}（Android ${info.android || '未知'}）。屏幕 ${info.width}x${info.height}。`,
      };
    }
    if (mode === 'pair') {
      const result = await phone.connect(undefined, { mode, host: args.host, code: args.code });
      return {
        text: `配对成功：${result.host}。配对端口不能用来连接；下一步用 action=connect、mode=wireless、host=手机「无线调试」页面上显示的 IP 地址和端口（连接端口，不是配对端口）。`,
      };
    }
    if (mode !== 'usb') {
      throw Object.assign(new Error(`不支持的连接方式：${mode}（可用：usb、wireless、pair）`), { code: 'BAD_MODE' });
    }
    const serial = args.serial && args.serial !== 'auto' ? args.serial : config.serial;
    const info = await phone.connect(serial, { mode: 'usb' });
    return { text: `已通过 USB 连接：${info.model ?? info.serial}。屏幕 ${info.width}x${info.height}。` };
  }
 const serial = await phone.pickSerial(args.serial && args.serial !== 'auto' ? args.serial : config.serial);
  switch (action) {
    case 'status': {
      const info = await phone.info(serial);
      const devices = await phone.listDevices();
      const batteryText =
        info.battery?.level === undefined
          ? '未知'
          : `${info.battery.level}%${info.battery.charging ? ' 充电中' : ''}`;
      const others = devices.filter((d) => d.serial !== serial);
      return {
        text: [
          `已连接：${info.brand ? `${info.brand} ` : ''}${info.model}（Android ${info.android}）`,
          `序列号：${info.serial}`,
          `屏幕：${info.width}x${info.height}，密度 ${info.density || '未知'}`,
          `电量：${batteryText}`,
          others.length > 0 ? `其它设备：${others.map((d) => `${d.serial}(${d.state})`).join('、')}` : undefined,
          `控制台：${consoleUrl()}`,
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }
    case 'screenshot': {
      const shot = await takeScreen({ args: { ...args, serial }, phone, config, saveImage });
      return shot;
    }
    case 'tap': {
      const point = await phone.tap(serial, args.x, args.y);
      return { text: `已在 (${point.x}, ${point.y}) 轻点。` };
    }
    case 'swipe': {
      const result = await phone.swipe(serial, args.x, args.y, args.x2, args.y2, args.duration ?? 300);
      return {
        text: `已从 (${result.from.x}, ${result.from.y}) 滑到 (${result.to.x}, ${result.to.y})，用时 ${result.duration}ms。`,
      };
    }
    case 'long_press': {
      const result = await phone.longPress(serial, args.x, args.y, args.duration ?? 800);
      return { text: `已在 (${result.from.x}, ${result.from.y}) 长按 ${result.duration}ms。` };
    }
    case 'key': {
      const result = await phone.key(serial, String(args.key || ''));
      return { text: `已按下 ${result.key}（keycode ${result.code}）。` };
    }
    case 'text': {
      const result = await phone.text(serial, args.text);
      return { text: `已通过 ${result.via} 输入 ${String(args.text ?? '').length} 个字符。` };
    }
    case 'open_app': {
      const result = await phone.openApp(serial, args.package);
      return { text: `已启动 ${result.package}。` };
    }
    case 'stop_app': {
      const result = await phone.stopApp(serial, args.package);
      return { text: `已强制停止 ${result.package}。` };
    }
    case 'list_apps': {
      const apps = await phone.listApps(serial, args.kind || 'third_party');
      const shown = apps.slice(0, 60);
      return {
        text:
          apps.length === 0
            ? '没有列出任何应用。'
            : `共 ${apps.length} 个应用${apps.length > shown.length ? `，先列前 ${shown.length} 个` : ''}：\n` +
              shown.map((a) => `- ${a.label ?? a.package}${a.label ? `（${a.package}）` : ''}`).join('\n'),
      };
    }
    case 'wake': {
      await phone.wake(serial);
      return { text: '已点亮屏幕并尝试解除锁屏。' };
    }
    case 'sleep': {
      await phone.power(serial, 'sleep');
      return { text: '已熄灭屏幕。' };
    }
    case 'shell': {
      const cmd = String(args.cmd || '').trim();
      if (!cmd) throw Object.assign(new Error('cmd 不能为空'), { code: 'EMPTY_CMD' });
      const result = await phone.adb(['-s', serial, 'shell', cmd], { timeoutMs: 30000 });
      const text = `${result.stdout}\n${result.stderr}`.trim();
      log(`shell(${serial}): ${cmd} -> ${result.code}`);
      return {
        text: `adb shell 退出码 ${result.code}${text ? `：\n${text.slice(0, 20000)}` : '（无输出）'}`,
      };
    }
    default:
      throw Object.assign(new Error(`不支持的 action：${action}`), { code: 'BAD_ACTION' });
  }
}

function errorHint(code) {
  switch (code) {
   case 'NO_DEVICE':
      return '排查：① USB：换一根能传数据的线，手机设置里打开「开发者选项 → USB 调试」，并在手机上点「允许」授权；② 无线：手机和电脑连同一个 Wi-Fi，再用 action=connect、mode=wireless、host=手机IP:端口（Android 11+ 先用 mode=pair、code=6位配对码）。只配对了蓝牙不等于 USB 调试已连接。';
    case 'DEVICE_NOT_READY':
      return '按上面的提示处理后再试；也可以用 action=connect 的 wireless 模式走 Wi-Fi。';
    case 'IME_REQUIRED':
      return '中文字符需要手机装 ADBKeyboard 并切换为该输入法；控制台页面的说明区有下载方式。';
    case 'ADB_NOT_FOUND':
      return '插件自带 platform-tools，通常不会出现；若被删了，重新安装插件或在配置里填 adbPath。';
    default:
      return '';
  }
}
