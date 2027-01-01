// Control activity: what the agent is doing to the phone, right now.
//
// The side panel shows a live "正在点击 (540, 1200)…" style line so a person
// watching the screen always knows what the automation just did, which step it
// is on, and whether it worked. That record is also what makes a run reviewable
// afterwards: a bounded ring buffer of the last N actions with their outcome.
//
// Only plugin-side state — nothing here is written to the session log.

const MAX_EVENTS = 60;

/** Human labels for the wire actions, in the user's language. */
const ACTION_LABELS = {
  status: '读取设备状态',
  screenshot: '截图',
  tap: '点击',
  swipe: '滑动',
  long_press: '长按',
  key: '按键',
  text: '输入文字',
  open_app: '打开应用',
  stop_app: '关闭应用',
  list_apps: '列出应用',
  wake: '点亮屏幕',
  sleep: '熄灭屏幕',
  connect: '连接设备',
  shell: '执行命令',
  console_url: '获取控制台地址',
};

const KEY_LABELS = {
  back: '返回',
  home: '桌面',
  recents: '多任务',
  power: '电源',
  volume_up: '音量+',
  volume_down: '音量-',
  enter: '回车',
  delete: '退格',
  wakeup: '唤醒',
  sleep: '熄屏',
  menu: '菜单',
  notification: '通知栏',
  camera: '相机',
  search: '搜索',
  tab: 'Tab',
};

/**
 * One line describing an action, e.g. `点击 (540, 1200)`, `按键 返回`,
 * `打开应用 微信`. Kept short because it is rendered in a cramped panel.
 */
export function describeAction(action, args = {}) {
  const label = ACTION_LABELS[action] ?? action;
  switch (action) {
    case 'tap':
      return `${label} (${args.x}, ${args.y})`;
    case 'swipe':
      return `滑动 (${args.x}, ${args.y}) → (${args.x2}, ${args.y2})`;
    case 'long_press':
      return `长按 (${args.x}, ${args.y})`;
    case 'key':
      return `按键 ${KEY_LABELS[args.key] ?? args.key ?? '?'}`;
    case 'text': {
      const text = String(args.text ?? '');
      const shown = text.length > 16 ? `${text.slice(0, 16)}…` : text;
      return `输入「${shown}」`;
    }
    case 'open_app':
      return `打开应用 ${args.package ?? ''}`.trim();
    case 'stop_app':
      return `关闭应用 ${args.package ?? ''}`.trim();
    case 'shell': {
      const cmd = String(args.cmd ?? '');
      return `执行命令 ${cmd.length > 24 ? `${cmd.slice(0, 24)}…` : cmd}`;
    }
    case 'status':
    case 'screenshot':
    case 'list_apps':
    case 'wake':
    case 'sleep':
    case 'console_url':
      return label;
    default:
      return label;
  }
}

export class ActivityLog {
  constructor() {
    this.events = [];
    this.seq = 0;
    this.current = undefined; // the in-flight action, if any
    this.listeners = new Set();
    this.connected = false;
    this.reason = undefined;
  }

  /** Subscribe to changes; returns the unsubscribe function. */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot());
      } catch {
        /* a broken subscriber must not break control */
      }
    }
  }

  /** Mark an action as started; the panel shows this as "进行中". */
  begin(action, args) {
    this.current = {
      id: ++this.seq,
      action,
      text: describeAction(action, args),
      startedAt: Date.now(),
    };
    this.emit();
    return this.current.id;
  }

  /** Settle the current action with its outcome. */
  end(id, ok, detail) {
    if (!this.current || this.current.id !== id) return;
    const entry = {
      ...this.current,
      ok,
      detail: detail === undefined ? undefined : String(detail).slice(0, 200),
      ms: Date.now() - this.current.startedAt,
    };
    this.current = undefined;
    this.events.push(entry);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.emit();
  }

  /** Record a non-input event (connection change, device unplugged, …). */
  note(text, level = 'info') {
    this.events.push({ id: ++this.seq, action: 'note', text, level, ok: level !== 'error', at: Date.now() });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.emit();
  }

  setConnection(connected, reason, serial) {
    if (this.connected === connected && this.reason === reason && this.serial === serial) return;
    this.connected = connected;
    this.reason = reason;
    this.serial = serial;
    this.emit();
  }

  /** Plain JSON for the wire: no functions, no Dates, bounded. */
  snapshot() {
    return {
      connected: this.connected,
      reason: this.reason,
      serial: this.serial,
      current: this.current ? { text: this.current.text, startedAt: this.current.startedAt } : null,
      events: this.events.slice(-20).map((e) => ({
        id: e.id,
        text: e.text,
        ok: e.ok,
        level: e.level,
        detail: e.detail,
        ms: e.ms,
        at: e.at ?? undefined,
      })),
      last: this.events.length > 0 ? this.events[this.events.length - 1] : null,
    };
  }
}
