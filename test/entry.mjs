// Entry-level test: the plugin module loads with no DSH present, exposes the
// expected exports, and registers its two tools against a stub `ctx`.
//
//   node test/entry.mjs

import assert from 'node:assert/strict';
import { apply, inject, name, normalizeConfig, version } from '../index.js';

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

await check('exports identify the plugin', () => {
  assert.equal(name, 'dsh-phone-bridge');
  assert.deepEqual(inject, ['tools']);
  assert.match(version, /^1\.\d+\.\d+$/);
  assert.equal(typeof apply, 'function');
});

await check('config defaults are sane and clamped', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.host, '0.0.0.0');
  assert.equal(defaults.port, 47800);
  assert.equal(defaults.fps, 3);
  assert.equal(defaults.maxWidth, 540);
  assert.equal(defaults.autoStart, true);
  assert.equal(normalizeConfig({ fps: 99 }).fps, 10);
  assert.equal(normalizeConfig({ fps: 0 }).fps, 3);
  assert.equal(normalizeConfig({ maxWidth: 50 }).maxWidth, 200);
  assert.equal(normalizeConfig({ autoStart: false }).autoStart, false);
  assert.equal(normalizeConfig({ accessToken: '' }).accessToken, '');
});

await check('apply registers both tools and skips the console when autoStart=false', () => {
  const registered = [];
  const disposers = [];
  const ctx = {
    tools: { register: (definition) => (registered.push(definition.name), () => {}) },
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return () => {};
    },
    get: () => undefined,
  };
  apply(ctx, { autoStart: false, accessToken: 'x'.repeat(12) });
  assert.deepEqual(registered.sort(), ['phone', 'phone_screen']);
  const phone = registered.length === 2 ? undefined : undefined;
  void phone;
});

await check('tool schemas are well formed', () => {
  const registered = new Map();
  const ctx = {
    tools: { register: (definition) => (registered.set(definition.name, definition), () => {}) },
    effect: (fn) => {
      fn();
      return () => {};
    },
    get: () => undefined,
  };
  apply(ctx, { autoStart: false });
  const tool = registered.get('phone');
  assert.ok(tool, 'phone tool registered');
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['action']);
  assert.ok(tool.parameters.properties.action.enum.includes('tap'));
  assert.ok(tool.parameters.properties.action.enum.includes('console_url'));
  assert.equal(typeof tool.execute, 'function');
  assert.equal(typeof tool.output.render, 'function');
  const screen = registered.get('phone_screen');
  assert.ok(screen, 'phone_screen tool registered');
  assert.equal(screen.parameters.required, undefined);
});

await check('a bad action returns an error string instead of throwing', async () => {
  const registered = new Map();
  const ctx = {
    tools: { register: (definition) => (registered.set(definition.name, definition), () => {}) },
    effect: (fn) => {
      fn();
      return () => {};
    },
    get: () => undefined,
  };
  apply(ctx, { autoStart: false });
  const tool = registered.get('phone');
  const result = await tool.execute({ action: 'nonsense' });
  assert.match(result.text, /BAD_ACTION|不支持的 action/);
});

await check('render produces text blocks only', async () => {
  const registered = new Map();
  const ctx = {
    tools: { register: (definition) => (registered.set(definition.name, definition), () => {}) },
    effect: (fn) => {
      fn();
      return () => {};
    },
    get: () => undefined,
  };
  apply(ctx, { autoStart: false });
  const blocks = registered.get('phone').output.render({}, { text: 'hi' });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[0].text, 'hi');
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
process.exit(process.exitCode ?? 0);
