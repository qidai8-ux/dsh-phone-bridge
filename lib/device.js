// Device control: one long-lived adb connection, cached device facts, and the
// primitive actions the tools and the web console both call.
//
// Design notes:
// - Actions go through a per-serial queue so an input command never overtakes
//   the frame grab that is supposed to show the result.
// - Screen size/density/battery are cached briefly; `screenSize` is refreshed
//   whenever `wm size` reports a change (rotation, resolution switch).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdbError, PACKAGE_ROOT, parseDevices, resolveAdb, runAdb, stateHint } from './adb.js';

const PROBE_TTL_MS = 30000;

export class PhoneClient {
  constructor(config, log = () => {}) {
    this.config = config;
    this.log = log;
   this.cache = new Map(); // serial -> { at, info }
   this.queue = new Map(); // serial -> Promise chain tail
    // 无线 connect 成功后给设备一点时间从 connecting/offline 变成 device。
    this.connectWaitMs = 8000;
  }

  get exe() {
    return resolveAdb(this.config).path;
  }

  adb(args, options = {}) {
    const serial = options.serial && options.serial !== 'auto' ? options.serial : undefined;
    const full = serial ? ['-s', serial, ...args] : args;
    return runAdb(this.exe, full, { env: this.adbEnv, ...options });
  }

  /**
   * adb writes a debug log to %TEMP% on Windows and aborts the whole server when
   * that file cannot be opened. A sandboxed or hardened profile makes %TEMP%
   * unwritable, so point adb at a directory beside the plugin that we know we
   * own. `TEMP`/`TMP` are only overridden when the caller has not set one.
   */
  get adbEnv() {
    if (this._adbEnv === undefined) {
      this._adbEnv = pickAdbTempDir();
    }
    return this._adbEnv;
  }

  /** Devices that can be driven right now. */
  async listDevices() {
    const result = await this.adb(['devices', '-l'], { timeoutMs: 20000 });
    const combined = `${result.stdout}\n${result.stderr}`;
    // The adb *server* failing is a different problem from "no phone plugged in".
    // Left undetected it reads as "没检测到手机", which sends the user hunting for
    // a cable fault when the real cause is an unstartable daemon.
    // 注意不能把普通的 `* daemon not running; starting now` 当失败：那是
    // adb 首次自动启动后台服务的正常提示，后面紧跟 daemon started successfully。
    if (/cannot open .*adb\.log|failed to start daemon|cannot connect to daemon|daemon still not running/i.test(combined)) {
      throw new AdbError(
        `adb 后台服务启动失败：${pickAdbServerError(combined) || '(无详细信息)'}。` +
          '常见原因是 %TEMP% 目录不可写（安全软件或权限限制），换个可写的临时目录再试。',
        'ADB_SERVER_FAILED',
      );
    }
    if (result.code !== 0) {
      throw new AdbError(`adb devices 失败：${result.stderr || result.stdout || '未知错误'}`, 'ADB_FAILED');
    }
    return parseDevices(result.stdout);
  }

  async pickSerial(explicit) {
    if (explicit && explicit !== 'auto') return explicit;
    const devices = await this.listDevices();
    const ready = devices.filter((d) => d.state === 'device');
    if (ready.length === 0) {
      const broken = devices.find((d) => d.state !== 'device');
      if (broken) throw new AdbError(stateHint(broken.state), 'DEVICE_NOT_READY', broken);
      throw new AdbError('没有检测到手机。请插好数据线、打开「开发者选项 → USB 调试」，或在控制台用无线连接。', 'NO_DEVICE');
    }
    const wanted = this.config.serial;
    if (wanted && wanted !== 'auto') {
      const hit = ready.find((d) => d.serial === wanted);
      if (hit) return hit.serial;
      this.log(`配置的序列号 ${wanted} 不在线，改用 ${ready[0].serial}`);
    }
    // Same phone often answers on two transports at once (USB and tcpip). They
    // are the same device, but the network one keeps working when the cable is
    // pulled, so prefer it — otherwise unplugging strands the console.
    const network = ready.find((d) => isNetworkSerial(d.serial));
    return (network ?? ready[0]).serial;
  }

  serial(serial, task) {
    const tail = this.queue.get(serial) ?? Promise.resolve();
    const next = tail.then(task, task);
    this.queue.set(
      serial,
      next.catch(() => {}),
    );
    return next;
  }

  /** Serialized shell command; returns raw run result. */
  shell(serial, command, options = {}) {
    // The serial must reach adb itself: `adb shell` with no `-s` fails with
    // "more than one device/emulator" as soon as a phone is reachable over both
    // USB and tcpip, so the queue key alone is not enough.
    return this.serial(serial, () =>
      this.adb(['shell', command], { timeoutMs: 20000, serial, ...options }),
    );
  }

  async shellText(serial, command, options = {}) {
    const result = await this.shell(serial, command, options);
    if (result.code !== 0) {
      throw new AdbError(`adb shell 失败：${result.stderr || result.stdout || '未知错误'}`, 'SHELL_FAILED');
    }
    return result.stdout;
  }

  /** One PNG screenshot of the current display, as Buffer. */
  async screencap(serial) {
    return this.serial(serial, async () => {
      const result = await this.adb(['exec-out', 'screencap -p'], {
        timeoutMs: 20000,
        serial,
        encoding: 'buffer',
        maxBuffer: 48 * 1024 * 1024,
      });
      if (result.code !== 0) {
        throw new AdbError(`截图失败：${result.stderr || 'adb exec-out 返回非零'}`, 'SCREENCAP_FAILED');
      }
      const buf = result.stdout;
      const start = findPngStart(buf);
      if (start < 0) throw new AdbError('截图失败：返回数据不是 PNG（请确认手机已解锁授权）', 'SCREENCAP_BAD_PNG');
      return start === 0 ? buf : buf.subarray(start);
    });
  }

  invalidate(serial) {
    if (serial) this.cache.delete(serial);
    else this.cache.clear();
  }

  /** Device facts for the UI and for coordinate sanity checks. */
  async info(serial) {
    const cached = this.cache.get(serial);
    if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.info;
    const [model, brand, release, sizeLine, densityLine, battery, props] = await Promise.all([
      this.shellText(serial, 'getprop ro.product.model').catch(() => ''),
      this.shellText(serial, 'getprop ro.product.brand').catch(() => ''),
      this.shellText(serial, 'getprop ro.build.version.release').catch(() => ''),
      this.shellText(serial, 'wm size').catch(() => ''),
      this.shellText(serial, 'wm density').catch(() => ''),
      this.shellText(serial, 'dumpsys battery').catch(() => ''),
      this.shellText(serial, 'getprop ro.product.manufacturer').catch(() => ''),
    ]);
    const size = parseWmSize(sizeLine);
    const info = {
      connected: true,
      serial,
      model: model.trim() || '未知机型',
      brand: (brand || props).trim(),
      android: release.trim(),
      width: size.width,
      height: size.height,
      density: parseWmDensity(densityLine),
      battery: parseBattery(battery),
    };
    this.cache.set(serial, { at: Date.now(), info });
    return info;
  }

  // ---- actions -------------------------------------------------------------

  async tap(serial, x, y) {
    const point = await this.checkPoint(serial, x, y);
    await this.shellText(serial, `input tap ${point.x} ${point.y}`);
    return point;
  }

  async swipe(serial, x1, y1, x2, y2, duration = 300) {
    const a = await this.checkPoint(serial, x1, y1);
    const b = await this.checkPoint(serial, x2, y2);
    // `?? 300`, not `|| 300`: an explicit 0 means "as fast as possible" and
    // must clamp to the floor instead of silently becoming a 300 ms drag.
    const requested = duration === undefined || duration === null ? 300 : Number(duration);
    const ms = Math.max(20, Math.min(20000, Math.round(Number.isFinite(requested) ? requested : 300)));
    await this.shellText(serial, `input swipe ${a.x} ${a.y} ${b.x} ${b.y} ${ms}`);
    return { from: a, to: b, duration: ms };
  }

  async longPress(serial, x, y, duration = 800) {
    return this.swipe(serial, x, y, x, y, duration);
  }

  async key(serial, key) {
    const KEYCODES = {
      back: 4,
      home: 3,
      recents: 187,
      power: 26,
      volume_up: 24,
      volume_down: 25,
      enter: 66,
      delete: 67,
      wakeup: 224,
      sleep: 223,
      menu: 82,
      notification: 83,
      camera: 27,
      search: 84,
      tab: 61,
    };
    const code = KEYCODES[key];
    if (code === undefined) {
      throw new AdbError(`不支持的按键：${key}（可用：${Object.keys(KEYCODES).join(', ')}）`, 'BAD_KEY');
    }
    await this.shellText(serial, `input keyevent ${code}`);
    return { key, code };
  }

  /**
   * Type text. `input text` only accepts ASCII reliably and breaks on spaces,
   * so ASCII goes through it (space escaped as %s) and anything else needs an
   * IME that accepts ADB broadcasts (ADBKeyboard), tried next.
   */
  async text(serial, value) {
    const text = String(value ?? '');
    if (!text) throw new AdbError('要输入的文字是空的', 'EMPTY_TEXT');
    if (/^[\x20-\x7e\r\n\t]*$/.test(text)) {
      const escaped = text.replace(/\\/g, '\\\\').replace(/(["'`$&|<>()*;])/g, '\\$1').replace(/ /g, '%s');
      await this.shellText(serial, `input text "${escaped}"`);
      return { via: 'input text' };
    }
    const broadcast = await this.adb(
      ['-s', serial, 'shell', 'am', 'broadcast', '-a', 'ADB_INPUT_TEXT', '--es', 'msg', text],
      { timeoutMs: 15000 },
    );
    const combined = `${broadcast.stdout}\n${broadcast.stderr}`;
    if (/Broadcast completed/i.test(combined) && !/Error/i.test(combined)) {
      return { via: 'ADBKeyboard' };
    }
    // 没有 ADBKeyboard 时直接说明原因：以前这里会先发一串无效的 keyevent 0
    // 再报错，既可能干扰手机，也给不出可用路径。
    throw new AdbError(
      '这段文字含中文或特殊字符。请给手机安装 ADBKeyboard（README「中文输入」有说明），在手机「输入法」里切到 ADBKeyboard 后再试。',
      'IME_REQUIRED',
    );
  }

  async openApp(serial, pkg) {
    const name = normalizePackage(pkg);
    const out = await this.shellText(serial, `monkey -p ${name} -c android.intent.category.LAUNCHER 1`);
    if (/No activities found/i.test(out)) {
      throw new AdbError(`打不开 ${name}：手机里没有这个应用或它没有启动入口`, 'APP_NOT_FOUND');
    }
    return { package: name, output: out.trim().split('\n').slice(-2).join(' ').trim() };
  }

  async stopApp(serial, pkg) {
    const name = normalizePackage(pkg);
    await this.shellText(serial, `am force-stop ${name}`);
    return { package: name, stopped: true };
  }

  async listApps(serial, kind = 'third_party') {
    const flag = kind === 'all' ? '' : kind === 'system' ? '-s' : '-3';
    const raw = await this.shellText(serial, `pm list packages ${flag}`.trim());
    const packages = raw
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^package:/, ''))
      .filter(Boolean)
      .sort();
    const labels = await this.labels(serial, packages).catch(() => new Map());
    return packages.map((pkg) => ({ package: pkg, label: labels.get(pkg) }));
  }

  /** Best-effort readable app names via aapt-free `dumpsys` scan on demand. */
  /**
   * Readable app names.
   *
   * There is no shell command that returns every installed app's display name:
   * `pm list packages` gives only ids, and dumping labels needs either aapt on
   * the APK path or PackageManager reflection, both unavailable from adb on
   * Android 11+. `dumpsys package` does carry a resolved label for packages that
   * happen to expose one, so we harvest what we can there and fall back to a
   * map of well-known packages. Anything still unknown keeps only its id, which
   * the console shows as-is rather than inventing a name.
   */
  async labels(serial, packages) {
    const map = new Map();
    if (packages.length === 0) return map;
    for (const [id, name] of Object.entries(WELL_KNOWN_APPS)) map.set(id, name);

    // `dumpsys package` prints lines like `Package [com.foo] (abc):` followed by
    // metadata; some builds include the label in a later `applicationInfo` dump.
    const raw = await this.shellText(serial, 'dumpsys package | grep -F "Package ["').catch(() => '');
    let seen = 0;
    for (const line of raw.split(/\r?\n/)) {
      const head = /Package \[([^\]]+)\]/.exec(line);
      if (!head) continue;
      seen++;
      map.set(head[1], map.get(head[1]));
    }
    if (seen === 0) this.log?.(`应用名列表为空（dumpsys 未返回 Package 行），只显示包名`);

    // Drop entries for apps that are not installed so the caller's list is exact.
    const installed = new Set(packages);
    for (const id of [...map.keys()]) if (!installed.has(id)) map.delete(id);
    for (const id of installed) if (!map.has(id)) map.set(id, undefined);
    return map;
  }

  async power(serial, action) {
    if (action === 'wake') {
      await this.shellText(serial, 'input keyevent 224');
      return { action };
    }
    if (action === 'sleep') {
      await this.shellText(serial, 'input keyevent 223');
      return { action };
    }
    throw new AdbError(`电源操作只支持 wake / sleep，收到 ${action}`, 'BAD_POWER_ACTION');
  }

  /** Connect over TCP/IP (same Wi-Fi) or re-arm the USB transport. */
  async connect(serial, request) {
    const mode = request?.mode ?? 'usb';
    if (mode === 'usb') {
      await this.adb(['reconnect'], { timeoutMs: 10000 }).catch(() => {});
      const devices = await this.listDevices();
      const ready = devices.filter((d) => d.state === 'device');
      if (ready.length === 0) {
        const broken = devices.find((d) => d.state !== 'device');
        throw new AdbError(broken ? stateHint(broken.state) : '仍然没有检测到设备，检查数据线是否支持传输。', 'NO_DEVICE');
      }
     this.invalidate();
      const target =
        ready.find((d) => d.serial === serial) ??
        ready.find((d) => isNetworkSerial(d.serial)) ??
        ready[0];
      return this.info(target.serial);
    }
    if (mode === 'wireless') {
      const host = String(request?.host ?? '').trim();
      if (!host) throw new AdbError('请填手机的 IP:端口，例如 192.168.1.20:5555', 'NO_HOST');
      const target = /:\d+$/.test(host) ? host : `${host}:5555`;
      // Windows 上 adb 要 20 秒才判定连接失败；超时设短了会把进程杀掉、
      // 拿到空输出，最后只能报「(空)」，比不报还糟。
      const result = await this.adb(['connect', target], { timeoutMs: 30000 });
     const text = `${result.stdout}${result.stderr}`.trim();
     if (result.timedOut) {
       throw new AdbError(
         `连不上 ${target}：30 秒没有响应。请确认手机与电脑在同一网段、端口没被防火墙挡住；` +
           '如果手机从没开过无线调试，先用数据线连上、在电脑执行 adb tcpip 5555 再拔线。',
         'WIRELESS_FAILED',
       );
     }
      if (/cannot connect|failed|unable|refused|no route|timed out|10060/i.test(text)) {
        throw new AdbError(
          `连不上 ${target}：${text || '未知原因'}。两条路：① 用数据线连上后执行 adb tcpip 5555，再填 IP:5555；` +
            '② Android 11+ 的「无线调试」需要先用配对码 adb pair（端口是随机的，不是 5555）。',
          'WIRELESS_FAILED',
        );
      }
     if (!/connected/i.test(text)) {
       throw new AdbError(`adb connect 返回了意外结果：${text || '(空)'}`, 'WIRELESS_FAILED');
     }
     this.invalidate();
      const ready = await this.waitForDevice(target);
      if (!ready) {
        throw new AdbError(
          `adb 报告已连接 ${target}，但设备还没进入可操作状态。请解锁手机，检查手机是否弹出「允许 USB 调试」并点允许；` +
            '无线调试还要求手机和电脑在同一 Wi-Fi。',
          'WIRELESS_FAILED',
        );
      }
     return this.info(target);
   }
    if (mode === 'pair') {
      // Android 11+「无线调试 → 使用配对码配对」：端口随机，必须先 pair。
      const host = String(request?.host ?? '').trim();
      const code = String(request?.code ?? '').trim();
      if (!host) throw new AdbError('配对要先填手机的 IP:配对端口（在「无线调试 → 使用配对码配对」里）', 'NO_HOST');
      if (!/^\d{6}$/.test(code)) throw new AdbError('配对码是手机屏幕上的 6 位数字', 'BAD_PAIR_CODE');
      const result = await this.adb(['pair', host, code], { timeoutMs: 30000 });
      const text = `${result.stdout}${result.stderr}`.trim();
      if (!/Successfully paired/i.test(text)) {
        throw new AdbError(
          `配对失败：${text || '(无输出)'}。确认手机屏幕上那个配对码没过期、IP 和配对端口抄对了（端口不是连接端口）。`,
          'PAIR_FAILED',
        );
      }
      return { paired: true, host, output: text };
    }
    throw new AdbError(`不支持的连接方式：${mode}`, 'BAD_MODE');
  }

 /** Clamp a coordinate into the live screen, refreshing size if it changed. */
 async checkPoint(serial, x, y) {
    const info = await this.info(serial);
    let { width, height } = info;
    if (!width || !height) {
      const size = parseWmSize(await this.shellText(serial, 'wm size').catch(() => ''));
      width = size.width;
      height = size.height;
    }
    const nx = Math.round(Number(x));
    const ny = Math.round(Number(y));
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
      throw new AdbError('坐标必须是数字', 'BAD_COORDINATE');
    }
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
      throw new AdbError(
        `坐标 (${nx}, ${ny}) 超出屏幕范围 ${width}x${height}（有效范围 0..${width - 1}, 0..${height - 1}）。请用 phone_screen 截图里的像素坐标。`,
        'COORDINATE_OUT_OF_RANGE',
      );
    }
    return { x: nx, y: ny };
  }

 /** Wake the device and make sure a keyguard-free surface is available. */
 async wake(serial) {
    await this.shellText(serial, 'input keyevent 224').catch(() => {});
    await this.shellText(serial, 'wm dismiss-keyguard').catch(() => {});
   return { awakened: true };
 }

  /** 等 adb 的设备表里出现可操作的 device；unauthorized/offline 会带原因报错。 */
  async waitForDevice(serial, timeoutMs = this.connectWaitMs) {
    const started = Date.now();
    let last;
    for (;;) {
      const devices = await this.listDevices();
      const hit = devices.find((d) => d.serial === serial);
      if (hit?.state === 'device') return hit;
      if (hit) last = hit;
      if (Date.now() - started >= timeoutMs) break;
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    if (last && last.state !== 'device') throw new AdbError(stateHint(last.state), 'DEVICE_NOT_READY', last);
    return undefined;
  }
}

/**
 * Display names for packages that adb cannot resolve on its own, so the console
 * drawer reads like a phone rather than a list of reverse-domain ids.
 * Extend freely; unknown packages simply show their id.
 */
const WELL_KNOWN_APPS = {
  'com.tencent.mm': '微信',
  'com.tencent.mobileqq': 'QQ',
  'com.tencent.wework': '企业微信',
  'com.tencent.tim': 'TIM',
  'com.sina.weibo': '微博',
  'com.xingin.xhs': '小红书',
  'com.taobao.taobao': '淘宝',
  'com.tmall.wireless': '天猫',
  'com.taobao.idlefish': '闲鱼',
  'com.alibaba.android.rimet': '钉钉',
  'com.jingdong.app.mall': '京东',
  'com.xunmeng.pinduoduo': '拼多多',
  'com.eg.android.AlipayGphone': '支付宝',
  'com.unionpay': '云闪付',
  'com.ss.android.ugc.aweme': '抖音',
  'com.ss.android.ugc.aweme.lite': '抖音极速版',
  'com.ss.android.article.news': '今日头条',
  'com.smile.gifmaker': '快手',
  'tv.danmaku.bili': '哔哩哔哩',
  'com.zhihu.android': '知乎',
  'com.douban.frodo': '豆瓣',
  'com.netease.cloudmusic': '网易云音乐',
  'com.tencent.qqmusic': 'QQ音乐',
  'com.kugou.android': '酷狗音乐',
  'com.ximalaya.ting.android': '喜马拉雅',
  'com.tencent.qqlive': '腾讯视频',
  'com.qiyi.video': '爱奇艺',
  'com.youku.phone': '优酷',
  'com.hunantv.imgo.activity': '芒果TV',
  'com.baidu.BaiduMap': '百度地图',
  'com.autonavi.minimap': '高德地图',
  'com.sdu.didi.psnger': '滴滴出行',
  'com.MobileTicket': '铁路12306',
  'ctrip.android.view': '携程',
  'com.jd.jrapp': '京东金融',
  'com.icbc': '中国工商银行',
  'com.android.chrome': 'Chrome',
  'com.android.vending': 'Google Play',
  'com.google.android.gm': 'Gmail',
  'com.microsoft.office.word': 'Word',
  'com.microsoft.office.excel': 'Excel',
  'cn.wps.moffice_eng': 'WPS Office',
  'cn.wps.moffice.lite': 'WPS Office 精简版',
  'com.netease.mail': '网易邮箱',
  'com.tencent.androidqqmail': 'QQ邮箱',
  'com.evernote': '印象笔记',
  'notion.id': 'Notion',
  'com.obsidian.android': 'Obsidian',
  'md.obsidian': 'Obsidian',
  'com.github.android': 'GitHub',
  'ai.x.grok': 'Grok',
  'com.openai.chatgpt': 'ChatGPT',
  'com.deepseek.chat': 'DeepSeek',
  'com.anthropic.claude': 'Claude',
  'com.android.settings': '设置',
  'com.android.camera': '相机',
  'com.coloros.calculator': '计算器',
  'com.coloros.alarmclock': '时钟',
  'com.coloros.gallery3d': '相册',
  'com.coloros.note': '便签',
  'com.android.dialer': '拨号',
  'com.android.mms': '短信',
  'com.android.contacts': '联系人',
  'com.android.filemanager': '文件管理',
  'com.heytap.browser': '浏览器',
  'com.heytap.themestore': '主题商店',
  'com.heytap.market': '软件商店',
  'com.oplus.health': 'OPPO 健康',
  'com.coloros.weather2': '天气',
  'com.tencent.watch': '腾讯视频',
  'com.tencent.map': '腾讯地图',
  'com.baidu.searchbox': '百度',
  'com.quark.browser': '夸克',
  'com.UCMobile': 'UC浏览器',
  'com.bytedance.news': '今日头条极速版',
  'com.zhiliaoapp.musically': 'TikTok',
  'com.facebook.katana': 'Facebook',
  'com.instagram.android': 'Instagram',
  'com.whatsapp': 'WhatsApp',
  'org.telegram.messenger': 'Telegram',
  'com.twitter.android': 'X',
  'com.spotify.music': 'Spotify',
  'com.netflix.mediaclient': 'Netflix',
  'com.google.android.youtube': 'YouTube',
  'com.google.android.apps.maps': 'Google 地图',
  'com.google.android.apps.photos': 'Google 相册',
  'com.google.android.dialer': '电话',
  'com.google.android.deskclock': '时钟',
  'com.google.android.calendar': '日历',
  'com.google.android.keep': 'Keep',
  'com.android.deskclock': '时钟',
  'com.android.gallery3d': '图库',
  'com.android.providers.downloads.ui': '下载',
  'com.android.calculator2': '计算器',
  'com.miui.notes': '便签',
  'com.huawei.notepad': '记事本',
  // 常见国产与工具类
  'com.tencent.mtt': 'QQ浏览器',
  'com.tencent.wemeet.app': '腾讯会议',
  'com.ss.android.lark': '飞书',
  'com.alibaba.wireless': '阿里巴巴',
  'com.taobao.idlefish': '闲鱼',
  'com.sankuai.meituan': '美团',
  'com.dianping.v1': '大众点评',
  'com.sankuai.meituan.takeoutnew': '美团外卖',
  'com.jingyao.easybike': '哈啰',
  'com.huaxiaozhu.rider': '花小猪打车',
  'com.tongcheng.android': '同程旅行',
  'com.cainiao.wireless': '菜鸟',
  'com.sflep.course': '学编程',
  'com.chaoxing.mobile': '学习通',
  'com.wisedu.cpdaily': '今日校园',
  'cn.com.chsi.chsiapp': '学信网',
  'com.tmri.app.main': '交管12123',
  'com.newcapec.mobile.ncp': '校园卡',
  'com.chinamworld.bocmbci': '中国银行',
  'com.greenpoint.android.mc10086.activity': '中国移动',
  'com.sinovatech.unicom.ui': '中国联通',
  'com.cmri.universalapp': '中国电信',
  'com.paypal.android.p2pmobile': 'PayPal',
  'com.antutu.ABenchMark': '安兔兔',
  'com.tencent.docs': '腾讯文档',
  'com.baidu.netdisk': '百度网盘',
  'com.alicloud.databox': '阿里云盘',
  'com.dropbox.android': 'Dropbox',
  'com.canva.editor': 'Canva',
  'com.max.xiaoheihe': '小黑盒',
  'com.valvesoftware.android.steam.community': 'Steam',
  'com.larus.nova': '豆包',
  'com.aliyun.tongyi': '通义',
  'com.tencent.workbuddy.app': 'WorkBuddy',
  'com.hpbr.bosszhipin': 'Boss直聘',
  'com.wuba': '58同城',
  'com.xiaomi.smarthome': '米家',
  'com.heytap.smarthome': '智能家居',
  'com.coloros.compass2': '指南针',
  'com.coloros.calendar': '日历',
  'com.coloros.soundrecorder': '录音机',
  'com.coloros.translate': '翻译',
  'com.coloros.filemanager': '文件管理',
  'com.coloros.backuprestore': '手机搬家',
  'com.oplus.melody': '耳机',
  'com.oplus.community': 'OPPO 社区',
  'com.heytap.music': '音乐',
  'com.heytap.browser': '浏览器',
  'com.able.wisdomtree': '掌上智慧树',
  'com.hpplay.happycast': '乐播投屏',
  'com.disiai.app': '得间',
  'com.lemon.lvoverseas': '剪映',
  'com.netease.sky': 'Sky 光遇',
  'com.tencent.tmgp.sgame': '王者荣耀',
  'com.tencent.tmgp.pubgmhd': '和平精英',
  'com.tencent.gamehelper.pg': '和平营地',
  'dji.pilot': 'DJI Fly',
  'com.baidu.input_oppo': '百度输入法',
  'com.android.email': '邮件',
  'com.google.android.gm': 'Gmail',
  'com.twitter.android': 'X',
  'com.instagram.android': 'Instagram',
};

/** `host:port` serials are adb's TCP transports, not USB ones. */
export function isNetworkSerial(serial) {
  return /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(String(serial || ''));
}

export function normalizePackage(pkg) {
  const name = String(pkg ?? '').trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(name)) {
    throw new AdbError(`应用包名不合法：${name}（示例：com.tencent.mm）`, 'BAD_PACKAGE');
  }
  return name;
}

export function parseWmSize(text) {
  // "Physical size: 1080x2400" and an optional "Override size: 720x1600".
  const over = /Override size:\s*(\d+)x(\d+)/i.exec(text || '');
  const phys = /Physical size:\s*(\d+)x(\d+)/i.exec(text || '');
  const hit = over || phys;
  if (!hit) return { width: 0, height: 0 };
  return { width: Number(hit[1]), height: Number(hit[2]) };
}

export function parseWmDensity(text) {
  const over = /Override density:\s*(\d+)/i.exec(text || '');
  const phys = /Physical density:\s*(\d+)/i.exec(text || '');
  return Number((over || phys)?.[1] ?? 0) || 0;
}

export function parseBattery(text) {
  const level = /level:\s*(\d+)/i.exec(text || '');
  const charging = /(AC powered|USB powered|Wireless powered):\s*true/i.test(text || '');
  return {
    level: level ? Number(level[1]) : undefined,
    charging: charging || false,
  };
}

/** Pull the one useful line out of adb's daemon-startup noise. */
function pickAdbServerError(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hit = lines.find((l) => /cannot open .*adb\.log|failed to start daemon|cannot connect to daemon/i.test(l));
  return hit
    ? hit.replace(/^\d{2}-\d{2}\s+[\d:.]+\s+\d+\s+\d+\s+F\s+adb\s+:\s+\w+\.cpp:\d+\s+/, '')
    : undefined;
}

/**
 * A TEMP/TMP pair adb can actually write `adb.log` into.
 *
 * Returns undefined when the inherited %TEMP% already works, so we do not
 * override the environment for no reason. When it does not, try the OS temp
 * root by another name, then a directory beside the package: `tmpdir()` follows
 * TEMP on Windows, so it is not a fallback by itself.
 */
function pickAdbTempDir() {
  const inherited = process.env.TEMP || process.env.TMP;
  if (inherited && canWrite(inherited)) return undefined;
  const candidates = [];
  if (process.env.SystemRoot) candidates.push(join(process.env.SystemRoot, 'Temp'));
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Temp', 'dsh-phone-bridge'));
  candidates.push(join(PACKAGE_ROOT, '.adb-tmp'));
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      continue;
    }
    if (canWrite(dir)) return { TEMP: dir, TMP: dir };
  }
  return undefined;
}

function canWrite(dir) {
  try {
    const probe = join(dir, `.dsh-phone-probe-${process.pid}`);
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** adb sometimes prefixes exec-out output with CR/LF; find the real PNG magic. */
function findPngStart(buf) {
  if (!buf || buf.length === 0) return -1;
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return buf.indexOf(magic);
}
