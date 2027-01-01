// ADB process layer: locate an adb binary, run it safely (no shell), parse devices.
//
// Every call is spawned with an argument array so no user text ever reaches a
// shell. Binary output (screencap) and text output share one path; the caller
// picks the encoding.

import { existsSync } from 'node:fs';
import { execCapture } from './spawn.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = join(HERE, '..');

export class AdbError extends Error {
  constructor(message, code = 'ADB_ERROR', detail) {
    super(message);
    this.name = 'AdbError';
    this.code = code;
    this.detail = detail;
  }
}

/** Candidate adb locations, most specific first. */
export function adbCandidates(config = {}) {
  const list = [];
  if (config.adbPath) list.push({ path: config.adbPath, source: 'config' });
  for (const name of ['adb.exe', 'adb']) {
    list.push({ path: join(PACKAGE_ROOT, 'vendor', 'platform-tools', name), source: 'bundled' });
  }
  for (const envKey of ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_HOME_HOME']) {
    const root = process.env[envKey];
    if (root) list.push({ path: join(root, 'platform-tools', 'adb.exe'), source: envKey });
  }
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  list.push({ path: join(local, 'Android', 'Sdk', 'platform-tools', 'adb.exe'), source: 'sdk' });
  for (const p of ['C:\\platform-tools\\adb.exe', 'C:\\adb\\adb.exe', join(homedir(), 'platform-tools', 'adb.exe')]) {
    list.push({ path: p, source: 'common' });
  }
  list.push({ path: 'adb', source: 'PATH' });
  return list;
}

/** Resolve the adb executable once, remembering the winner. */
export function resolveAdb(config = {}) {
  if (config._resolvedAdb) return config._resolvedAdb;
  for (const candidate of adbCandidates(config)) {
    if (candidate.path === 'adb') {
      const found = whichAdb();
      if (found) {
        config._resolvedAdb = found;
        return found;
      }
      continue;
    }
    if (existsSync(candidate.path)) {
      config._resolvedAdb = { path: candidate.path, source: candidate.source };
      return config._resolvedAdb;
    }
  }
  throw new AdbError(
    '找不到 adb。把 adb.exe 放到插件目录 vendor/platform-tools/ 下，或在插件配置里填 adbPath。',
    'ADB_NOT_FOUND',
  );
}

function whichAdb() {
  const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean);
  for (const dir of (process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of ['', ...exts]) {
      const full = join(dir, `adb${ext.toLowerCase()}`);
      if (existsSync(full)) return { path: full, source: 'PATH' };
      const upper = join(dir, `adb${ext}`);
      if (existsSync(upper)) return { path: upper, source: 'PATH' };
    }
  }
  return undefined;
}

/**
 * Run adb and settle with { code, stdout, stderr, timedOut }.
 * `encoding: 'buffer'` keeps stdout as a Buffer (used by screencap).
 */
export async function runAdb(exePath, args, options = {}) {
  const { timeoutMs = 20000, encoding = 'utf8', maxBuffer = 64 * 1024 * 1024, env } = options;
  let result;
  try {
    result = await execCapture(exePath, args, { timeoutMs, maxBuffer, env });
  } catch (error) {
    if (error?.code === 'ENOENT') throw new AdbError(`adb 不存在：${exePath}`, 'ADB_NOT_FOUND');
    throw new AdbError(`adb 执行失败：${error?.message ?? error}`, 'ADB_SPAWN_FAILED');
  }
  return {
    code: result.code,
    timedOut: result.timedOut,
    stdout: encoding === 'buffer' ? result.stdout : result.stdout.toString('utf8'),
    stderr: result.stderr,
  };
}

/** Parse `adb devices -l` into records. */
export function parseDevices(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line || /^List of devices attached/.test(line) || /^\*/.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state, ...rest] = parts;
    const props = {};
    for (const item of rest) {
      const idx = item.indexOf(':');
      if (idx > 0) props[item.slice(0, idx)] = item.slice(idx + 1);
    }
    rows.push({ serial, state, props });
  }
  return rows;
}

/** Human-readable reason for a device row that cannot be used. */
export function stateHint(state) {
  switch (state) {
    case 'unauthorized':
      return '手机弹出了「允许 USB 调试吗」的授权框，请在手机上勾选「一律允许」再点「允许」。';
    case 'offline':
      return '设备处于 offline，重新拔插数据线或在手机上关掉再打开 USB 调试。';
   case 'no permissions':
    case 'no':
      return '系统没有 USB 调试权限；Linux 需要 udev 规则，Windows 请换个 USB 口或重装驱动。';
    case 'connecting':
    case 'authorizing':
      return '正在握手，稍等一下再刷新。';
    default:
      return `设备状态是 ${state}，暂时不能操作。`;
  }
}
