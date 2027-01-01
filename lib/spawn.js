// Spawning children through pipes fails under some Windows sandboxes (EPERM
// on the pipe), while an inherited-stdio child works. This helper tries the
// normal piped spawn and falls back to a temp-file capture using stdio
// inheritance, so both environments behave the same.
//
// Nothing is ever routed through a shell: argument arrays only.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Spawn `command` with `args` and collect its output.
 * @returns {Promise<{ code: number, timedOut: boolean, stdout: Buffer, stderr: string }>}
 */
export function execCapture(command, args, options = {}) {
  const { timeoutMs = 20000, maxBuffer = 64 * 1024 * 1024, env } = options;
  const spawnOptions = { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  // `env` is a partial override (e.g. TEMP/TMP for adb), merged over the parent.
  if (env) spawnOptions.env = { ...process.env, ...env };
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, spawnOptions);
    } catch (error) {
      if (retryableSpawnError(error)) {
        captureViaFiles(command, args, options).then(resolve, reject);
        return;
      }
      reject(error);
      return;
    }
    let settled = false;
    const out = [];
    const err = [];
    let size = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxBuffer) out.push(chunk);
    });
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (retryableSpawnError(error)) {
        captureViaFiles(command, args, options).then(resolve, reject);
        return;
      }
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        timedOut,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString('utf8').trim(),
      });
    });
  });
}

function retryableSpawnError(error) {
  return error && (error.code === 'EPERM' || error.code === 'EACCES');
}

/** Fallback: inherit stdio into temp files, then read them back. */
function captureViaFiles(command, args, options) {
  const { timeoutMs = 20000 } = options;
  return new Promise((resolve, reject) => {
    let dir;
    try {
      dir = mkdtempSync(join(tmpdir(), 'dsh-phone-'));
    } catch (error) {
      reject(error);
      return;
    }
    const outPath = join(dir, 'out.bin');
    const errPath = join(dir, 'err.txt');
    let outFd;
    let errFd;
    try {
      outFd = openSync(outPath, 'w');
      errFd = openSync(errPath, 'w');
    } catch (error) {
      cleanup(dir, outFd, errFd);
      reject(error);
      return;
    }
    let child;
    try {
      const fileOptions = { windowsHide: true, stdio: ['ignore', outFd, errFd] };
      if (options.env) fileOptions.env = { ...process.env, ...options.env };
      child = spawn(command, args, fileOptions);
    } catch (error) {
      cleanup(dir, outFd, errFd);
      reject(error);
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      cleanup(dir, outFd, errFd);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let stdout = Buffer.alloc(0);
      let stderr = '';
      try {
        stdout = readFileSync(outPath);
        stderr = readFileSync(errPath, 'utf8').trim();
      } catch {
        /* files may already be gone on a hostile FS; treat as empty */
      }
      cleanup(dir, outFd, errFd);
      resolve({ code: code ?? -1, timedOut, stdout, stderr });
    });
  });
}

function cleanup(dir, outFd, errFd) {
  if (outFd !== undefined) {
    try {
      closeSync(outFd);
    } catch {
      /* already closed */
    }
  }
  if (errFd !== undefined) {
    try {
      closeSync(errFd);
    } catch {
      /* already closed */
    }
  }
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}
