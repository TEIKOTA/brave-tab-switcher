// 本物の background.js（service worker）と content/keywatch.js を、偽の Brave（chrome.* API）の上で動かす試験台。
//
// 目的: 純粋関数のテストでは見えない「キーの届く順番・遅れ・メッセージの行き違い・SW の寝起き」を
// 時間を進めながら再現し、最後にどのタブにいるか・一覧が出たかを確かめる。
//
// - 時間は node:test の mock.timers で進める（setTimeout と Date.now を差し替え）。1ms ずつ進め、
//   その都度 Promise を流し切るので、await の連鎖も実時間どおりの順番で進む。
// - キーボードは物理的な押下として与える。⌥ / ⌃ を押したまま Q を押すと、ページにはキーが届かず
//   ブラウザのショートカットとして SW に onCommand が届く（Brave と同じ）。それ以外のキーは
//   フォーカスのある場所（ページのフレーム・一覧 UI・アドレスバー）にだけ届く。
// - 一覧 UI（popup.js）は DOM が要るので、確定・取り消しの振る舞いだけを写したスタブで置き換える。
// - サムネイル撮影は常に失敗させる（判断には関係しないため）。

import { mock } from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { cycle, initialIndex } from '../../extension/lib/selection.js';
import { isInjectableUrl } from '../../extension/lib/url.js';

const EXT_URL = new URL('../../extension/', import.meta.url);
const KEYWATCH_SRC = readFileSync(new URL('content/keywatch.js', EXT_URL), 'utf8');
const EXT_ID = 'simext';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;
const SWITCHER_PAGE = `${EXT_ORIGIN}popup/popup.html`;
/** popup.js の RELEASE_GRACE_MS と同じ */
const UI_RELEASE_GRACE_MS = 120;
const MODIFIERS = new Set(['Alt', 'Control', 'Meta']);

let bootCount = 0;

const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const flush = async () => {
  for (let i = 0; i < 2; i++) await new Promise((r) => setImmediate(r));
};

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener: (f) => listeners.push(f),
    removeListener: (f) => {
      const i = listeners.indexOf(f);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (f) => listeners.includes(f),
  };
}

function makeStorageArea(name, onChanged) {
  const data = new Map();
  const pick = (keys) => {
    if (keys == null) return Object.fromEntries([...data].map(([k, v]) => [k, clone(v)]));
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) if (data.has(k)) out[k] = clone(data.get(k));
      return out;
    }
    const out = {};
    for (const [k, d] of Object.entries(keys)) out[k] = data.has(k) ? clone(data.get(k)) : d;
    return out;
  };
  return {
    data,
    get: async (keys) => pick(keys),
    set: async (items) => {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(data.get(k)), newValue: clone(v) };
        data.set(k, clone(v));
      }
      onChanged(changes, name);
    },
    remove: async (keys) => {
      for (const k of [].concat(keys)) data.delete(k);
    },
  };
}

/**
 * @param {object} o
 * @param {{url: string, title?: string}[]} o.tabs  1 つのウィンドウに並べるタブ（先頭から id 1, 2, …）
 * @param {number} [o.keyLatency]   物理的な押下からページ（レンダラ）の keydown/keyup が走るまで
 * @param {number} [o.cmdLatency]   ショートカットの押下から SW の onCommand が走るまで
 * @param {number} [o.msgLatency]   拡張内メッセージの片道
 * @param {number} [o.uiLoadMs]     一覧 UI を差し込んでから初期データを取りに来るまで
 * @param {number} [o.wakeMs]       寝ている SW が起きるまで（起きるたびに background.js を読み直す）
 * @param {object} [o.settings]     chrome.storage.local の settings
 */
export async function createSim(o = {}) {
  const sim = new Sim({
    keyLatency: 2,
    cmdLatency: 6,
    msgLatency: 1,
    uiLoadMs: 60,
    wakeMs: 120,
    settings: {},
    ...o,
  });
  await sim.start();
  return sim;
}

class Sim {
  constructor(o) {
    this.o = o;
    this.trace = []; // { t, what, ... } 試験の失敗時に出す
    this.uiShows = [];
    this.held = new Set();
    this.ui = null;
    this.swAsleep = true;
    this.swQueue = null;
    this.dropMessages = () => false; // 試験から差し替えて、特定のメッセージを落とす
    this.sw = null;
    this.local = null;
    this.session = null;
  }

  // --- 時間 ---------------------------------------------------------------

  async start() {
    // background.js の console 出力は trace に回す（失敗時に explain() で見る）
    this.savedConsole = { log: console.log, debug: console.debug, error: console.error };
    console.log = () => {};
    console.debug = () => {};
    console.error = (...a) => this.log('console.error', { msg: a.map(String).join(' ') });
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
    this.t0 = Date.now();
    const onChanged = (changes, area) => this.sw?.chrome.storage.onChanged.listeners.forEach((f) => f(changes, area));
    this.local = makeStorageArea('local', onChanged);
    this.session = makeStorageArea('session', onChanged);
    await this.local.set({ settings: this.o.settings });

    this.windows = [{ id: 1, left: 0, top: 0, width: 1440, height: 900, state: 'normal', type: 'normal', focused: true }];
    this.tabs = new Map();
    this.o.tabs.forEach((t, i) => {
      const tab = {
        id: i + 1,
        windowId: 1,
        index: i,
        url: t.url,
        title: t.title ?? t.url,
        active: false,
        status: 'complete',
        discarded: false,
        focus: t.focus ?? 'page', // 'page' | 'omnibox'
        frames: [],
      };
      tab.frames.push(this.makeFrame(tab, 0, true));
      for (let f = 1; f <= (t.iframes ?? 0); f++) tab.frames.push(this.makeFrame(tab, f, false));
      this.tabs.set(tab.id, tab);
      // manifest の content_scripts（document_start・all_frames）で常駐している
      if (t.keywatch !== false) for (const fr of tab.frames) this.loadKeywatch(fr);
    });
    // 一番後ろのタブから順に見てきて、先頭のタブを今見ている（MRU = 1, 2, 3, …）
    const ids = [...this.tabs.keys()];
    for (const id of ids.reverse()) {
      await this.activate(id);
      await this.run(400);
    }
    this.trace.length = 0;
    this.uiShows.length = 0;
    this.t0 = Date.now(); // 準備（タブを順に見る）の後を 0ms とする
  }

  dispose() {
    Object.assign(console, this.savedConsole);
    mock.timers.reset();
    delete globalThis.chrome;
  }

  now() {
    return Date.now() - this.t0;
  }

  log(what, data) {
    this.trace.push({ t: this.now(), what, ...data });
  }

  /** ms だけ時間を進める（1ms 刻み。毎回 Promise を流し切る） */
  async run(ms) {
    for (let i = 0; i < ms; i++) {
      mock.timers.tick(1);
      await flush();
    }
  }

  after(ms, fn) {
    setTimeout(fn, ms);
  }

  // --- SW（background.js） -------------------------------------------------

  /** 寝ている SW を起こしてから fn を走らせる（起きるまでに来たものは順番どおり溜める） */
  toSw(fn) {
    if (!this.swAsleep) return fn();
    if (this.swQueue) {
      this.swQueue.push(fn);
      return;
    }
    this.swQueue = [fn];
    this.log('sw: 起動開始');
    this.after(this.o.wakeMs, async () => {
      await this.bootSw();
      const q = this.swQueue;
      this.swQueue = null;
      for (const f of q) f();
    });
  }

  /** SW が止まった（30 秒放置など）。次に何か届いたときに background.js を読み直す */
  sleepSw() {
    this.swAsleep = true;
    this.log('sw: 停止');
  }

  async bootSw() {
    const c = this.makeSwChrome();
    this.sw = { chrome: c };
    globalThis.chrome = c;
    bootCount++;
    await import(`../../extension/background.js?boot=${bootCount}`);
    this.swAsleep = false;
    this.log('sw: 起動完了');
    c.runtime.onStartup.listeners.forEach((f) => f());
  }

  makeSwChrome() {
    const sim = this;
    const ev = makeEvent;
    const tabSnap = (t) => ({
      id: t.id,
      windowId: t.windowId,
      index: t.index,
      url: t.url,
      title: t.title,
      active: t.active,
      status: t.status,
      discarded: t.discarded,
    });
    return {
      runtime: {
        id: EXT_ID,
        getURL: (p) => EXT_ORIGIN + p.replace(/^\//, ''),
        onMessage: ev(),
        onStartup: ev(),
        onInstalled: ev(),
        // SW → 拡張ページ（一覧 UI）
        sendMessage: (msg) =>
          new Promise((resolve, reject) => {
            sim.after(sim.o.msgLatency, () => {
              const r = sim.uiReceive(clone(msg));
              if (r === undefined) reject(new Error('Could not establish connection. Receiving end does not exist.'));
              else resolve(r);
            });
          }),
      },
      tabs: {
        onActivated: ev(),
        onUpdated: ev(),
        onCreated: ev(),
        onRemoved: ev(),
        onReplaced: ev(),
        onAttached: ev(),
        query: async (q = {}) =>
          [...sim.tabs.values()]
            .filter((t) => (q.active == null || t.active === q.active) && (q.windowId == null || t.windowId === q.windowId))
            .map(tabSnap),
        get: async (id) => {
          const t = sim.tabs.get(id);
          if (!t) throw new Error(`No tab with id: ${id}`);
          return tabSnap(t);
        },
        update: async (id, props) => {
          if (props.active) await sim.activate(id);
          return tabSnap(sim.tabs.get(id));
        },
        sendMessage: (tabId, msg, opts) => sim.swToTab(tabId, clone(msg), opts),
        captureVisibleTab: async () => {
          throw new Error('sim: 撮影はしない');
        },
      },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: ev(),
        get: async (id) => clone(sim.windows.find((w) => w.id === id)),
        getLastFocused: async () => clone(sim.windows[0]),
        getAll: async () => clone(sim.windows),
        update: async (id) => clone(sim.windows.find((w) => w.id === id)),
        create: async (props) => {
          const nonce = new URL(props.url).hash.slice(1);
          sim.openUi('window', null, nonce);
          return { id: 99, type: 'popup' };
        },
      },
      storage: { local: sim.local, session: sim.session, onChanged: ev() },
      scripting: {
        executeScript: (inj) =>
          new Promise((resolve, reject) => {
            sim.toPage(() => {
              try {
                resolve(sim.executeScript(inj));
              } catch (e) {
                reject(e);
              }
            }, sim.o.msgLatency * 2, true);
          }),
      },
      alarms: {
        onAlarm: ev(),
        get: async () => undefined,
        create: async () => {},
        clear: async () => true,
      },
      commands: { onCommand: ev() },
      action: { onClicked: ev() },
      idle: { queryState: async () => 'active' },
    };
  }

  /** 拡張ページ（UI）として SW にメッセージを送る */
  uiToSw(msg, sender) {
    return new Promise((resolve) => {
      this.after(this.o.msgLatency, () =>
        this.toSw(() => {
          let responded = false;
          let async = false;
          for (const f of this.sw.chrome.runtime.onMessage.listeners) {
            const r = f(clone(msg), sender, (v) => {
              responded = true;
              this.after(this.o.msgLatency, () => resolve(clone(v)));
            });
            if (r === true) async = true;
          }
          if (!responded && !async) resolve(undefined);
        }),
      );
    });
  }

  // --- タブ・フレーム ---------------------------------------------------------

  makeFrame(tab, frameId, isTop) {
    return { tab, frameId, isTop, focused: isTop, listeners: [], win: {}, doc: {}, ctx: null };
  }

  loadKeywatch(frame) {
    if (!isInjectableUrl(frame.tab.url)) return;
    const sim = this;
    if (!frame.ctx) {
      const top = frame.isTop ? null : frame.tab.frames[0]?.ctx;
      const sb = {
        console: { log() {}, debug() {}, warn() {}, error() {} },
        setTimeout: (...a) => setTimeout(...a),
        clearTimeout: (...a) => clearTimeout(...a),
        Date: globalThis.Date,
        location: { href: frame.tab.url },
        chrome: {
          runtime: {
            id: EXT_ID,
            sendMessage: (msg) => sim.pageToSw(frame, msg),
            onMessage: { addListener: (f) => frame.listeners.push(f) },
          },
        },
        document: {
          hasFocus: () => sim.frameHasFocus(frame),
          get visibilityState() {
            return frame.tab.active ? 'visible' : 'hidden';
          },
          addEventListener: (type, f) => (frame.doc[type] ||= []).push(f),
        },
        addEventListener: (type, f) => (frame.win[type] ||= []).push(f),
      };
      sb.window = sb;
      sb.top = frame.isTop ? sb : (top ?? {});
      frame.ctx = vm.createContext(sb);
    }
    vm.runInContext(KEYWATCH_SRC, frame.ctx);
  }

  /** フォーカスのある場所: { kind: 'frame', frame } | { kind: 'ui' } | { kind: 'omnibox' } */
  focusTarget() {
    if (this.ui?.focused) return { kind: 'ui' };
    const tab = [...this.tabs.values()].find((t) => t.active);
    if (!tab) return { kind: 'none' };
    if (tab.focus !== 'page') return { kind: 'omnibox', tab };
    return { kind: 'frame', frame: tab.frames.find((f) => f.focused) ?? tab.frames[0] };
  }

  frameHasFocus(frame) {
    const ft = this.focusTarget();
    if (ft.kind === 'ui') return frame.isTop && this.ui?.mode === 'overlay' && this.ui.tabId === frame.tab.id;
    if (ft.kind !== 'frame' || ft.frame.tab !== frame.tab) return false;
    return ft.frame === frame || frame.isTop;
  }

  fireWin(frame, type, e) {
    for (const f of frame.win[type] ?? []) f(e);
  }

  async activate(id) {
    const next = this.tabs.get(id);
    const prev = [...this.tabs.values()].find((t) => t.active && t.windowId === next.windowId);
    if (prev === next) return;
    if (prev) {
      const ff = prev.frames.find((f) => f.focused) ?? prev.frames[0];
      prev.active = false;
      // blur や visibilitychange もキーと同じ列に並び、ページが届いた順に処理する
      this.toPage(() => {
        if (prev.focus === 'page') this.fireWin(ff, 'blur', {});
        for (const fr of prev.frames) for (const f of fr.doc.visibilitychange ?? []) f({});
      }, 0, true);
      if (this.ui?.mode === 'overlay' && this.ui.tabId === prev.id) this.closeUi('host-hidden');
    }
    next.active = true;
    this.log('active', { tab: id });
    this.toSw(() =>
      this.sw.chrome.tabs.onActivated.listeners.forEach((f) => f({ tabId: id, windowId: next.windowId })),
    );
  }

  activeTabId() {
    return [...this.tabs.values()].find((t) => t.active)?.id;
  }

  /** ページ（content script）→ SW */
  pageToSw(frame, msg) {
    msg = clone(msg);
    if (msg?.type !== 'debug:log') this.log('page→sw', { type: msg?.type, tab: frame.tab.id });
    if (this.dropMessages(msg)) {
      this.log('（落とした）', { type: msg.type });
      return Promise.resolve();
    }
    const sender = {
      id: EXT_ID,
      tab: { id: frame.tab.id, windowId: frame.tab.windowId, url: frame.tab.url },
      frameId: frame.frameId,
      url: frame.tab.url,
    };
    return new Promise((resolve) => {
      this.after(this.o.msgLatency, () =>
        this.toSw(() => {
          for (const f of this.sw.chrome.runtime.onMessage.listeners) f(msg, sender, () => {});
          resolve();
        }),
      );
    });
  }

  /** SW → タブの全フレーム（chrome.tabs.sendMessage）。最初の応答で解決する */
  swToTab(tabId, msg, opts = {}) {
    return new Promise((resolve, reject) => {
      this.toPage(() => {
        const tab = this.tabs.get(tabId);
        if (msg.type?.startsWith('overlay:')) {
          // overlay.js のメッセージ: close と reveal を写す（ready はフォーカスの移動で、uiActivate が写している）
          if (msg.type === 'overlay:close' && this.ui?.nonce === msg.nonce) this.closeUi('overlay:close');
          if (msg.type === 'overlay:reveal') {
            const ok = this.ui?.mode === 'overlay' && this.ui.tabId === tabId ? this.revealUi(msg.nonce) : false;
            return this.after(this.o.msgLatency, () => resolve({ ok }));
          }
          return resolve(undefined);
        }
        const frames = (tab?.frames ?? []).filter(
          (f) => f.listeners.length && (opts.frameId == null || f.frameId === opts.frameId),
        );
        if (!frames.length) return reject(new Error('Could not establish connection. Receiving end does not exist.'));
        let done = false;
        let waiting = 0;
        const respond = (v) => {
          if (done) return;
          done = true;
          this.after(this.o.msgLatency, () => resolve(clone(v)));
        };
        for (const fr of frames) {
          for (const f of fr.listeners) {
            let called = false;
            const r = f(clone(msg), { id: EXT_ID }, (v) => {
              called = true;
              respond(v);
            });
            if (r === true && !called) waiting++;
          }
        }
        if (!done && waiting === 0) {
          done = true;
          this.after(this.o.msgLatency, () => reject(new Error('The message port closed before a response was received.')));
        }
      }, this.o.msgLatency, true);
    });
  }

  executeScript({ target, files, func, args = [] }) {
    const tab = this.tabs.get(target.tabId);
    if (!tab) throw new Error(`No tab with id: ${target.tabId}`);
    if (!isInjectableUrl(tab.url)) throw new Error(`Cannot access contents of url "${tab.url}".`);
    const frames = target.allFrames ? tab.frames : [tab.frames[0]];
    if (files?.includes('content/keywatch.js')) {
      for (const fr of frames) this.loadKeywatch(fr);
      return frames.map(() => ({ result: undefined }));
    }
    if (files) return [{ result: undefined }];
    // overlay.js の open / close を UI スタブにつなぐ
    globalThis.__tabSwitcherOverlay = {
      open: (_url, nonce, opts) => {
        this.openUi('overlay', tab.id, nonce, { hidden: Boolean(opts?.hidden) });
        return true;
      },
      reveal: (nonce) => this.revealUi(nonce),
      close: () => this.closeUi('host-close'),
    };
    try {
      return [{ result: func(...args) }];
    } finally {
      delete globalThis.__tabSwitcherOverlay;
    }
  }

  // --- 一覧 UI（popup.js の振る舞いだけを写したスタブ） -------------------------------

  /**
   * 一覧を開く。hidden = 先読み（見えない状態で読み込むだけ。reveal で見せる）。
   * uiShows には「見えた」時刻を記録する（見えないまま片付けた分は数えない）
   */
  openUi(mode, tabId, nonce, { hidden = false } = {}) {
    if (this.ui) {
      if (this.ui.nonce === nonce) {
        if (!hidden) this.revealUi(nonce);
        return;
      }
      // overlay.js と同じく、前の回の一覧（片付け損ねた先読みなど）が残っていたら作り直す
      this.closeUi('replaced-by-next');
    }
    const ui = {
      mode,
      tabId,
      nonce,
      hidden,
      loaded: false,
      focused: false,
      items: [],
      selected: 0,
      confirmTimer: null,
      pendingReveal: null,
    };
    this.ui = ui;
    this.log(hidden ? 'UI 先読み' : 'UI 差し込み', { mode, tab: tabId });
    this.after(this.o.uiLoadMs, async () => {
      if (this.ui !== ui) return;
      const sender = { id: EXT_ID, url: `${SWITCHER_PAGE}?mode=${mode}#${nonce}` };
      if (mode === 'overlay') sender.tab = { id: tabId };
      const data = await this.uiToSw({ type: 'getSwitcherData', nonce }, sender);
      if (this.ui !== ui || !data || data.error) return;
      ui.items = data.tabs;
      ui.settings = data.settings;
      ui.loaded = true;
      this.markShown(ui);
      if (data.phase === 'ended') return this.closeUi('ended-before-load');
      if (data.phase === 'pending' && !ui.pendingReveal) {
        ui.selected = cycle(initialIndex(ui.items.length, data.reverse), ui.items.length, data.extra || 0);
        this.log('UI 先読み完了（見えないまま待つ）');
        return;
      }
      this.uiActivate(ui.pendingReveal ?? data);
    });
  }

  /** overlay.js の reveal（ページ上で見えるようにする） */
  revealUi(nonce) {
    const ui = this.ui;
    if (!ui || ui.nonce !== nonce) return false;
    if (ui.hidden) {
      ui.hidden = false;
      this.markShown(ui);
    }
    return true;
  }

  /** 見えていて中身も読み込み済みになった最初の時刻を「一覧が見えた」として記録する */
  markShown(ui) {
    if (ui.shown || ui.hidden || !ui.loaded) return;
    ui.shown = true;
    this.log('UI 表示', { mode: ui.mode, tab: ui.tabId });
    this.uiShows.push({ t: this.now(), mode: ui.mode, tabId: ui.tabId });
  }

  /** popup.js の activate: 見えた一覧を操作できる状態にする（state は初期データか ui:reveal の中身） */
  uiActivate(state) {
    const ui = this.ui;
    ui.pendingReveal = null;
    ui.selected = cycle(initialIndex(ui.items.length, state.reverse), ui.items.length, state.extra || 0);
    // UI にフォーカスが移る（overlay:ready → iframe.focus）。ページの window には blur が届く
    if (ui.mode === 'overlay') {
      const tab = this.tabs.get(ui.tabId);
      const ff = tab.frames.find((f) => f.focused) ?? tab.frames[0];
      if (tab.focus === 'page') this.toPage(() => this.fireWin(ff, 'blur', {}), 0, true);
    }
    ui.focused = true;
    this.log('UI 読み込み完了', { selected: ui.items[ui.selected]?.id, released: state.released });
    if (state.cancelled) return this.closeUi('cancelled-before-load');
    if (state.confirmOnLoad) return this.uiConfirm();
    if (state.released) this.uiScheduleConfirm();
  }


  uiScheduleConfirm() {
    const ui = this.ui;
    if (!ui || !ui.loaded || !ui.settings.confirmOnRelease) return;
    clearTimeout(ui.confirmTimer);
    ui.confirmTimer = setTimeout(() => this.uiConfirm(), UI_RELEASE_GRACE_MS);
  }

  uiMove(delta) {
    const ui = this.ui;
    clearTimeout(ui.confirmTimer);
    ui.selected = cycle(ui.selected, ui.items.length, delta);
  }

  async uiConfirm() {
    const ui = this.ui;
    if (!ui?.loaded) return;
    const item = ui.items[ui.selected];
    this.log('UI 確定', { tab: item?.id });
    const sender = { id: EXT_ID, url: `${SWITCHER_PAGE}?mode=${ui.mode}#${ui.nonce}` };
    const p = this.uiToSw({ type: 'switchTo', tabId: item.id, windowId: item.windowId }, sender);
    this.closeUi('confirm');
    await p;
  }

  closeUi(reason) {
    const ui = this.ui;
    if (!ui) return;
    this.ui = null;
    clearTimeout(ui.confirmTimer);
    this.log('UI 閉じる', { reason });
    const sender = { id: EXT_ID, url: `${SWITCHER_PAGE}?mode=${ui.mode}#${ui.nonce}` };
    this.uiToSw({ type: 'switcherClosed', nonce: ui.nonce }, sender);
  }

  /** SW から UI へのメッセージ（ui:key）。受け取れなければ undefined */
  uiReceive(msg) {
    const ui = this.ui;
    if (msg?.type === 'ui:reveal') {
      if (!ui || msg.nonce !== ui.nonce) return undefined;
      if (ui.loaded) this.uiActivate(msg.state || {});
      else ui.pendingReveal = msg.state || {};
      return { ok: true };
    }
    if (ui && !ui.focused && ui.loaded) return undefined; // 見えないまま待っている間は受け付けない
    if (!ui || msg?.type !== 'ui:key' || msg.nonce !== ui.nonce || !ui.loaded) return undefined;
    const ev = msg.ev;
    if (ev.type === 'command' || ev.type === 'tab') this.uiMove(ev.delta);
    else if (ev.type === 'release') this.uiScheduleConfirm();
    else if (ev.type === 'modDown') clearTimeout(ui.confirmTimer);
    else if (ev.type === 'enter') this.uiConfirm();
    else if (ev.type === 'escape') this.closeUi('escape');
    return { ok: true };
  }

  uiKey(type, e) {
    const ui = this.ui;
    if (!ui?.loaded) return;
    if (type === 'keydown') {
      if (MODIFIERS.has(e.key)) clearTimeout(ui.confirmTimer);
      else if (e.key === 'Tab') this.uiMove(e.shiftKey ? -1 : 1);
      else if (e.key === 'Enter') this.uiConfirm();
      else if (e.key === 'Escape') this.closeUi('escape');
    } else if (MODIFIERS.has(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) {
      this.uiScheduleConfirm();
    }
  }

  // --- キーボード ------------------------------------------------------------

  keyEvent(key, extra = {}) {
    return {
      key,
      altKey: this.held.has('Alt'),
      ctrlKey: this.held.has('Control'),
      metaKey: this.held.has('Meta'),
      shiftKey: this.held.has('Shift'),
      repeat: false,
      preventDefault() {},
      stopImmediatePropagation() {},
      ...extra,
    };
  }

  down(key) {
    this.held.add(key);
    this.log('↓', { key });
    const mod = this.held.has('Alt') ? 'Alt' : this.held.has('Control') ? 'Control' : null;
    if ((key === 'q' || key === 'Q') && mod) {
      // ブラウザのショートカット: ページにも UI にも keydown は届かず、SW に onCommand が届く
      const tab = [...this.tabs.values()].find((t) => t.active);
      const snap = { id: tab.id, windowId: tab.windowId, url: tab.url };
      const shift = this.held.has('Shift');
      const name = `open-switcher${mod === 'Control' ? '-ctrl' : ''}${shift ? '-reverse' : ''}`;
      this.after(this.o.cmdLatency, () =>
        this.toSw(() => this.sw.chrome.commands.onCommand.listeners.forEach((f) => f(name, snap))),
      );
      return;
    }
    this.deliver('keydown', this.keyEvent(key));
  }

  up(key) {
    this.held.delete(key);
    this.log('↑', { key });
    this.deliver('keyup', this.keyEvent(key));
  }

  /** ページ（レンダラ）宛ての配達。どれも同じ遅れなので、届いた順に処理される */
  toPage(fn, extra = 0, nonInput = false) {
    // fifo: false = 順番が入れ替わるモード。キー以外（メッセージ・blur）がキーを追い越して処理される
    const lag = this.o.fifo === false && nonInput ? 0 : this.o.keyLatency;
    this.after(lag + extra, fn);
  }

  deliver(type, e) {
    const ft = this.focusTarget();
    if (ft.kind === 'ui') return this.after(this.o.msgLatency, () => this.uiKey(type, e));
    this.toPage(() => {
      // 押した瞬間にフォーカスのあったページへ送られている。処理が遅れて、その間に裏へ回っても捨てない
      if (ft.kind === 'frame') this.fireWin(ft.frame, type, e);
    });
  }

  /**
   * 押下の列を順に実行する。数値は待ち時間（ms）、'+Alt' は押す、'-Alt' は離す。
   *   await sim.keys('+Alt', 20, '+q', 30, '-q', 10, '-Alt')
   */
  async keys(...steps) {
    for (const s of steps) {
      if (typeof s === 'number') await this.run(s);
      else if (s[0] === '+') this.down(s.slice(1));
      else if (s[0] === '-') this.up(s.slice(1));
      else throw new Error(`不明な操作: ${s}`);
    }
  }

  /** ⌥Q を 1 回押して離す（hold = ⌥ を押している時間） */
  async tap({ mod = 'Alt', hold = 60, qAt = 15, qHold = 25 } = {}) {
    await this.keys(`+${mod}`, qAt, '+q', qHold, '-q');
    const rest = hold - qAt - qHold;
    if (rest > 0) await this.run(rest);
    this.up(mod);
  }

  /** SW がメモリに溜めているデバッグログを storage.local に書き出させる */
  async flushLog() {
    if (this.swAsleep || !this.sw) return;
    await new Promise((resolve) => {
      for (const f of this.sw.chrome.runtime.onMessage.listeners) f({ type: 'debug:flush' }, { id: EXT_ID }, resolve);
    });
  }

  /** SW のデバッグログ（storage.local）の判断部分 */
  bgLog() {
    return (this.local.data.get('debugLog') ?? [])
      .filter((e) => e.ctx === 'bg' && /^(open|timer|pending|quickSwitch|show|kw|command)/.test(e.event))
      .map((e) => `${e.t - this.t0}ms ${e.event} ${JSON.stringify(e.data ?? '')}`);
  }

  explain() {
    return [
      '--- trace',
      ...this.trace.map((e) => `${e.t}ms ${e.what} ${JSON.stringify({ ...e, t: undefined, what: undefined })}`),
      '--- bg log',
      ...this.bgLog(),
    ].join('\n');
  }
}
