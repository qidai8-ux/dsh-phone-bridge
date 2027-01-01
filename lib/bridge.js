// The DSH-side bridge: same-origin routes the side panel uses.
//
// Why not just point the panel at the console port? The DSH page lives on its
// own origin, so fetching the console would be cross-origin, need the console
// token, and fail whenever the console binds a different host. These routes are
// served by DSH itself, so the panel fetches them with an ordinary relative URL
// and the page's own session: no CORS, no second token to hand-copy.
//
// Routes (all under the plugin's own prefix so they cannot collide):
//   GET  /phone-bridge/state     activity + device + console url (JSON)
//   GET  /phone-bridge/frame     latest screen as PNG (?full=1 for native size)
//   GET  /phone-bridge/stream    Server-Sent Events: state + base64 frames
//   POST /phone-bridge/input     one action from the panel (tap/swipe/key/text)
//   POST /phone-bridge/open      ensure the console is up; returns its LAN url
//
// The frame pump is shared: one capture per tick feeds every SSE listener, so
// ten open panels cost the same phone work as one.

import { newToken } from './console.js';
import { isNetworkSerial } from './device.js';

const PREFIX = '/phone-bridge';
const MAX_CLIENTS = 8;

export class BridgeRoutes {
  constructor({ phone, config, activity, consoleState, log = () => {} }) {
    this.phone = phone;
    this.config = config;
    this.activity = activity;
    this.consoleState = consoleState;
    this.log = log;
    this.clients = new Set();
    this.timer = undefined;
    this.busy = false;
    this.lastFrame = undefined;
    this.lastSeq = 0;
    this.deviceCache = undefined;
    this.deviceCacheAt = 0;
  }

  register(ctx) {
    const disposers = [];
    const route = (path, handler) =>
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: PREFIX + path,
          handler: (req, res) => {
            Promise.resolve()
              .then(() => handler(req, res))
              .catch((error) => {
                this.log(`bridge route ${path} failed: ${error?.message ?? error}`);
                if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message ?? error) });
                else res.end();
              });
          },
        }),
      );

    route('/state', (req, res) => this.stateRoute(res));
    route('/frame', (req, res) => this.frameRoute(req, res));
    route('/stream', (req, res) => this.streamRoute(req, res));
    route('/input', (req, res) => this.inputRoute(req, res));
    route('/open', (req, res) => this.openRoute(res));

    this.startPump();
    return () => {
      this.stopPump();
      for (const dispose of disposers) dispose();
    };
  }

  // ---- shared frame pump --------------------------------------------------

  startPump() {
    const fps = Math.min(6, Math.max(1, Number(this.config.panelFps) || 2));
    const tick = async () => {
      this.timer = undefined;
      if (this.clients.size > 0 && !this.busy) {
        this.busy = true;
        try {
          const frame = await this.capture();
          if (frame) {
            this.lastFrame = frame;
            this.lastSeq += 1;
            this.broadcast('frame', {
              seq: this.lastSeq,
              w: frame.width,
              h: frame.height,
              png: frame.png.toString('base64'),
            });
          }
          const device = await this.deviceInfo();
          this.activity.setConnection(device.connected, device.reason, device.serial);
          this.broadcast('state', { ...this.activity.snapshot(), device });
        } catch (error) {
          this.broadcast('state', { ...this.activity.snapshot(), device: { connected: false, reason: String(error?.message ?? error) } });
        } finally {
          this.busy = false;
        }
      }
      this.timer = setTimeout(tick, Math.round(1000 / fps));
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, 150);
    this.timer.unref?.();
  }

  stopPump() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        /* already gone */
      }
    }
    this.clients.clear();
  }

  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  /** Capture at panel scale; the panel is ~300px wide, so 480 is plenty. */
  async capture() {
    const serial = await this.phone.pickSerial(this.config.serial);
    const raw = await this.phone.screencap(serial);
    const { downscalePng, pngSize } = await import('./png.js');
    const size = pngSize(raw) ?? { width: 0, height: 0 };
    const scaled = downscalePng(raw, Math.min(720, Math.max(240, Number(this.config.panelWidth) || 480)));
    return {
      png: scaled.png,
      width: scaled.width ?? size.width,
      height: scaled.height ?? size.height,
      serial,
    };
  }

  async deviceInfo() {
    // Device probes are shell round-trips; cache them briefly so a 2 fps pump
    // does not spend the whole link on `getprop`.
    if (this.deviceCache && Date.now() - this.deviceCacheAt < 8000) return this.deviceCache;
    try {
      const serial = await this.phone.pickSerial(this.config.serial);
      const info = await this.phone.info(serial);
      this.deviceCache = { ...info, network: isNetworkSerial(serial) };
    } catch (error) {
      this.deviceCache = { connected: false, reason: String(error?.message ?? error) };
    }
    this.deviceCacheAt = Date.now();
    return this.deviceCache;
  }

  // ---- routes -------------------------------------------------------------

  async stateRoute(res) {
    const device = await this.deviceInfo();
    this.activity.setConnection(device.connected, device.reason, device.serial);
    json(res, 200, {
      ok: true,
      ...this.activity.snapshot(),
      device,
      console: this.consoleState.summary(),
    });
  }

  async frameRoute(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const full = url.searchParams.get('full') === '1';
    try {
      const serial = await this.phone.pickSerial(this.config.serial);
      const raw = await this.phone.screencap(serial);
      if (full) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(raw);
        return;
      }
      const { downscalePng } = await import('./png.js');
      const scaled = downscalePng(raw, Math.min(720, Math.max(240, Number(this.config.panelWidth) || 480)));
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(scaled.png);
    } catch (error) {
      json(res, 409, { ok: false, error: String(error?.message ?? error) });
    }
  }

  async streamRoute(req, res) {
    if (this.clients.size >= MAX_CLIENTS) {
      json(res, 429, { ok: false, error: '同时打开的手机面板太多了' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ fps: this.config.panelFps ?? 2 })}\n\n`);
    this.clients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* closed */
      }
    }, 15000);
    heartbeat.unref?.();

    const device = await this.deviceInfo();
    this.activity.setConnection(device.connected, device.reason, device.serial);
    res.write(`event: state\ndata: ${JSON.stringify({ ...this.activity.snapshot(), device })}\n\n`);
    if (this.lastFrame) {
      res.write(
        `event: frame\ndata: ${JSON.stringify({
          seq: this.lastSeq,
          w: this.lastFrame.width,
          h: this.lastFrame.height,
          png: this.lastFrame.png.toString('base64'),
        })}\n\n`,
      );
    }

    const cleanup = () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async inputRoute(req, res) {
    const body = await readJson(req);
    const action = String(body?.action ?? '');
    const id = this.activity.begin(action, body);
    try {
      const serial = await this.phone.pickSerial(this.config.serial);
      let detail;
      switch (action) {
        case 'tap':
          await this.phone.tap(serial, body.x, body.y);
          break;
        case 'swipe':
          await this.phone.swipe(serial, body.x, body.y, body.x2, body.y2, body.duration);
          break;
        case 'long_press':
          await this.phone.longPress(serial, body.x, body.y, body.duration);
          break;
        case 'key':
          detail = (await this.phone.key(serial, String(body.key ?? ''))).key;
          break;
        case 'text':
          detail = (await this.phone.text(serial, body.text)).via;
          break;
        case 'wake':
          await this.phone.wake(serial);
          break;
        case 'sleep':
          await this.phone.power(serial, 'sleep');
          break;
        case 'open_app':
          await this.phone.openApp(serial, body.package);
          break;
        default:
          throw Object.assign(new Error(`面板不支持的动作：${action}`), { code: 'BAD_ACTION' });
      }
      this.activity.end(id, true, detail);
      this.deviceCacheAt = 0;
      json(res, 200, { ok: true });
    } catch (error) {
      this.activity.end(id, false, error?.message ?? String(error));
      json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  }

  async openRoute(res) {
    const summary = this.consoleState.summary();
    json(res, 200, { ok: true, ...summary });
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function readJson(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

export { newToken };
