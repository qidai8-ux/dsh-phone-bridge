// The right-sidebar mirror panel.
//
// Two jobs, from the user's request:
//  1. mirror the phone into DSH's right sidebar, and
//  2. narrate what the agent is doing to the phone while it does it, so a
//     person watching never has to guess whether the last tap landed.
//
// It reads the plugin's own same-origin routes (/phone-bridge/*) rather than
// the standalone console: no token to copy, no CORS, no second host.
//
// A tab type registers in two stages, both inside this plugin's effect:
//  1. `ctx.sidebarRightTabs.register({ id, kind, title, guide })` — the type;
//  2. `sidebar.right.pane.tab` / `.title` registrations keyed by that same id.
// `ctx.sidebarRight.openTab(kind)` is what actually opens the tab.

window.__ModuleLoader__.load({
  id: 'dsh-phone-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback, useMemo } = React;

    // The type's identity in the tab system; also the slot key.
    const TYPE_ID = 'dsh-phone-bridge:mirror';
    // The kind users and code open by.
    const TAB_KIND = 'phone-bridge-mirror';
    const API = '/phone-bridge';
    const LABEL = '手机';

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        gap: 8,
        padding: 10,
        boxSizing: 'border-box',
        font: 'inherit',
        color: 'var(--dsw-alias-text-primary)',
      },
      header: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', fontSize: 12, minHeight: 18 },
      dot: (on) => ({
        width: 8,
        height: 8,
        borderRadius: 999,
        flex: 'none',
        background: on ? 'var(--dsw-alias-accent)' : 'var(--dsw-alias-text-tertiary)',
      }),
      meta: { color: 'var(--dsw-alias-text-secondary)', fontSize: 11.5 },
      stage: {
        position: 'relative',
        flex: '1 1 auto',
        minHeight: 140,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        overflow: 'hidden',
      },
      img: {
        display: 'block',
        maxWidth: '100%',
        maxHeight: '100%',
        objectFit: 'contain',
        touchAction: 'none',
        cursor: 'crosshair',
        userSelect: 'none',
        WebkitUserDrag: 'none',
      },
      empty: { padding: 14, textAlign: 'center', fontSize: 12, lineHeight: 1.7, color: 'var(--dsw-alias-text-secondary)' },
      guide: { display: 'flex', flexDirection: 'column', gap: 5, padding: 16, maxWidth: 280, textAlign: 'left', fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-text-secondary)' },
      guideTitle: { color: 'var(--dsw-alias-text-primary)', fontWeight: 600, fontSize: 13, marginBottom: 2 },
      guideReason: { marginTop: 4, fontSize: 11.5, wordBreak: 'break-word' },
      narrate: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 7,
        padding: '7px 9px',
        borderRadius: 8,
        fontSize: 12,
        lineHeight: 1.5,
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-secondary)',
        minHeight: 34,
        boxSizing: 'border-box',
      },
      keys: { display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 },
      btn: {
        padding: '6px 4px',
        fontSize: 12,
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'inherit',
        cursor: 'pointer',
      },
      logList: { overflowY: 'auto', maxHeight: 130, display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5, lineHeight: 1.5 },
      logRow: (ok) => ({
        display: 'flex',
        gap: 6,
        alignItems: 'baseline',
        color: ok ? 'var(--dsw-alias-text-secondary)' : 'var(--dsw-alias-danger)',
      }),
      link: {
        color: 'var(--dsw-alias-accent)',
        fontSize: 11.5,
        textDecoration: 'none',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      err: { color: 'var(--dsw-alias-danger)', fontSize: 11.5 },
    };

    /** Subscribe to the plugin's SSE stream: device state plus base64 frames. */
    function usePhoneStream() {
      const [state, setState] = useState(null);
      const [frame, setFrame] = useState(null);
      const [fps, setFps] = useState(0);
      const esRef = useRef(null);

      useEffect(() => {
        let closed = false;
        let retry = 0;
        let timer = 0;

        const connect = () => {
          if (closed) return;
          let es;
          try {
            es = new EventSource(`${API}/stream`);
          } catch {
            return;
          }
          esRef.current = es;
          es.addEventListener('hello', (e) => {
            try {
              setFps(Number(JSON.parse(e.data)?.fps) || 0);
            } catch {
              /* ignore */
            }
          });
          es.addEventListener('state', (e) => {
            try {
              setState(JSON.parse(e.data));
              retry = 0;
            } catch {
              /* ignore */
            }
          });
          es.addEventListener('frame', (e) => {
            try {
              const d = JSON.parse(e.data);
              setFrame({ src: `data:image/png;base64,${d.png}`, w: d.w, h: d.h, seq: d.seq });
            } catch {
              /* ignore */
            }
          });
          // EventSource retries on its own; when it gives up (CLOSED), rebuild it
          // with a slow backoff so a restarted plugin reconnects on its own.
          es.onerror = () => {
            if (closed) return;
            if (es.readyState === 2 /* CLOSED */) {
              try {
                es.close();
              } catch {
                /* ignore */
              }
              retry = Math.min(retry + 1, 6);
              clearTimeout(timer);
              timer = setTimeout(connect, 1000 * retry);
            }
          };
        };

        connect();
        return () => {
          closed = true;
          clearTimeout(timer);
          try {
            esRef.current?.close();
          } catch {
            /* ignore */
          }
          esRef.current = null;
        };
      }, []);

      return { state, frame, fps };
    }

    async function postJSON(path, body) {
      const res = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      let payload;
      try {
        payload = await res.json();
      } catch {
        payload = { ok: res.ok };
      }
      if (!res.ok || payload?.ok === false) throw new Error(payload?.error || `HTTP ${res.status}`);
      return payload;
    }

    // Turn the common adb failures into one short, actionable line.
    function hintFor(reason) {
      const text = String(reason || '');
      if (/授权|unauthor/i.test(text)) return '在手机上点「允许 USB 调试」，再回来试。';
      if (/锁屏|lock/i.test(text)) return '先解锁手机，再重新连接。';
      if (/离线|offline/i.test(text)) return '重新插线，或改用无线连接。';
      if (/配对|pair/i.test(text)) return '检查 IP、配对端口和 6 位配对码再试。';
      if (/没有检测到手机|no devices|not found/i.test(text)) return '检查数据线和 USB 调试，或用无线连接。';
      return '';
    }

    function Panel() {
      const { state, frame, fps } = usePhoneStream();
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [stale, setStale] = useState(false);
      const imgRef = useRef(null);
      const gesture = useRef(null);
      const lastFrameAt = useRef(0);

      const device = state?.device;
      const connected = Boolean(device?.connected);

      // Coordinates must use the DEVICE's pixels; the mirrored frame is scaled
      // down. Falling back to frame size would land taps at half position, which
      // the phone accepts silently — so we only click once we know the real size.
      const deviceSize = useMemo(
        () => (device?.width && device?.height ? { w: device.width, h: device.height } : null),
        [device?.width, device?.height],
      );

      useEffect(() => {
        if (frame) lastFrameAt.current = Date.now();
      }, [frame]);

      // A frozen picture is worse than no picture: it invites clicks that do
      // nothing. Mark it stale after ~6s of silence.
      useEffect(() => {
        const timer = setInterval(() => {
          setStale(connected && Date.now() - (lastFrameAt.current || Date.now()) > 6000);
        }, 1500);
        return () => clearInterval(timer);
      }, [connected]);

      const toDevice = useCallback(
        (clientX, clientY) => {
          const img = imgRef.current;
          if (!img || !deviceSize) return null;
          const rect = img.getBoundingClientRect();
          if (!rect.width || !rect.height) return null;
          const x = Math.round((clientX - rect.left) * (deviceSize.w / rect.width));
          const y = Math.round((clientY - rect.top) * (deviceSize.h / rect.height));
          return {
            x: Math.min(Math.max(x, 0), deviceSize.w - 1),
            y: Math.min(Math.max(y, 0), deviceSize.h - 1),
          };
        },
        [deviceSize],
      );

      const send = useCallback(
        async (body, label) => {
          if (busy) return;
          setBusy(true);
          setError('');
          try {
            await postJSON('/input', body);
          } catch (err) {
            setError(`${label}失败：${err.message}`);
          } finally {
            setBusy(false);
          }
        },
        [busy],
      );

      const onPointerDown = (ev) => {
        if (!connected || !deviceSize || busy) return;
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        const point = toDevice(ev.clientX, ev.clientY);
        if (!point) return;
        gesture.current = { sx: ev.clientX, sy: ev.clientY, t0: Date.now(), start: point, moved: false };
        try {
          ev.currentTarget.setPointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
      };

      const onPointerMove = (ev) => {
        const g = gesture.current;
        if (!g) return;
        if (Math.hypot(ev.clientX - g.sx, ev.clientY - g.sy) >= 10) g.moved = true;
        if (g.moved) ev.preventDefault();
      };

      const onPointerUp = (ev) => {
        const g = gesture.current;
        gesture.current = null;
        if (!g) return;
        const point = toDevice(ev.clientX, ev.clientY) ?? g.start;
        const dist = Math.hypot(ev.clientX - g.sx, ev.clientY - g.sy);
        const held = Date.now() - g.t0;
        if (dist < 10 && !g.moved) {
          if (held < 400) send({ action: 'tap', x: g.start.x, y: g.start.y }, '点击');
          else send({ action: 'long_press', x: g.start.x, y: g.start.y, duration: Math.min(Math.max(held, 600), 3000) }, '长按');
          return;
        }
        send(
          {
            action: 'swipe',
            x: g.start.x,
            y: g.start.y,
            x2: point.x,
            y2: point.y,
            duration: Math.min(Math.max(Math.round(held), 80), 1500),
          },
          '滑动',
        );
      };

      const current = state?.current;
      const events = state?.events ?? [];
      const last = events.length > 0 ? events[events.length - 1] : null;
      const consoleUrl = state?.console?.url;

      const keys = [
        ['返回', { action: 'key', key: 'back' }],
        ['桌面', { action: 'key', key: 'home' }],
        ['多任务', { action: 'key', key: 'recents' }],
        ['唤醒', { action: 'wake' }],
      ];

      return h(
        'div',
        { style: S.root, 'data-phone-panel': '1' },
        // Header: connection facts at a glance.
        h(
          'div',
          { style: S.header },
          h('span', { style: S.dot(connected) }),
          h('span', { style: { fontWeight: 600 } }, connected ? LABEL + '已连接' : LABEL + '未连接'),
          device?.model && h('span', { style: S.meta }, device.model),
          device?.width && device?.height && h('span', { style: S.meta }, `${device.width}×${device.height}`),
          typeof device?.battery?.level === 'number' && h('span', { style: S.meta }, `${device.battery.level}%`),
          h('span', { style: { ...S.meta, marginLeft: 'auto' } }, fps > 0 ? `${fps} 帧/秒` : '—'),
        ),

        // The narration line — the heart of the request: control is never silent.
        h(
          'div',
          { style: S.narrate, role: 'status', 'aria-live': 'polite' },
          h('span', { style: { flex: 'none' } }, current ? '⏳' : last ? (last.ok ? '✓' : '✕') : '·'),
          h(
            'span',
            { style: { flex: '1 1 auto', wordBreak: 'break-word' } },
            current
              ? `正在${current.text}…`
              : last
                ? `${last.text}${last.detail ? ` — ${last.detail}` : ''}`
                : '等待操作',
          ),
          busy && h('span', { style: S.meta }, '发送中'),
        ),

        // The mirror itself.
        h(
          'div',
          { style: S.stage },
          frame && connected && !stale
            ? h('img', {
                ref: imgRef,
                src: frame.src,
                alt: '手机屏幕镜像',
                draggable: false,
                style: S.img,
                onPointerDown,
                onPointerMove,
                onPointerUp,
                onPointerCancel: () => {
                  gesture.current = null;
                },
                onDragStart: (e) => e.preventDefault(),
                onContextMenu: (e) => e.preventDefault(),
              })
            : h(
                'div',
                connected || stale ? { style: S.empty } : { style: S.guide },
                connected
                  ? stale
                    ? '画面已暂停（手机可能锁屏了）。点「唤醒」试试。'
                    : '正在获取画面…'
                  : [
                      h('div', { style: S.guideTitle }, '连接手机'),
                      h('div', null, '1. 打开「开发者选项 → USB 调试」'),
                      h('div', null, '2. 用数据线连电脑，手机上点「允许」'),
                      h('div', null, '3. 无线或配对在控制台里操作'),
                      h('div', { style: S.guideReason }, hintFor(device?.reason) || device?.reason || '没有检测到手机。请检查数据线和 USB 调试。'),
                    ],
              ),
        ),

        h(
          'div',
          { style: S.keys },
          ...keys.map(([label, body]) =>
            h(
              'button',
              {
                key: label,
                type: 'button',
                style: { ...S.btn, opacity: connected && !busy ? 1 : 0.5 },
                disabled: !connected || busy,
                onClick: () => send(body, label),
              },
              label,
            ),
          ),
        ),

        error && h('div', { style: S.err }, error),

        events.length > 0 &&
          h(
            'div',
            { style: S.logList },
            ...events
              .slice()
              .reverse()
              .map((e) =>
                h(
                  'div',
                  { key: e.id ?? `${e.at}-${e.text}`, style: S.logRow(e.ok) },
                  h('span', { style: { flex: 'none' } }, e.ok ? '✓' : '✕'),
                  h(
                    'span',
                    { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: e.text },
                    e.text,
                  ),
                  typeof e.ms === 'number' && e.ms >= 0
                    ? h('span', { style: { flex: 'none', opacity: 0.7 } }, `${e.ms}ms`)
                    : null,
                ),
              ),
          ),

        consoleUrl &&
          h(
            'a',
            { style: S.link, href: consoleUrl, target: '_blank', rel: 'noreferrer', title: consoleUrl },
            '在手机浏览器里打开控制台 ↗',
          ),
      );
    }

    function PanelTitle() {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, '📱');
    }

    // Captured in apply(); the open button reads it at click time.
    let CTX = null;

    /** A header utility that opens the mirror tab. */
    function makeOpenButton() {
      return function PhoneMirrorButton() {
        const open = useCallback(() => {
          try {
            if (CTX?.sidebarRight && typeof CTX.sidebarRight.openTab === 'function') {
              CTX.sidebarRight.openTab(TAB_KIND);
            }
          } catch (error) {
            console.warn('[phone-bridge] openTab failed', error);
          }
        }, []);
        return h(
          'button',
          {
            type: 'button',
            title: '手机镜像',
            'aria-label': '打开手机镜像面板',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '4px 8px',
              fontSize: 12,
              borderRadius: 7,
              border: '1px solid var(--dsw-alias-border-secondary)',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
            },
            onClick: open,
          },
          '📱',
        );
      };
    }

    return {
      // Declare every service apply() touches so the host guarantees they are
      // mounted. Relying on late retries here made the tab registrations land
      // outside apply's context and silently do nothing.
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        CTX = ctx;

        // Register the tab type. Deliberately NO 'guide' entry: adding one
        // changes the right sidebar's default-page rule (1 entry opens it
        // directly; 2 entries open the guide instead), which displaced the
        // user's existing sidebar tabs.
        if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
          ctx.effect(
            () => ctx.sidebarRightTabs.register({
              id: TYPE_ID,
              kind: TAB_KIND,
              multiple: false,
              priority: 'extension',
              title: () => LABEL,
            }),
            'phone-bridge: tab type',
          );
        }

        // Tab body, chip label, and a header entry point. Slot key is the
        // registration id (not the kind) — that is the contract TabSlot uses.
        if (ctx.slots && typeof ctx.slots.inject === 'function') {
          ctx.effect(
            () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
              name: 'sidebar.right.pane.tab',
              key: TYPE_ID,
            }, Panel)),
            'phone-bridge: tab body',
          );
          ctx.effect(
            () => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
              name: 'sidebar.right.pane.tab.title',
              key: TYPE_ID,
            }, PanelTitle)),
            'phone-bridge: tab title',
          );
          ctx.effect(
            () => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
              name: 'conversation.session.header.utilities',
              id: TYPE_ID,
              order: 60,
            }, makeOpenButton())),
            'phone-bridge: open button',
          );
        }
      },
    };
  },
});
