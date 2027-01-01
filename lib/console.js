// The browser console: its own HTTP listener so the phone can reach it over
// Wi-Fi / USB tethering / a public tunnel, independent of the DSH Web GUI port.
//
// Security model: one shared access token. It is required as `?t=` on the page,
// exchanged for an HttpOnly cookie by /api/login, and accepted as
// `Authorization: Bearer` for scripted clients. Every /api route checks it.
// The listener binds all interfaces by default because that is the point of
// the feature; set `host: 127.0.0.1` to keep it local-only.

import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir, networkInterfaces } from 'node:os';
import { FAVICON_SVG, MANIFEST, iconPng } from './icon.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, '..', 'web');

/**
 * Where the console remembers its token so the phone's bookmark keeps working.
 * Lives under the DSH home (the Host always owns that directory); an explicit
 * `DSH_PHONE_BRIDGE_STATE` overrides it for tests.
 */
export function stateFile() {
  if (process.env.DSH_PHONE_BRIDGE_STATE) return process.env.DSH_PHONE_BRIDGE_STATE;
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'phone-bridge', 'console.json');
}

/**
 * Tests start throwaway consoles; letting them write the shared state file
 * silently rotated the token of the live console and broke the user's bookmark.
 * `NODE_TEST_CONTEXT`, an explicit state path, or this plugin's own guard keeps
 * test processes from ever persisting over the production one.
 */
function stateIsWritable() {
  if (process.env.DSH_PHONE_BRIDGE_NO_STATE === '1') return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  return true;
}

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile(), 'utf8'));
  } catch {
    return undefined;
  }
}

function writeState(value) {
  if (!stateIsWritable()) return;
  try {
    const file = stateFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2));
    chmodSync(file, 0o600);
  } catch {
    /* discovery is a convenience, never a reason to fail startup */
  }
}

/** The last known console URL, usable before the server is up. */
export function lastConsoleUrl() {
  const state = readState();
  if (state?.url) return state.url;
  return undefined;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

export function newToken() {
  return randomBytes(24).toString('base64url');
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function readBody(req, limit = 2 * 1024 * 1024) {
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

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/**
 * LAN addresses a phone could actually reach, best candidate first.
 *
 * A dev machine usually has several IPv4 interfaces and only one of them is on
 * the Wi-Fi/LAN the phone shares. Docker, Hyper-V, WSL and VPN adapters answer
 * on private ranges too, so name and prefix both feed the ranking — handing the
 * user http://172.17.0.1:47800 (the Hyper-V default switch) is useless.
 */
export function lanAddresses() {
  const scored = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const address = entry.address;
      if (address.startsWith('169.254.')) continue; // APIPA: no DHCP, unroutable

      let score = 0;
      const lower = name.toLowerCase();
      // Interface names: what the OS calls a real, user-facing adapter.
      if (/^(wlan|wi-?fi|无线|ethernet|以太网|en\d|eth\d)/.test(lower)) score += 40;
      if (/tailscale|wg\d|zerotier/.test(lower)) score += 25; // overlay nets are reachable by the phone's owner
      if (/vethernet|hyper-v|vmware|virtualbox|vbox|vmnet|docker|wsl|vgate|tap|tun/.test(lower)) score -= 60;

      // Address ranges: 192.168 is the ordinary home router; 172.16-31 is
      // usually a container/hypervisor bridge; 10.x could be either.
      if (address.startsWith('192.168.')) score += 30;
      else if (address.startsWith('10.')) score += 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score -= 20;
      if (/^172\.17\./.test(address) || /^172\.30\./.test(address)) score -= 30;
      if (address.startsWith('100.')) score += 5; // CGNAT range Tailscale hands out

      scored.push({ name, address, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(({ name, address }) => ({ name, address }));
}

export class ConsoleServer {
  constructor({ config, phone, tools, log = () => {} }) {
    this.config = config;
    this.phone = phone;
    this.tools = tools;
    this.log = log;
    // Reuse the remembered token unless the user pinned one: the phone may have
    // the console bookmarked, and a rotating token would break it on every boot.
    const remembered = readState()?.token;
    const pinned = config.accessToken && config.accessToken.length >= 8 ? config.accessToken : undefined;
    this.token = pinned ?? remembered ?? newToken();
    this.generatedToken = !pinned;
    this.server = undefined;
    this.port = config.port ?? 47800;
    this.clients = new Set();
    this.streamTimer = undefined;
    this.busy = false;
  }

  urls() {
    const list = [];
    if (this.config.host !== '127.0.0.1' && this.config.host !== 'localhost') {
      for (const { address } of lanAddresses()) list.push(`http://${address}:${this.port}`);
    }
    list.push(`http://127.0.0.1:${this.port}`);
    return list;
  }

  /** The address to hand the user: the best LAN one, else loopback. */
  primaryUrl() {
    const list = this.urls();
    return list[0] ?? 'http://127.0.0.1';
  }

  loginUrl() {
    return `${this.primaryUrl()}/?t=${encodeURIComponent(this.token)}`;
  }

  async start() {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.log(`console request failed: ${error?.message ?? error}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      });
    });
    server.on('upgrade', (_req, socket) => {
      socket.destroy();
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.config.host || '0.0.0.0', () => {
        server.off('error', reject);
        const address = server.address();
        if (address && typeof address === 'object') this.port = address.port;
        resolve();
      });
    });
    this.server = server;
    this.startStream();
    const primary = this.primaryUrl();
    writeState({ token: this.token, url: `${primary}/?t=${encodeURIComponent(this.token)}`, port: this.port, at: new Date().toISOString() });
    this.log(`手机控制台已启动：${this.urls().join('  ')}`);
    return this;
  }

  async stop() {
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        /* client already gone */
      }
    }
    this.clients.clear();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  // ---- auth ---------------------------------------------------------------

  authorized(req, url) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.phone_token && safeEqual(cookies.phone_token, this.token)) return true;
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ') && safeEqual(header.slice(7).trim(), this.token)) return true;
    const query = url.searchParams.get('t');
    return Boolean(query && safeEqual(query, this.token));
  }

  // ---- frame pump ---------------------------------------------------------

  startStream() {
    const tick = async () => {
      this.streamTimer = undefined;
      if (this.clients.size > 0 && !this.busy) {
        this.busy = true;
        try {
          await this.broadcastFrame();
        } catch (error) {
          this.broadcast('state', { connected: false, reason: String(error?.message ?? error) });
        } finally {
          this.busy = false;
        }
      }
      const fps = Math.max(1, Math.min(10, Number(this.config.fps) || 3));
      this.streamTimer = setTimeout(tick, Math.round(1000 / fps));
      this.streamTimer.unref?.();
    };
    this.streamTimer = setTimeout(tick, 200);
    this.streamTimer.unref?.();
  }

  async broadcastFrame() {
    const serial = await this.phone.pickSerial(this.config.serial);
    const raw = await this.phone.screencap(serial);
    const shot = await this.tools.encodeFrame(raw, this.config.maxWidth);
    this.lastSeq = (this.lastSeq ?? 0) + 1;
    this.lastFrame = { seq: this.lastSeq, ...shot };
    this.broadcast('frame', {
      seq: this.lastSeq,
      w: shot.width,
      h: shot.height,
      png: shot.png.toString('base64'),
    });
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

  // ---- routing ------------------------------------------------------------

  async handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;

    if (!path.startsWith('/api/')) return this.serveStatic(path, res);
    if (req.method === 'OPTIONS') return this.json(res, 204, undefined);

    if (path === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      const token = String(body.token || '');
      if (!safeEqual(token, this.token)) {
        this.json(res, 403, { ok: false, error: '令牌不对，请回到 DSH 里查看控制台地址里的 ?t= 参数。' });
        return;
      }
      res.setHeader('set-cookie', `phone_token=${encodeURIComponent(this.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      this.json(res, 200, { ok: true });
      return;
    }

    if (!this.authorized(req, url)) {
      this.json(res, 401, { ok: false, error: '未登录或令牌失效' });
      return;
    }

    try {
      if (path === '/api/info') return await this.apiInfo(res);
      if (path === '/api/frame') return await this.apiFrame(res, url);
      if (path === '/api/stream') return await this.apiStream(req, res);
      if (path === '/api/input' && req.method === 'POST') return await this.apiInput(res, await readBody(req));
      if (path === '/api/app' && req.method === 'POST') return await this.apiApp(res, await readBody(req));
      if (path === '/api/apps') return await this.apiApps(res, url);
      if (path === '/api/power' && req.method === 'POST') return await this.apiPower(res, await readBody(req));
      if (path === '/api/connect' && req.method === 'POST') return await this.apiConnect(res, await readBody(req));
      if (path === '/api/shell' && req.method === 'POST') return await this.apiShell(res, await readBody(req));
      this.json(res, 404, { ok: false, error: `没有这个接口：${path}` });
    } catch (error) {
      const status = error?.code === 'NO_DEVICE' || error?.code === 'DEVICE_NOT_READY' ? 409 : 400;
      this.json(res, status, { ok: false, error: String(error?.message ?? error) });
    }
  }

  json(res, status, value) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(value === undefined ? '' : JSON.stringify(value));
  }

  async deviceState() {
    try {
      const serial = await this.phone.pickSerial(this.config.serial);
      const info = await this.phone.info(serial);
      return info;
    } catch (error) {
      return { connected: false, reason: String(error?.message ?? error) };
    }
  }

  async apiInfo(res) {
    const device = await this.deviceState();
    this.json(res, 200, {
      ok: true,
      version: this.tools.version,
      device,
      server: { port: this.port, urls: this.urls() },
      modes: {
        usb: Boolean(device.connected),
        wireless: (this.phone.config?.connectedTransport ?? 'usb') !== 'usb',
      },
      config: {
        fps: this.config.fps,
        maxWidth: this.config.maxWidth,
        tokenGenerated: this.generatedToken,
      },
    });
  }

  async apiFrame(res, url) {
    const serial = await this.phone.pickSerial(this.config.serial);
    const raw = await this.phone.screencap(serial);
    const download = url.searchParams.get('download');
    if (download) {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-disposition': `attachment; filename="phone-${Date.now()}.png"`,
        'cache-control': 'no-store',
      });
      res.end(raw);
      return;
    }
    const shot = await this.tools.encodeFrame(raw, this.config.maxWidth);
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    res.end(shot.png);
  }

  async apiStream(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ fps: this.config.fps, maxWidth: this.config.maxWidth })}\n\n`);
    this.clients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* closed */
      }
    }, 15000);
    heartbeat.unref?.();
    const state = await this.deviceState();
    res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    if (this.lastFrame) {
      res.write(
        `event: frame\ndata: ${JSON.stringify({
          seq: this.lastFrame.seq,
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

  async apiInput(res, body) {
    const serial = await this.phone.pickSerial(this.config.serial);
    const action = String(body?.action || '');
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
        await this.phone.key(serial, String(body.key || ''));
        break;
      case 'text':
        await this.phone.text(serial, body.text);
        break;
      default:
        throw Object.assign(new Error(`不支持的操作：${action}`), { code: 'BAD_ACTION' });
    }
    this.json(res, 200, { ok: true });
  }

  async apiApp(res, body) {
    const serial = await this.phone.pickSerial(this.config.serial);
    const action = String(body?.action || 'open');
    if (action === 'open') {
      this.json(res, 200, { ok: true, ...(await this.phone.openApp(serial, body.package)) });
      return;
    }
    if (action === 'stop') {
      this.json(res, 200, { ok: true, ...(await this.phone.stopApp(serial, body.package)) });
      return;
    }
    throw Object.assign(new Error(`不支持的应用操作：${action}`), { code: 'BAD_ACTION' });
  }

  async apiApps(res, url) {
    const serial = await this.phone.pickSerial(this.config.serial);
    const kind = url.searchParams.get('kind') || 'third_party';
    this.json(res, 200, { ok: true, apps: await this.phone.listApps(serial, kind) });
  }

  async apiPower(res, body) {
    const serial = await this.phone.pickSerial(this.config.serial);
    this.json(res, 200, { ok: true, ...(await this.phone.power(serial, String(body?.action || ''))) });
  }

  async apiConnect(res, body) {
    // `pair` answers `{ ok, paired }`; usb/wireless answer `{ ok, device }`.
    const result = await this.phone.connect(this.config.serial, body);
    if (String(body?.mode) === 'pair') {
      this.json(res, 200, { ok: true, paired: true, host: result.host });
      return;
    }
    this.json(res, 200, { ok: true, device: result });
  }

  async apiShell(res, body) {
    const cmd = String(body?.cmd || '').trim();
    if (!cmd) throw Object.assign(new Error('命令不能为空'), { code: 'EMPTY_CMD' });
    const serial = await this.phone.pickSerial(this.config.serial);
    const result = await this.phone.adb(['-s', serial, 'shell', cmd], { timeoutMs: 30000 });
    this.json(res, 200, {
      ok: result.code === 0,
      code: result.code,
      stdout: truncate(result.stdout, 20000),
      stderr: truncate(result.stderr, 4000),
    });
  }

  serveStatic(path, res) {
    // Generated assets: no binary files in the bundle, no 404 noise in the
    // browser console, and "add to home screen" gets a real icon.
    if (path === '/favicon.ico' || path === '/favicon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
      res.end(FAVICON_SVG);
      return;
    }
    if (path === '/apple-touch-icon.png' || path === '/icon-180.png') {
      const png = iconPng();
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
      res.end(png);
      return;
    }
    if (path === '/manifest.webmanifest') {
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8' });
      res.end(JSON.stringify(MANIFEST));
      return;
    }
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('User-agent: *\nDisallow: /\n');
      return;
    }

    let rel = path === '/' ? '/index.html' : path;
    rel = normalize(decodeURIComponent(rel)).replace(/^([/\\])+/, '');
    const full = join(WEB_ROOT, rel);
    if (!full.startsWith(WEB_ROOT + sep) && full !== join(WEB_ROOT, 'index.html')) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('未找到控制台页面');
      return;
    }
    const ext = full.slice(full.lastIndexOf('.'));
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
    });
    createReadStream(full).pipe(res);
  }
}

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}\n…（截断，共 ${value.length} 字符）` : value;
}
