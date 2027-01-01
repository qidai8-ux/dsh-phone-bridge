// dsh-phone-bridge: control an Android phone (USB / Wi-Fi / USB tethering, and
// a public tunnel if you add one) from DeepSeek Harness — agent tools, a touch
// console for the phone's own browser, and a mirror panel in DSH's right
// sidebar that narrates what the agent is doing to the phone.
//
// Layout:
//   lib/adb.js      locate adb, run it without a shell
//   lib/spawn.js    child-process capture that survives pipe-hostile sandboxes
//   lib/device.js   device facts + every control primitive, queued per serial
//   lib/png.js      PNG size / downscale, no native dependencies
//   lib/activity.js the "正在点击…" record the side panel renders
//   lib/bridge.js   same-origin /phone-bridge/* routes for the side panel
//   lib/console.js  the standalone touch console (own port, own token)
//   lib/tools.js    the `phone` and `phone_screen` agent tools
//   web/index.html  the standalone console page
//   client.js       the right-sidebar mirror panel

import { PhoneClient } from './lib/device.js';
import { ConsoleServer, lastConsoleUrl } from './lib/console.js';
import { createTools } from './lib/tools.js';
import { downscalePng, pngSize } from './lib/png.js';
import { ActivityLog } from './lib/activity.js';
import { BridgeRoutes } from './lib/bridge.js';

export const name = 'dsh-phone-bridge';
export const inject = ['tools'];
export const version = '1.2.0';

const DEFAULTS = {
  adbPath: '',
  serial: 'auto',
  host: '0.0.0.0',
  port: 47800,
  accessToken: '',
  fps: 3,
  maxWidth: 540,
  autoStart: true,
  publicUrl: '',
  panel: true,
  panelFps: 2,
  panelWidth: 480,
};

/** Merge the row's `config` over the defaults, coercing the numeric knobs. */
export function normalizeConfig(raw = {}) {
  const merged = { ...DEFAULTS };
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    merged[key] = value;
  }
  merged.port = Math.max(0, Math.min(65535, Number(merged.port) || 0));
  merged.fps = Math.min(10, Math.max(1, Number(merged.fps) || DEFAULTS.fps));
  merged.maxWidth = Math.min(2000, Math.max(200, Number(merged.maxWidth) || DEFAULTS.maxWidth));
  merged.panelFps = Math.min(6, Math.max(1, Number(merged.panelFps) || DEFAULTS.panelFps));
  merged.panelWidth = Math.min(720, Math.max(240, Number(merged.panelWidth) || DEFAULTS.panelWidth));
  merged.autoStart = merged.autoStart !== false;
  merged.panel = merged.panel !== false;
  merged.serial = String(merged.serial || 'auto');
  merged.host = String(merged.host || '0.0.0.0');
  merged.adbPath = String(merged.adbPath || '');
  merged.accessToken = String(merged.accessToken || '');
  merged.publicUrl = String(merged.publicUrl || '');
  return merged;
}

function log(message) {
  console.log(`[dsh-phone-bridge] ${message}`);
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const activity = new ActivityLog();
  const phone = new PhoneClient(config, log);

  // The console may be disabled or still booting; the panel and tools keep a
  // stable view of it through this handle.
  const consoleState = {
    server: undefined,
    summary() {
      const server = this.server;
      if (!server) {
        const remembered = lastConsoleUrl();
        return {
          running: false,
          url: remembered ?? undefined,
          port: config.port,
          tokenHint: '控制台未启动',
        };
      }
      return {
        running: true,
        url: `${server.primaryUrl()}/?t=${encodeURIComponent(server.token)}`,
        port: server.port,
      };
    },
  };

  const consoleUrl = () => {
    const publicBase =
      config.publicUrl && String(config.publicUrl).trim()
        ? String(config.publicUrl).trim().replace(/\/+$/, '')
        : undefined;
    const server = consoleState.server;
    if (!server) {
      const remembered = lastConsoleUrl();
      if (publicBase && remembered) {
        const token = new URL(remembered).searchParams.get('t') ?? '';
        return `${publicBase}/?t=${encodeURIComponent(token)}`;
      }
      return publicBase ?? remembered ?? '（控制台尚未启动，稍等几秒再试）';
    }
    const target = publicBase ?? server.primaryUrl();
    return `${target}/?t=${encodeURIComponent(server.token)}`;
  };

  const saveImage = async (png, fileName) => {
    const attachments = ctx.get('attachments');
    if (!attachments) throw new Error('附件服务不可用，无法返回截图');
    return attachments.saveImage({ data: png, mediaType: 'image/png', name: fileName });
  };

  const encodeFrame = async (raw, maxWidth) => {
    const size = pngSize(raw) ?? { width: 0, height: 0 };
    const scaled = downscalePng(raw, maxWidth);
    return { png: scaled.png, width: scaled.width ?? size.width, height: scaled.height ?? size.height };
  };

  const { tool, screenTool } = createTools({ phone, config, consoleUrl, saveImage, log, activity });

  // Tools are registered regardless of whether the console can bind a port, so
  // a port clash never costs the agent its capability.
  ctx.effect(() => ctx.tools.register(screenTool), 'phone-bridge: screen tool');
  ctx.effect(() => ctx.tools.register(tool), 'phone-bridge: phone tool');

  // The same-origin routes the side panel reads. Registered whenever the web
  // server exists, independent of the standalone console.
  if (config.panel) {
    ctx.effect(() => {
      const bridge = new BridgeRoutes({ phone, config, activity, consoleState, log });
      // webServer is optional: a headless or CLI-only Harness has no page to
      // serve, and the plugin still works through its tools.
      const dispose = ctx.inject
        ? ctx.inject(['webServer'], (sub) => bridge.register(sub))
        : undefined;
      if (dispose) return dispose;
      if (ctx.get('webServer')) return bridge.register(ctx);
      log('没有 webServer，侧边栏镜像不可用（工具仍可用）');
      return () => {};
    }, 'phone-bridge: panel routes');
  }

  if (config.autoStart === false) {
    log('autoStart 已关闭：控制台不会自动启动（工具仍可用）。');
    return;
  }

  ctx.effect(() => {
    let disposed = false;
    const boot = async () => {
      try {
        const server = new ConsoleServer({ config, phone, tools: { version, encodeFrame }, log });
        await server.start();
        if (disposed) {
          await server.stop();
          return;
        }
        consoleState.server = server;
        activity.note('控制台已启动', 'info');
        log(`控制台已启动：${consoleUrl()}`);
      } catch (error) {
        log(`控制台没启动：${error?.message ?? error}`);
        activity.note(`控制台没启动：${error?.message ?? error}`, 'error');
      }
    };
    boot();
    return async () => {
      disposed = true;
      const server = consoleState.server;
      consoleState.server = undefined;
      if (server) await server.stop();
    };
  }, 'phone-bridge: console');
}
