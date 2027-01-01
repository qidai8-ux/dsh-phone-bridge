// Render-level verification of the sidebar panel.
//
// Runs the real client bundle in a minimal React stand-in and asserts the tree
// it produces, so a broken render path fails here instead of silently producing
// an empty sidebar tab. No browser and no DSH page needed.
//
//   node test/render.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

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

/** A React stand-in: createElement plus hooks that evaluate immediately. */
function makeReact() {
  return {
    createElement: (type, props, ...kids) => ({
      type,
      props: { ...(props || {}), children: kids.flat(Infinity) },
    }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  };
}

/** Load the bundle and return its registration plus captured slot registrations. */
function loadClient(React) {
  const src = readFileSync(join(ROOT, 'client.js'), 'utf8');
  const sandbox = { window: { __ModuleLoader__: { load: (reg) => { sandbox.__reg = reg; } } }, console, require: () => React };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  const regs = [];
  const mod = sandbox.__reg.factory(() => React);
  mod.apply({
    effect: (fn) => {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    slots: {
      inject: (key, cb) => {
        cb();
        return () => {};
      },
      register: (opts, Component) => {
        regs.push({ kind: 'slot', opts, Component });
        return () => {};
      },
    },
    sidebarRightTabs: {
      register: (definition) => {
        regs.push({ kind: 'type', definition });
        return () => {};
      },
    },
    sidebarRight: { openTab: () => {} },
  });
  return { sandbox, regs };
}

/** Flatten a rendered tree into a node list. */
function flatten(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  out.push(node);
  flatten(node.props?.children, out);
  return out;
}

const React = makeReact();
const { sandbox, regs } = loadClient(React);

check('the bundle registers through the loader with its package id', () => {
  assert.equal(sandbox.__reg.id, 'dsh-phone-bridge');
  assert.equal(typeof sandbox.__reg.factory, 'function');
});

check('apply() declares the sidebar services it needs', () => {
  const mod = sandbox.__reg.factory(() => React);
  // Arrays created inside the vm realm are not reference-equal across realms.
  // All services touched by apply() must be declared so the host mounts them.
  const injected = [...mod.inject].join(',');
  assert.ok(injected.includes('slots'), 'slots must be injected');
  assert.ok(injected.includes('sidebarRightTabs'), 'tab registry must be injected');
  assert.ok(injected.includes('sidebarRight'), 'sidebar controller must be injected');
});

check('the tab type registers before its body', () => {
  const typeIndex = regs.findIndex((r) => r.kind === 'type');
  const bodyIndex = regs.findIndex((r) => r.opts?.name === 'sidebar.right.pane.tab');
  assert.ok(typeIndex >= 0, 'no tab type registered');
  assert.ok(bodyIndex >= 0, 'no tab body registered');
  assert.ok(typeIndex < bodyIndex, 'the type must exist before the body refers to it');
});

check('the tab type has a kind, an id and a title', () => {
  const type = regs.find((r) => r.kind === 'type').definition;
  assert.equal(type.kind, 'phone-bridge-mirror');
  assert.match(type.id, /^dsh-phone-bridge:/);
  assert.equal(type.priority, 'extension');
  assert.equal(typeof type.title, 'function');
  assert.equal(type.title(), '手机');
});

check('the body and title are keyed by the type id', () => {
  const typeId = regs.find((r) => r.kind === 'type').definition.id;
  const body = regs.find((r) => r.opts?.name === 'sidebar.right.pane.tab');
  const title = regs.find((r) => r.opts?.name === 'sidebar.right.pane.tab.title');
  assert.equal(body.opts.key, typeId);
  assert.equal(title.opts.key, typeId);
});

check('an entry point exists in the conversation header', () => {
  const entry = regs.find((r) => r.opts?.name === 'conversation.session.header.utilities');
  assert.ok(entry, 'no header utility registered');
  assert.equal(typeof entry.Component, 'function');
});

// ---- render the panel ---------------------------------------------------

const body = regs.find((r) => r.opts?.name === 'sidebar.right.pane.tab');
const tree = body.Component({});
const nodes = flatten(tree);
const text = nodes
  .map((n) => (Array.isArray(n.props?.children) ? n.props.children.filter((c) => typeof c === 'string').join('') : ''))
  .join('|');

check('the panel renders a container', () => {
  assert.equal(tree.type, 'div');
  assert.equal(tree.props['data-phone-panel'], '1');
});

check('the narration line is an aria-live status region', () => {
  const status = nodes.find((n) => n.props?.role === 'status');
  assert.ok(status, 'no role=status region');
  assert.equal(status.props['aria-live'], 'polite');
});

check('the panel shows the device header and a placeholder state', () => {
  assert.match(text, /手机未连接|手机已连接/);
  assert.match(text, /没有检测到手机|正在获取画面|画面已暂停/);
});

check('the key row offers back, home, recents and wake', () => {
  const buttons = nodes.filter((n) => n.type === 'button');
  const labels = buttons.map((b) => b.props.children?.[0]);
  assert.deepEqual(labels, ['返回', '桌面', '多任务', '唤醒']);
});

check('the key buttons are disabled while no phone is connected', () => {
  const buttons = nodes.filter((n) => n.type === 'button');
  assert.ok(buttons.every((b) => b.props.disabled === true), 'buttons must not be clickable with no device');
});

check('the title chip renders its glyph', () => {
  const title = regs.find((r) => r.opts?.name === 'sidebar.right.pane.tab.title');
  const titleNodes = flatten(title.Component({}));
  assert.ok(titleNodes.some((n) => String(n.props?.children).includes('📱')), 'title shows no glyph');
});

check('a render with no stream data does not throw', () => {
  // The panel must survive its first paint before EventSource delivers anything.
  assert.doesNotThrow(() => flatten(body.Component({})));
});

check('a missing service is guarded so apply() never throws', () => {
  // Regression: an unguarded `ctx.slots.x` throw blanks the whole slot entry.
  // Services are declared via inject, but a defensive guard costs nothing.
  const src = readFileSync(join(ROOT, 'client.js'), 'utf8');
  const sandbox2 = { window: { __ModuleLoader__: { load: (reg) => { sandbox2.__reg = reg; } } }, console, require: () => React };
  vm.createContext(sandbox2);
  vm.runInContext(src, sandbox2);
  const mod = sandbox2.__reg.factory(() => React);

  const ctx = {
    effect: (fn) => {
      const d = fn();
      return typeof d === 'function' ? d : () => {};
    },
    // All services absent.
  };
  assert.doesNotThrow(() => mod.apply(ctx), 'apply must not throw when a service is absent');
});

check('the panel registers no guide entry so existing sidebar pages stay intact', () => {
  // Regression: adding a guide entry changed the right sidebar's default-page
  // rule (1 entry opens directly, 2 open the guide), displacing existing tabs.
  const src = readFileSync(join(ROOT, 'client.js'), 'utf8');
  assert.ok(!/guide:\s*\[/.test(src), 'must not contribute a guide card');
});

check('the open button reads the captured context at click time', () => {
  // Regression: reading ctx.sidebarRight through a detached/async closure left
  // the button inert. CTX is captured in apply() and read synchronously.
  const src = readFileSync(join(ROOT, 'client.js'), 'utf8');
  assert.match(src, /CTX = ctx/);
  assert.match(src, /CTX\.sidebarRight/);
  assert.match(src, /openTab\(TAB_KIND\)/);
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`);
