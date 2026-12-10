// service worker（MV3）。
// MV3 の SW は 30 秒ほど何もしないと止まるので、MRU は毎回 chrome.storage.local に書き、
// 起き直すたびに保存値と実在タブを突き合わせて（reconcile）から使う。
// メモリ上の値はキャッシュに過ぎず、止まって困る状態は storage.session / local に置く。

import * as mru from './lib/mru.js';
import { isCapturableUrl, isInjectableUrl, stripHash } from './lib/url.js';
import { fitSize, planEviction } from './lib/thumbs.js';
import { shouldCapture, isAutomatic, consumeBudget, pickPeriodicTargets } from './lib/refresh.js';
import { centerRect } from './lib/geometry.js';
import { createNativePanel } from './lib/native-panel.js';
import { newLaunch, reducePending, foldIntoLaunch, quickSwitchIndex, isLive } from './lib/session.js';
import {
  decideOnArm,
  pickPressStart,
  releasedSincePress,
  releasedForPress,
  GLITCH_MS,
  LATE_COMMAND_LOOKBACK_MS,
} from './lib/keystate.js';
import { loadSettings as readSettings, sanitizeSettings } from './lib/settings.js';
import { putThumb, getThumb, listMeta, deleteKeys } from './lib/thumb-store.js';
import { DEBUG, DEBUG_LOG_KEY, MAX_ENTRIES } from './lib/debug.js';

const MRU_KEY = 'mru';
const SWITCHER_PAGE = chrome.runtime.getURL('popup/popup.html');
const ALARM = 'refresh-thumbnails';

/** captureVisibleTab は 1 秒あたり 2 回までに制限されているので間隔を空ける */
const MIN_CAPTURE_INTERVAL_MS = 600;
/** タブが表示されてから描画が落ち着くまで待つ時間 */
const CAPTURE_DELAY_ON_ACTIVATE_MS = 350;
const CAPTURE_DELAY_ON_COMPLETE_MS = 500;
/** タイトルや URL の変化が落ち着くまで待つ時間（連続した変化をまとめる） */
const CAPTURE_DELAY_ON_CHANGE_MS = 1500;
/** 遅延が過ぎて一覧を出す直前に、ページの見張りへ問い合わせて待つ上限 */
const QUERY_KEYWATCH_TIMEOUT_MS = 120;
const CTRL_RELEASE_CHECK_MS = 20;
const CTRL_RELEASE_MATCH_MS = 80;
/** content script の差し込みに待つ上限。過ぎたら中央の別ウィンドウで開く */
const OVERLAY_INJECT_TIMEOUT_MS = 500;
/** オーバーレイ表示中はそのタブを撮らない（写り込み防止）。閉じた通知が来なかった場合の保険の期限 */
const OVERLAY_FLAG_TTL_MS = 2 * 60 * 1000;
/** 定期更新で 1 回に撮るウィンドウ数の上限 */
const MAX_WINDOWS_PER_ROUND = 4;

/** 設定はメモリに置いておく（一覧を出すたびに storage を読むと、その分だけ表示が遅れる）。変更は onChanged で反映 */
let settingsCache = null;
async function loadSettings() {
  settingsCache ??= await readSettings();
  return settingsCache;
}

const isSwitcherUrl = (url) => Boolean(url && url.startsWith(SWITCHER_PAGE));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 一時的なデバッグログ（lib/debug.js の DEBUG で切り替え）。全コンテキストのログをここで直列に保存する
// ---------------------------------------------------------------------------

// 1 件ごとに storage を読み書きすると、操作のたびに数十回の読み書きが設定や MRU の読み書きの前に並び、
// 一覧を出すのが大きく遅れていた（2026-12-05）。メモリに溜めて、落ち着いてからまとめて書く
const LOG_FLUSH_MS = 1000;
let logBuffer = [];
let logTimer = null;
let logChain = Promise.resolve();
function appendLog(entry) {
  if (!DEBUG) return;
  logBuffer.push(entry);
  clearTimeout(logTimer);
  logTimer = setTimeout(flushLog, LOG_FLUSH_MS);
}
function flushLog() {
  clearTimeout(logTimer);
  const entries = logBuffer;
  logBuffer = [];
  logChain = logChain
    .then(async () => {
      if (!entries.length) return;
      const { [DEBUG_LOG_KEY]: log = [] } = await chrome.storage.local.get(DEBUG_LOG_KEY);
      log.push(...entries);
      if (log.length > MAX_ENTRIES) log.splice(0, log.length - MAX_ENTRIES);
      await chrome.storage.local.set({ [DEBUG_LOG_KEY]: log });
    })
    .catch(() => {});
  return logChain;
}
function blog(event, data) {
  if (!DEBUG) return;
  console.log(`[tab-switcher:bg] ${event}`, data ?? '');
  appendLog({ t: Date.now(), ctx: 'bg', event, data });
}

// ---------------------------------------------------------------------------
// MRU 状態（すべての更新を 1 本の Promise チェーンで直列化して競合を防ぐ）
// ---------------------------------------------------------------------------

let list = null;
let chain = Promise.resolve();

async function ensureLoaded() {
  if (list) return;
  const { [MRU_KEY]: stored = [] } = await chrome.storage.local.get(MRU_KEY);
  const tabs = await chrome.tabs.query({ windowType: 'normal' });
  list = mru.reconcile(stored, tabs.filter((t) => !isSwitcherUrl(t.url)), Date.now());
  await chrome.storage.local.set({ [MRU_KEY]: list });
}

/** fn(list) が返した新しい list を保存する。fn が同じ配列を返したら書き込まない */
function withState(fn) {
  const p = chain.then(async () => {
    await ensureLoaded();
    const next = await fn(list);
    if (next && next !== list) {
      list = next;
      await chrome.storage.local.set({ [MRU_KEY]: list });
    }
    return list;
  });
  chain = p.catch((e) => console.error('[tab-switcher] state update failed', e));
  return p;
}

/** ブラウザ起動ごとに変わる ID（storage.session は再起動と拡張の再読み込みで消える） */
let sessionIdPromise;
function getSessionId() {
  sessionIdPromise ??= (async () => {
    const { sessionId } = await chrome.storage.session.get('sessionId');
    if (sessionId) return sessionId;
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ sessionId: id });
    return id;
  })().catch((error) => {
    sessionIdPromise = null;
    throw error;
  });
  return sessionIdPromise;
}

// ---------------------------------------------------------------------------
// サムネイル撮影
// ---------------------------------------------------------------------------

const captureTimers = new Map(); // windowId -> timeout
let captureChain = Promise.resolve();
let lastCaptureAt = 0;

function enqueueCapture(windowId, tabId, opts) {
  const p = captureChain.then(() => captureNow(windowId, tabId, opts));
  captureChain = p.catch((e) => console.debug('[tab-switcher] capture skipped:', e?.message || e));
  return captureChain;
}

/** windowId ごとに 1 つだけ予約する（後から来た予約が前の予約を置き換える） */
function scheduleCapture(windowId, tabId, delayMs, reason) {
  clearTimeout(captureTimers.get(windowId));
  captureTimers.set(
    windowId,
    setTimeout(() => {
      captureTimers.delete(windowId);
      enqueueCapture(windowId, tabId, { reason });
    }, delayMs),
  );
}

async function isStillVisible(windowId, tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.active || tab.windowId !== windowId) return null;
  return tab;
}

async function isOverlayShownIn(tabId) {
  const { overlay } = await chrome.storage.session.get('overlay');
  return Boolean(overlay && overlay.tabId === tabId && Date.now() - overlay.at < OVERLAY_FLAG_TTL_MS);
}

/** 自動撮影の 1 分あたり上限。SW が止まっても数え直さないよう storage.session に記録する */
async function takeAutoBudget(max) {
  const { captureHistory = [] } = await chrome.storage.session.get('captureHistory');
  const { allowed, history } = consumeBudget(captureHistory, Date.now(), { windowMs: 60_000, max });
  await chrome.storage.session.set({ captureHistory: history });
  return allowed;
}

/**
 * @param {{reason: string, noWait?: boolean, job?: {cancelled: boolean}}} opts
 *   noWait … API の回数制限で待つ必要があるなら撮らずに諦める
 *   job    … 呼び出し側が cancelled=true にしたら、撮れても保存しない
 */
async function captureNow(windowId, tabId, { reason, noWait = false, job } = {}) {
  const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) {
    if (noWait) return;
    await sleep(wait);
  }

  const tab = await isStillVisible(windowId, tabId);
  if (!tab || tab.status !== 'complete') return;
  // 内部ページは、ショートカット・ボタンで起動した直後（activeTab が付与されている）だけ撮れる
  if (!isCapturableUrl(tab.url, { withActiveTab: reason === 'command' })) return;
  if (await isOverlayShownIn(tabId)) return;
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (!win || win.state === 'minimized' || win.type !== 'normal') return;

  const settings = await loadSettings();
  const key = stripHash(tab.url);
  const existing = await getThumb(key);
  const now = Date.now();
  const refreshIntervalMs = settings.refreshIntervalMin * 60_000;
  if (!shouldCapture({ reason, lastCapturedAt: existing?.capturedAt, now, refreshIntervalMs })) return;
  if (isAutomatic(reason) && !(await takeAutoBudget(settings.maxAutoCapturesPerMinute))) return;

  lastCaptureAt = Date.now();
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 85 });
  if (job?.cancelled) return;

  // 撮っている間に別のタブへ切り替わっていたら捨てる（別タブの画像を保存しないため）
  const after = await isStillVisible(windowId, tabId);
  if (!after || stripHash(after.url) !== key) return;

  const src = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(src);
  const { width, height } = fitSize(bitmap.width, bitmap.height, settings.thumbnailWidth, settings.thumbnailWidth);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 });

  const sessionId = await getSessionId();
  const tabKey = `${sessionId}:${tabId}`;
  await putThumb({
    key,
    url: tab.url,
    tabKey,
    blob,
    size: blob.size,
    width,
    height,
    capturedAt: Date.now(),
  });

  const meta = await listMeta();
  const victims = planEviction(meta, {
    maxEntries: settings.maxThumbnails,
    maxBytes: settings.maxThumbnailMB * 1024 * 1024,
  });
  await deleteKeys(victims);
  const evicted = new Set(victims);
  nativePanel.invalidatePreviews((entry) =>
    entry.urlKey === key || entry.recordKey === key || evicted.has(entry.recordKey) ||
    (entry.tabKey === tabKey && (!entry.key || entry.stale)),
  );
  scheduleNativeWarm();
}

// --- 定期更新（chrome.alarms） ------------------------------------------------

async function ensureAlarm() {
  const { refreshIntervalMin } = await loadSettings();
  const existing = await chrome.alarms.get(ALARM);
  if (!refreshIntervalMin) {
    if (existing) await chrome.alarms.clear(ALARM);
    return;
  }
  // SW が起きるたびに作り直すとタイマーがリセットされ続けるので、周期が変わったときだけ作る
  if (!existing || existing.periodInMinutes !== refreshIntervalMin) {
    await chrome.alarms.create(ALARM, { periodInMinutes: refreshIntervalMin, delayInMinutes: refreshIntervalMin });
  }
}

/** 各ウィンドウで表示中のタブのうち、サムネイルが古くなったものを撮り直す */
async function refreshVisibleTabs() {
  const settings = await loadSettings();
  if (!settings.refreshIntervalMin) return;
  // 画面ロック中は撮らない（真っ黒になりうるし、誰も見ていない）
  if ((await chrome.idle.queryState(60)) === 'locked') return;
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });
  const targets = pickPeriodicTargets(
    wins.map((w) => ({ id: w.id, focused: w.focused, state: w.state, tab: w.tabs?.find((t) => t.active) ?? null })),
    { max: MAX_WINDOWS_PER_ROUND },
  );
  for (const w of targets) enqueueCapture(w.id, w.tab.id, { reason: 'periodic' });
  await captureChain; // 撮り終わるまで SW を生かしておく
}

// ---------------------------------------------------------------------------
// 切り替えの 1 回分（launch）: ショートカット → （表示の遅延）→ UI を中央に出す → 確定
// 状態は storage.session の "launch" に置き、遷移は lib/session.js の純粋関数で決める。
// ショートカット・ページ側のキー（keywatch）・遅延タイマー・UI からの問い合わせは
// すべて 1 本の Promise チェーンで直列に処理する（順序が入れ替わると状態が壊れるため）。
// ---------------------------------------------------------------------------

let sessionChain = Promise.resolve();
let delayTimer = null;
let ctrlSignal = null;
let nativeWarmTimer = null;
const nativePanel = createNativePanel({
  log: blog,
  finish: (launch, tab) => enqueueSession('native-panel: finish', async () => {
    const current = await getLaunch();
    if (current?.nonce !== launch.nonce || current.phase !== 'showing') return;
    const ended = setLaunch({ ...current, phase: 'ended' });
    const switching = tab && tab.id !== launch.tabId
      ? switchTo(tab.id, launch.windowId, { focusWindow: false })
      : null;
    disarm(current);
    await Promise.all([ended, switching]);
  }),
});

function scheduleNativeWarm() {
  clearTimeout(nativeWarmTimer);
  nativeWarmTimer = setTimeout(async () => {
    try {
      if (!(await loadSettings()).nativePanel) return;
      const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      if (!win?.focused) return;
      await withState((l) => l);
      const tabs = (await chrome.tabs.query({ windowId: win.id })).filter((t) => !isSwitcherUrl(t.url));
      const active = tabs.find((t) => t.active);
      if (active) await nativePanel.warm(mru.orderTabs(list, tabs, active.id), getSessionId);
    } catch (error) {
      blog('native: サムネイルの先読みに失敗', { error: String(error) });
    }
  }, 100);
}

function enqueueSession(label, fn) {
  const p = sessionChain.then(fn);
  sessionChain = p.catch((e) => {
    console.error(`[tab-switcher] ${label} failed`, e);
    blog('session: 例外', { label, error: String(e?.message || e) });
  });
  return p;
}

async function getLaunch() {
  const { launch } = await chrome.storage.session.get('launch');
  return launch ?? null;
}

async function setLaunch(launch) {
  await chrome.storage.session.set({ launch });
}

async function activeTabOfWindow(windowId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  return tab ?? null;
}

// 修飾キーの記録（ページの見張りから届いたものを、タブをまたいでまとめる）。
// 同じキーボードの記録なので合わせてよい。切り替えた直後のタブは切り替え前のタブで起きた押下を
// 見ていないので、前のタブの記録で補う（SW の起動待ちでショートカットがまとめて届いたときや、
// 2 回目の押下の途中でタブが切り替わったときに、「まだ押している」と取り違えないため）。
let keyLog = [];
const KEYLOG_KEEP_MS = 5000;
/** この SW が起きた時刻。これに近い時刻に届いたショートカットは、起動待ちで遅れて届いたものとみなす */
const BOOT_AT = Date.now();
/** 起動からこの時間内に届いたショートカットは「遅れて届いた」扱い */
const WOKEN_WINDOW_MS = 400;
/** 遅れて届いた回を考え直すとき、押し始めを起動のどれだけ前まで探すか */
const WOKEN_LOOKBACK_MS = 1000;
/**
 * この起動で前の回までに割り当てた押下の範囲（この時刻までの down は前の回のもの）。
 * 押し始めではなく「離した時刻」まで割り当てる。タブが切り替わった直後のページは、続いている押下を
 * 最初のキー操作で「押した」と記録するので、1 回の押下が複数の down として記録に残ることがあるため。
 */
let claimedDownAt = null;

function claim(t) {
  if (Number.isFinite(t) && !(claimedDownAt >= t)) claimedDownAt = t;
}

/** 押し始め downAt の押下を離した時刻（まだ離していなければ null） */
function releaseTimeOf(downAt) {
  const kw = { held: null, transitions: keyLog };
  for (let i = 0; i < keyLog.length; i++) {
    const tr = keyLog[i];
    if (tr.down || tr.t <= downAt) continue;
    const next = keyLog[i + 1];
    if (!next || next.t - tr.t >= GLITCH_MS) return releasedSincePress(kw, downAt) ? tr.t : null;
  }
  return null;
}

/**
 * 前の回に使った押下を、離した時刻まで割り当てる。押し始めを見ないまま終わった回（downAt が null）は、
 * 後から見えた押下をその回のものとする。割り当てないと、次の回がその押下（や同じ押下の重複した記録）を
 * 自分のものとして拾い、「もう離した」と取り違える。
 */
function settleClaim(prev) {
  if (!prev || prev.commandAt == null) return;
  let downAt = prev.downAt;
  if (downAt == null) {
    const from = Number.isFinite(prev.claimedBefore) ? prev.claimedBefore : -Infinity;
    downAt = keyLog.find((tr) => tr.down && tr.t > from)?.t ?? null;
  }
  if (downAt == null) return;
  claim(downAt);
  claim(releaseTimeOf(downAt));
}

/** 受け取ったがまだ処理していないショートカットの数（起動待ちでまとめて届いたときに、何回分さかのぼるか） */
let queuedCommands = 0;

function noteTransitions(list = []) {
  const now = Date.now();
  const seen = new Set(keyLog.map((tr) => `${tr.down}@${tr.t}`));
  for (const tr of list) {
    if (!seen.has(`${tr.down}@${tr.t}`)) keyLog.push({ down: tr.down, t: tr.t });
  }
  keyLog = keyLog.filter((tr) => now - tr.t < KEYLOG_KEEP_MS).sort((a, b) => a.t - b.t);
  return keyLog;
}

/** 見張りの返事に、まとめた記録を合わせる（返事が無ければ記録だけで判断できる形にする） */
function withKeyLog(kw) {
  const transitions = noteTransitions(kw?.transitions);
  return kw ? { ...kw, transitions } : { held: null, transitions };
}

const fmtTransitions = (list, base) => (list || []).map((tr) => `${tr.down ? 'down' : 'up'}@${tr.t - base}`);

/** ショートカット・ツールバーのボタン */
/**
 * @param commandAt ショートカットを受けた時刻。ページ側の修飾キーの記録と突き合わせて
 *                  「その回の押下がもう離されたか」を判断するのに使う（chain で待たされる前に測る）
 */
function requestOpen(reverse, invokedTab, commandAt = Date.now(), { fromButton = false, fromCtrl = false } = {}) {
  queuedCommands++;
  enqueueSession('command', () => {
    queuedCommands--;
    return handleCommand(reverse, invokedTab, commandAt, fromButton, fromCtrl);
  });
}

async function handleCommand(reverse, invokedTab, commandAt, fromButton, fromCtrl) {
  const delta = reverse ? -1 : 1;
  const current = await getLaunch();
  const windowId = invokedTab?.windowId;
  const ownPopup = current?.mode === 'window' && isSwitcherUrl(invokedTab?.url) &&
    invokedTab.url.endsWith(`#${current.nonce}`);
  if (isLive(current, Date.now()) && (windowId == null || windowId === current.windowId || ownPopup)) {
    if (current.phase === 'pending' && current.commandAt != null && !fromButton) {
      // 遅延中に次のショートカットが来た。押したまま 2 回押したのか、離して押し直したのかを記録で確かめる。
      // ページの処理が遅いと「離した」の知らせより次のショートカットが先に届くため、知らせを待たずに見る
      const kw = withKeyLog(await queryKeywatch(current.tabId, current.nonce, current.commandAt, current.fromCtrl));
      const earlier = earlierReleasedPress(kw, current);
      if (earlier != null || releasedForPress(kw, current)) {
        blog('command: 前の回はもう離されていた → 前の回は一覧なしで切り替え、新しい回として扱う', {
          transitions: fmtTransitions(kw.transitions, current.commandAt),
          reassigned: earlier != null,
        });
        // 起動待ちで遅れて届いた前の回が、実はもっと前の押下だった → 前の回の押下を付け替え、
        // 割り当てをその回の前まで戻してから付け直す（後の割り当ての整理で元の押下を使わないように）
        let prev = current;
        if (earlier != null) {
          prev = { ...current, downAt: earlier };
          await setLaunch(prev);
          claimedDownAt = Number.isFinite(current.claimedBefore) ? current.claimedBefore : null;
        }
        settleClaim(prev);
        await dispatch(prev, { type: 'release' });
        await startLaunch(reverse, invokedTab, commandAt, fromButton, fromCtrl);
        return;
      }
    }
    blog('command: 進行中の launch に渡す', { phase: current.phase, delta });
    if (await dispatch(current, { type: 'command', delta })) return;
    blog('command: UI が応答しないので新しく開く');
  }
  await startLaunch(reverse, invokedTab, commandAt, fromButton, fromCtrl);
}

/**
 * この回に最後の押下を割り当てていたが、実はそれより前に「押して離した」押下があった場合、その押し始め。
 * 無ければ null。ショートカットの通知が遅れて（SW の起動待ち・ブラウザが忙しい）届いた時点で
 * 次の押下が始まっていると、1 回ずれて割り当てるため。
 * 遅延中に次のショートカットが来たとき（= 押下が 2 回あった）にだけ使う。1 回しか来なければ
 * 「少し前に ⌥ だけ押した（⌥+← など）」可能性があるので、付け替えない。
 */
function earlierReleasedPress(kw, launch) {
  if (launch.downAt == null) return null;
  const from = Number.isFinite(launch.claimedBefore)
    ? launch.claimedBefore
    : launch.woken
      ? BOOT_AT - WOKEN_LOOKBACK_MS
      : launch.commandAt - LATE_COMMAND_LOOKBACK_MS;
  if (!(from < launch.downAt)) return null;
  const cand = kw.transitions.find((tr) => tr.down && tr.t > from && tr.t < launch.downAt);
  return cand && releasedSincePress(kw, cand.t) ? cand.t : null;
}

/** 進行中の launch にイベントを渡す。UI が応答せず渡せなかったら false */
async function dispatch(launch, ev) {
  if (launch.phase === 'pending') {
    const r = reducePending(launch, ev);
    blog('pending: イベント', { ev: ev.type, delta: ev.delta, effects: r.effects, extra: r.launch.extra });
    await setLaunch(r.launch);
    await runEffects(r.launch, r.effects);
    return true;
  }
  if (launch.phase === 'showing') return forwardToUi(launch, ev);
  return false;
}

/** 表示中の UI にイベントを渡す。UI がまだ初期データを受け取っていなければ launch に溜める */
async function forwardToUi(launch, ev) {
  if (launch.nativePanel) return nativePanel.handle(launch.nonce, ev);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ui:key', nonce: launch.nonce, ev });
      if (res?.ok) {
        blog('showing: UI に渡した', { ev: ev.type, delta: ev.delta, attempt });
        return true;
      }
    } catch {
      /* 受け手なし */
    }
    const cur = await getLaunch();
    if (!cur || cur.nonce !== launch.nonce || cur.phase !== 'showing') return false;
    if (!cur.consumed) {
      const next = foldIntoLaunch(cur, ev);
      await setLaunch(next);
      blog('showing: UI の読み込み前なので溜めた', { ev: ev.type, extra: next.extra, released: next.released });
      return true;
    }
    // 初期データは渡したが、UI がまだ描画中で受け付けていない → 少し待って再送
    await sleep(80);
  }
  return false;
}

async function startLaunch(reverse, invokedTab, commandAt, fromButton, fromCtrl) {
  clearTimeout(delayTimer);
  settleClaim(await getLaunch());
  // ショートカットが渡してくるタブは押した瞬間のもの。高速に繰り返すと、前の回の切り替えが
  // 終わる前の（古い）タブのことがあるので、前の回の処理が済んだ今の表示中タブを使い直す
  let tab = null;
  const windowId = invokedTab?.windowId;
  if (windowId != null) tab = await activeTabOfWindow(windowId).catch(() => null);
  if (!tab) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    tab = win ? await activeTabOfWindow(win.id) : null;
  }
  if (!tab) tab = invokedTab?.id != null ? invokedTab : null;
  if (!tab) {
    blog('open: 対象タブが見つからない');
    return;
  }
  if (invokedTab?.id != null && invokedTab.id !== tab.id) {
    blog('open: ショートカットのタブと今の表示中タブが違う（前の回の切り替え直後）', { invoked: invokedTab.id, active: tab.id });
  }
  const settings = await loadSettings();
  const nativeReady = settings.nativePanel ? nativePanel.prepare() : Promise.resolve(false);
  const injectable = isInjectableUrl(tab.url);
  // 修飾キーを押した時点で先読みしておいた一覧があれば、それをこの回の一覧として使う
  const adopted = injectable && primed?.tabId === tab.id ? takePrime() : null;
  if (primed) dropPrime(primed, 'other-tab');
  let launch = newLaunch({
    nonce: adopted?.nonce ?? crypto.randomUUID(),
    reverse,
    tabId: tab.id,
    windowId: tab.windowId,
    mode: injectable ? 'overlay' : 'window',
    now: Date.now(),
  });
  launch = { ...launch, commandAt, fromCtrl, prewarm: Boolean(adopted), consumed: Boolean(adopted?.consumed) };
  if (adopted) prewarms.set(launch.nonce, adopted.ready);
  await setLaunch(launch);

  // ページ側の見張りを最初に始める（撮影などで遅れるほど、高速な繰り返しで取り違えやすくなるため）。
  // 返事に入っている修飾キーの記録とショートカットの時刻から、この回の押下がもう離されたかを決める
  const reply = injectable ? await armKeywatch(tab.id, launch.nonce, commandAt, fromCtrl) : null;
  const kw = reply && withKeyLog(reply);
  const ctrlSignalAt =
    fromCtrl && ctrlSignal?.windowId === tab.windowId &&
    ctrlSignal.at <= commandAt && commandAt - ctrlSignal.at < 30_000
      ? ctrlSignal.at
      : null;
  // ページ側で押下を見張れる場合は、パネルを出すタイミングに DOM の記録を優先する。
  const signalledAt = !kw || kw.focused === false ? ctrlSignalAt : null;
  // この回の押し始め。起動待ちで遅れて届いたなら、まだどの回にも割り当てていない最初の押下
  const woken = commandAt - BOOT_AT < WOKEN_WINDOW_MS;
  const downAt = kw
    ? pickPressStart(kw.transitions, commandAt, {
        woken,
        claimedAt: claimedDownAt,
        queuedAfter: queuedCommands,
        lookbackMs: LATE_COMMAND_LOOKBACK_MS,
        notBefore: BOOT_AT - WOKEN_LOOKBACK_MS,
      })
    : null;
  const claimedBefore = claimedDownAt;
  claim(downAt);
  launch = { ...launch, downAt, woken, claimedBefore, signalledAt, ctrlSignalAt };
  await setLaunch(launch);
  // ツールバーのボタンは修飾キーを使わないので、常にすぐ一覧を出す
  const observedKeys = signalledAt != null ? { focused: true, held: true, transitions: [] } : kw;
  const decision = fromButton ? 'show' : decideOnArm(observedKeys, commandAt, settings, { downAt, claimedBefore });
  blog('open: 開始', {
    url: tab.url,
    mode: launch.mode,
    decision,
    sinceCommandMs: Date.now() - commandAt,
    woken,
    queuedAfter: queuedCommands,
    downAt: downAt == null ? null : downAt - commandAt,
    keywatch: kw && {
      focused: kw.focused,
      top: kw.top,
      held: kw.held,
      // ショートカットを受けた時刻からの相対 ms（負 = それより前）
      transitions: fmtTransitions(kw.transitions, commandAt),
    },
    delayMs: settings.showDelayMs,
    primed: adopted ? { sincePrimeMs: Date.now() - adopted.at, consumed: adopted.consumed } : null,
    reverse,
  });

  if (decision === 'quickSwitch') {
    // もう離されている → 一覧を出さずに直前のタブへ。後から届く「離した」は ended なので無視される
    await dispatch(launch, { type: 'release' });
    return;
  }

  // 離れる直前の画面を撮る（切り替え後はもう撮れない）。一覧を出すのは待たせず、出す時点で
  // 終わっていなければ結果を捨てる（一覧が写り込まないように。showUi で cancelled にする）
  const job = { cancelled: false };
  captureJobs.set(launch.nonce, job);
  enqueueCapture(tab.windowId, tab.id, { reason: 'command', noWait: true, job });

  if (decision === 'delay') {
    // 遅延は修飾キーを押した時刻から測る（AltTab と同じ考え方: ⌃ を押してから 0.1 秒たっていれば、
    // Tab を押した瞬間に出す。⌃ を押してすぐ Tab を押し、両方 0.1 秒以内に離せば出さない）。
    // 押した時刻は、その押下でページが実際に受けた ⌃ / ⌥ の keydown（先読みの知らせ）だけを信じる。
    // 記録から推測した押し始め（downAt）は古い押下のことがあり、それで測ると一覧が早く出すぎるため。
    // 使えなければショートカットの時刻から測る（出るのが遅くなる側に倒す）
    const primedAt =
      adopted && adopted.releasedAt == null && Number.isFinite(adopted.downAt) && adopted.downAt <= commandAt
        ? adopted.downAt
        : null;
    const pressAt = signalledAt ?? primedAt ?? commandAt;
    const remaining = settings.showDelayMs - (Date.now() - pressAt);
    // 遅延の間に一覧を見えない状態で読み込んでおく（先読み）。時間が来たら見せるだけにして、
    // 押してから表示までの待ちを遅延の分だけにする。素早く離したら見えないまま片付ける
    launch = { ...launch, delayMs: settings.showDelayMs, prewarm: launch.mode === 'overlay' && !(await nativeReady) };
    await setLaunch(launch);
    const nonce = launch.nonce;
    if (launch.prewarm && !adopted) prewarmOverlay(tab, nonce);
    if (remaining <= 0) {
      // 修飾キーを押してから遅延の分はもう過ぎていて、まだ押されている → すぐ出す
      blog('open: 修飾キーを押してから遅延が過ぎている → すぐ出す', { sincePressMs: Date.now() - pressAt });
      await dispatch(launch, { type: 'timer' });
      return;
    }
    delayTimer = setTimeout(() => enqueueSession('timer', () => onDelayTimer(nonce)), remaining);
    return;
  }
  // 遅延なし（設定で 0・離して確定がオフ・内部ページ・見張りを差し込めない）→ すぐ出す
  await dispatch(launch, { type: 'timer' });
}

async function onDelayTimer(nonce) {
  const launch = await getLaunch();
  if (!launch || launch.nonce !== nonce || launch.phase !== 'pending') return;
  if (launch.signalledAt != null) {
    await dispatch(launch, { type: 'timer' });
    return;
  }
  // 念のため、出す直前にページの記録をもう一度見る。「離した」の知らせが何かの理由で
  // 届かなかった（取りこぼした）だけなら、一覧を出さずに切り替える
  const reply = launch.mode === 'overlay' ? await queryKeywatch(launch.tabId, nonce, launch.commandAt, launch.fromCtrl) : null;
  const kw = withKeyLog(reply);
  // この回の押下を一度も見ないまま 0.8 秒たち、いま修飾キーが離れている → 押下の割り当てがずれていた
  // （ショートカットの通知が押下の間隔より遅れた）か、見えないうちに押して離した。どちらも一覧は要らない
  const unseen = launch.downAt == null && !kw.transitions.some((tr) => tr.down && !(tr.t <= launch.claimedBefore));
  if (releasedForPress(kw, launch) || (unseen && reply?.held === false)) {
    blog('timer: 確かめ直したらもう離されていた → 一覧を出さずに切り替え', {
      transitions: fmtTransitions(kw.transitions, launch.commandAt),
    });
    await dispatch(launch, { type: 'release' });
    return;
  }
  blog('timer: 遅延が過ぎても押されたまま → UI を出す', { delayMs: launch.delayMs, rechecked: Boolean(reply) });
  await dispatch(launch, { type: 'timer' });
}

/** 常駐している見張りに今の記録を問い合わせる（差し込みはしない。UI を出すのを遅らせないよう短く待つ） */
async function queryKeywatch(tabId, nonce, commandAt, fromCtrl) {
  try {
    const res = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: 'kw:arm', nonce, commandAt, fromCtrl }),
      sleep(QUERY_KEYWATCH_TIMEOUT_MS).then(() => null),
    ]);
    return res?.present ? res : null;
  } catch {
    return null;
  }
}

async function runEffects(launch, effects) {
  for (const effect of effects) {
    if (effect === 'show') await showUi(launch);
    else if (effect === 'quickSwitch') await quickSwitch(launch);
    else if (effect === 'disarm') disarm(launch);
  }
}

function disarm(launch) {
  nativePanel.hide(launch.nonce);
  clearTimeout(delayTimer);
  captureJobs.delete(launch.nonce);
  chrome.tabs.sendMessage(launch.tabId, { type: 'kw:disarm', nonce: launch.nonce }).catch(() => {});
  // 先読みしたが見せないまま終わった → 見えない一覧を片付ける
  if (launch.prewarm && !launch.shownAt) {
    prewarms.delete(launch.nonce);
    closeOverlayIn(launch.tabId, launch.nonce);
  }
}

// --- 先読み ------------------------------------------------------------------

/** 撮影の取り消し用（nonce → job）。一覧を見せる直前に cancelled にする */
const captureJobs = new Map();
/** 先読み中・済みの一覧（nonce → 差し込みの結果の Promise<boolean>） */
const prewarms = new Map();

function closeOverlayIn(tabId, nonce) {
  chrome.tabs.sendMessage(tabId, { type: 'overlay:close', nonce }, { frameId: 0 }).catch(() => {});
}

/** 見えない状態で一覧を差し込み、読み込ませておく。差し込み終わる前にこの回が終わっていたら片付ける */
function prewarmOverlay(tab, nonce) {
  const p = openOverlay(tab, nonce, { hidden: true }).then(async (ok) => {
    const cur = await getLaunch();
    const live = cur && cur.nonce === nonce && cur.phase !== 'ended';
    blog('prewarm: 見えない一覧を差し込んだ', { ok, live });
    if (ok && !live) closeOverlayIn(tab.id, nonce);
    return ok;
  });
  prewarms.set(nonce, p);
}

// --- 修飾キーを押した時点での先読み（prime） ------------------------------------
// ⌃ / ⌥ を押した瞬間にページの見張りが kw:prime を送ってくる。SW を起こし、見えない一覧を差し込んで
// 読み込ませておく。ショートカットが来たらその一覧を見せるだけなので、押したまま Tab を押した瞬間に出せる。
// ショートカットが来ないまま離した・ほかのキーを押した（⌃A など）ら、少し待ってから片付ける。

/**
 * { tabId, nonce, at, downAt, releasedAt, ready: Promise<boolean>, consumed, timer }
 * downAt … ページが受けた ⌃ / ⌥ の keydown の時刻。遅延はここから測る（その押下が続いている間だけ）
 */
let primed = null;
/** 離した知らせ（kw:unprime）からこの時間たってもショートカットが来なければ片付ける。
 *  ショートカットの通知がページの「離した」より遅れて届くことがあるため、すぐには消さない */
const PRIME_RELEASE_GRACE_MS = 400;
/** 押しっぱなしで放置されたときの上限 */
const PRIME_MAX_MS = 15_000;

function onPrime(msg, sender) {
  const tabId = sender.tab?.id;
  if (Number.isFinite(msg.t)) noteTransitions([{ down: true, t: msg.t }]);
  enqueueSession('prime', async () => {
    if (tabId == null || !isInjectableUrl(sender.tab.url)) return;
    if (primed && primed.tabId === tabId) {
      // まだ片付けていない先読みがある → 使い回す（新しい押下として測り直す）
      primed.downAt = Number.isFinite(msg.t) ? msg.t : Date.now();
      primed.releasedAt = null;
      armPrimeTimer(primed, PRIME_MAX_MS);
      return;
    }
    if (isLive(await getLaunch(), Date.now())) return; // 表示中・遅延中は要らない
    if (primed) dropPrime(primed, 'other-tab');
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.active) return;
    const p = {
      tabId,
      nonce: crypto.randomUUID(),
      at: Date.now(),
      downAt: Number.isFinite(msg.t) ? msg.t : Date.now(),
      releasedAt: null,
      consumed: false,
      timer: null,
    };
    primed = p;
    armPrimeTimer(p, PRIME_MAX_MS);
    if ((await loadSettings()).nativePanel && await nativePanel.prepare()) {
      p.ready = Promise.resolve(false);
      return;
    }
    p.ready = openOverlay(tab, p.nonce, { hidden: true }).then(async (ok) => {
      // 差し込み終わる前に片付けた・引き取った回がもう終わっていたなら外す（見えない一覧を残さない）
      const cur = await getLaunch();
      const used = primed === p || (cur && cur.nonce === p.nonce && cur.phase !== 'ended');
      if (ok && !used) closeOverlayIn(tabId, p.nonce);
      blog('prime: 見えない一覧を差し込んだ', { ok, used, adopted: Boolean(p.adopted), ms: Date.now() - p.at });
      return ok;
    });
  });
}

function onUnprime(msg, sender) {
  enqueueSession('unprime', async () => {
    if (!primed || primed.tabId !== sender.tab?.id) return;
    primed.releasedAt = Date.now();
    armPrimeTimer(primed, PRIME_RELEASE_GRACE_MS);
  });
}

function armPrimeTimer(p, ms) {
  clearTimeout(p.timer);
  p.timer = setTimeout(() => enqueueSession('prime:expire', async () => dropPrime(p, 'expired')), ms);
}

/** 先読みをこの回のものとして引き取る */
function takePrime() {
  const p = primed;
  primed = null;
  clearTimeout(p.timer);
  p.adopted = true;
  return p;
}

function dropPrime(p, reason) {
  if (primed !== p) return;
  primed = null;
  clearTimeout(p.timer);
  blog('prime: 片付けた', { reason });
  closeOverlayIn(p.tabId, p.nonce);
}

/** 先読みした一覧を見せる。見せられなければ false（呼び出し側が普通に開き直す） */
async function revealOverlay(tabId, launch) {
  // overlay.js（ページに差し込み済み）に直接頼む。executeScript より往復が軽い
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'overlay:reveal', nonce: launch.nonce }, { frameId: 0 });
    if (res?.ok !== true) return false;
  } catch {
    return false;
  }
  // UI に「見えた」と、遅延中に起きたこと（選択の移動など）を伝える。UI がまだ読み込み中なら、
  // UI は読み込み後に getSwitcherData の phase（showing）を見て自分で見せる
  const state = {
    extra: launch.extra || 0,
    gesture: launch.gesture,
    reverse: Boolean(launch.reverse),
    released: launch.released,
    cancelled: launch.cancelled,
    confirmOnLoad: launch.confirmOnLoad,
    fromCtrl: Boolean(launch.fromCtrl),
  };
  chrome.runtime.sendMessage({ type: 'ui:reveal', nonce: launch.nonce, state }).catch(() => {});
  return true;
}

/** ページの全フレームの keywatch に「見張り開始」を伝える。常駐していなければ差し込む */
async function armKeywatch(tabId, nonce, commandAt, fromCtrl) {
  const arm = () =>
    Promise.race([chrome.tabs.sendMessage(tabId, { type: 'kw:arm', nonce, commandAt, fromCtrl }), sleep(300).then(() => null)]);
  try {
    const res = await arm();
    if (res?.present) return res;
  } catch {
    /* 常駐していない（拡張を入れる前から開いていたタブなど） */
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/keywatch.js'] });
    blog('keywatch: 差し込んだ', { tabId });
  } catch (e) {
    blog('keywatch: 差し込みに失敗', { error: String(e?.message || e) });
    return null;
  }
  try {
    const res = await arm();
    return res?.present ? res : null;
  } catch {
    return null;
  }
}

/** UI を出さずに、直前のタブ（並べた一覧の 2 番目）へ切り替える */
async function quickSwitch(launch) {
  const [ordered, win] = await Promise.all([
    orderedTabsFor(launch),
    chrome.windows.get(launch.windowId).catch(() => null),
  ]);
  const index = quickSwitchIndex(ordered.length, launch.reverse, launch.extra);
  const target = ordered[index];
  blog('quickSwitch: UI を出さずに切り替え', { index, title: target?.title, sameTab: target?.id === launch.tabId });
  if (target && target.id !== launch.tabId) {
    await switchTo(target.id, launch.windowId, { focusWindow: win?.focused !== true });
  }
}

async function switchTo(tabId, windowId, { focusWindow = true } = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.windowId !== windowId) return;
  await chrome.tabs.update(tabId, { active: true });
  if (focusWindow) await chrome.windows.update(windowId, { focused: true });
}

/** UI を中央に出す。通常ページはオーバーレイ、だめなら元ウィンドウの中央に別ウィンドウ */
async function showUi(launch) {
  clearTimeout(delayTimer);
  const tab = await chrome.tabs.get(launch.tabId).catch(() => null);
  if (!tab || !tab.active || tab.windowId !== launch.windowId) {
    blog('show: 元のタブがもう表示されていないので出さない');
    await setLaunch({ ...launch, phase: 'ended' });
    disarm(launch);
    return;
  }
  launch = { ...launch, shownAt: Date.now() };
  await setLaunch(launch);
  // 見せる前に、終わっていない撮影の結果を捨てる印を付ける（一覧が写り込んだ画像を保存しない）
  const job = captureJobs.get(launch.nonce);
  if (job) job.cancelled = true;
  captureJobs.delete(launch.nonce);
  const settings = await loadSettings();
  if (settings.nativePanel) {
    const [bounds, tabs] = await Promise.all([
      chrome.windows.get(launch.windowId).catch(() => null),
      orderedTabsFor(launch),
    ]);
    if (await nativePanel.show(launch, tabs, bounds, settings.confirmOnRelease, getSessionId)) {
      const pre = prewarms.get(launch.nonce);
      prewarms.delete(launch.nonce);
      await setLaunch({ ...launch, nativePanel: true, consumed: true });
      pre?.then((ok) => {
        if (ok) closeOverlayIn(tab.id, launch.nonce);
      });
      return;
    }
  }
  if (launch.mode === 'overlay') {
    // 表示より先に「このタブは撮らない」印を付ける（自動撮影にオーバーレイが写り込まないように）
    await chrome.storage.session.set({ overlay: { tabId: tab.id, at: Date.now(), nonce: launch.nonce } });
    const pre = prewarms.get(launch.nonce);
    prewarms.delete(launch.nonce);
    let ok = false;
    let how = 'open';
    if (pre && (await pre)) {
      ok = await revealOverlay(tab.id, launch);
      how = ok ? 'reveal' : 'reveal-failed';
    }
    if (!ok) ok = await openOverlay(tab, launch.nonce);
    blog('show: overlay の結果', { ok, how, tabId: tab.id, sinceCommandMs: Date.now() - (launch.commandAt ?? Date.now()) });
    if (ok) return;
    await chrome.storage.session.remove('overlay');
    await setLaunch({ ...(await getLaunch()), mode: 'window' });
  }
  blog('show: 中央の別ウィンドウで開く', { url: tab.url });
  await openCenteredWindow(tab.windowId, launch.nonce);
}

/** 通常ページ: content script でページ中央に iframe を重ねる */
async function openOverlay(tab, nonce, { hidden = false } = {}) {
  const url = `${SWITCHER_PAGE}?mode=overlay#${nonce}`;
  const run = (async () => {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/overlay.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (u, n, h) => globalThis.__tabSwitcherOverlay?.open(u, n, { hidden: h }) ?? false,
      args: [url, nonce, hidden],
    });
    return res?.result === true;
  })().catch((e) => {
    console.debug('[tab-switcher] overlay injection failed:', e?.message || e);
    blog('overlay: 差し込みに失敗', { error: String(e?.message || e) });
    return false;
  });
  const ok = await Promise.race([run, sleep(OVERLAY_INJECT_TIMEOUT_MS).then(() => 'timeout')]);
  if (ok === 'timeout') blog('overlay: 差し込みが時間切れ', { ms: OVERLAY_INJECT_TIMEOUT_MS });
  if (ok !== 'timeout') return ok;
  // 遅れて出てしまったら、別ウィンドウと二重にならないよう外す
  run.then((late) => {
    if (!late) return;
    chrome.scripting
      .executeScript({ target: { tabId: tab.id }, func: () => globalThis.__tabSwitcherOverlay?.close() })
      .catch(() => {});
  });
  return false;
}

/** 内部ページなど: 元のウィンドウの中央に type=popup のウィンドウを開く */
async function openCenteredWindow(windowId, nonce) {
  const base =
    (await chrome.windows.get(windowId).catch(() => null)) ??
    (await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null));
  const usable = base && base.state !== 'minimized' ? base : null;
  await chrome.windows.create({
    url: `${SWITCHER_PAGE}?mode=window#${nonce}`,
    type: 'popup',
    focused: true,
    ...centerRect(usable),
  });
}

/** UI に並べる順のタブ（quickSwitch と UI で同じ並びを使う） */
async function orderedTabsFor(launch) {
  if (launch.windowId == null) return [];
  await withState((l) => l); // 読み込みと突き合わせを済ませる
  const tabs = (await chrome.tabs.query({ windowId: launch.windowId })).filter((t) => !isSwitcherUrl(t.url));
  return mru.orderTabs(list, tabs, launch.tabId);
}

/** ページの keywatch から届くメッセージ → launch のイベント */
const KEYWATCH_EVENTS = {
  'kw:release': 'release',
  'kw:modDown': 'modDown',
  'kw:shiftDown': 'shiftDown',
  'kw:shiftUp': 'shiftUp',
  'kw:tab': 'tab',
  'kw:enter': 'enter',
  'kw:escape': 'escape',
};

function onKeywatchMessage(msg, sender) {
  const ev = { type: KEYWATCH_EVENTS[msg.type], delta: msg.delta, repeat: msg.repeat, modifierHeld: msg.modifierHeld };
  if (msg.type === 'kw:release' && Number.isFinite(msg.releasedAt)) {
    ev.confirmedRelease = true; // keywatch 側で押し直しを確認済み
    const notes = [{ down: false, t: msg.releasedAt }];
    if (msg.pressedAt > 0) notes.push({ down: true, t: msg.pressedAt });
    noteTransitions(notes);
  }
  enqueueSession('keywatch', async () => {
    const launch = await getLaunch();
    if (!launch || launch.nonce !== msg.nonce || sender.tab?.id !== launch.tabId || !isLive(launch, Date.now())) {
      blog('kw: 対象外のイベント', { ev: ev.type, phase: launch?.phase });
      return;
    }
    blog('kw: イベント', { ev: ev.type, delta: ev.delta, early: msg.early, phase: launch.phase, frameId: sender.frameId });
    if (!(await dispatch(launch, ev))) {
      blog('kw: UI が応答しないので終える');
      await setLaunch({ ...launch, phase: 'ended' });
      disarm(launch);
    }
  });
}

/** UI が閉じた（overlay の content script または UI 自身から） */
function onSwitcherClosed(msg) {
  enqueueSession('closed', async () => {
    if (primed && primed.nonce === msg.nonce) {
      primed = null; // ページが読み込み直された・裏に回ったなどで、先読みした一覧が消えた
      blog('prime: 先読みした一覧が閉じた');
    }
    const launch = await getLaunch();
    if (launch && launch.nonce === msg.nonce && launch.phase !== 'ended' && !launch.nativePanel) {
      blog('closed: UI が閉じた', { phase: launch.phase });
      await setLaunch({ ...launch, phase: 'ended' });
      disarm(launch);
    }
    const { overlay } = await chrome.storage.session.get('overlay');
    if (overlay && overlay.nonce === msg.nonce) await chrome.storage.session.remove('overlay');
  });
}

// ---------------------------------------------------------------------------
// UI へのデータ提供
// ---------------------------------------------------------------------------

function getSwitcherData(msg, sender) {
  return enqueueSession('getSwitcherData', async () => {
    let launch = await getLaunch();
    if (!launch || !msg.nonce || msg.nonce !== launch.nonce) {
      // 修飾キーを押した時点で先読みした一覧（まだショートカットは来ていない）
      if (!primed || !msg.nonce || msg.nonce !== primed.nonce || sender.tab?.id !== primed.tabId) {
        // 合言葉が一致しない = この拡張が開いた UI ではない（ページが iframe を勝手に埋め込んだ等）
        return { error: '無効な呼び出しです' };
      }
      primed.consumed = true;
      const tab = await chrome.tabs.get(primed.tabId).catch(() => null);
      launch = { ...newLaunch({ nonce: primed.nonce, tabId: primed.tabId, windowId: tab?.windowId, mode: 'overlay', now: Date.now() }) };
    } else {
      if (launch.mode === 'overlay' && sender.tab?.id !== launch.tabId) return { error: '無効な呼び出しです' };
      await setLaunch({ ...launch, consumed: true });
    }

    const settings = await loadSettings();
    const ordered = await orderedTabsFor(launch);
    const sessionId = await getSessionId();
    blog('getSwitcherData', {
      extra: launch.extra,
      released: launch.released,
      cancelled: launch.cancelled,
      confirmOnLoad: launch.confirmOnLoad,
      shiftAbsorb: launch.gesture?.shiftAbsorb,
    });

    return {
      sessionId,
      settings,
      reverse: Boolean(launch.reverse),
      extra: launch.extra || 0,
      gesture: launch.gesture,
      released: launch.released,
      cancelled: launch.cancelled,
      confirmOnLoad: launch.confirmOnLoad,
      fromCtrl: Boolean(launch.fromCtrl),
      hostTabId: launch.mode === 'overlay' ? launch.tabId : null,
      // pending = 先読み（まだ見せない）。UI は ui:reveal が来るまで見えないまま待つ
      phase: launch.phase,
      tabs: ordered.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        title: t.title || '',
        url: mru.tabUrl(t),
        discarded: Boolean(t.discarded),
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// イベント（リスナーは必ずトップレベルで同期的に登録する: SW 再起動時に取りこぼさないため）
// ---------------------------------------------------------------------------

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  scheduleNativeWarm();
  enqueueSession('native-panel: tab activated', async () => {
    const launch = await getLaunch();
    if (!launch?.nativePanel || launch.phase !== 'showing' || launch.windowId !== windowId || launch.tabId === tabId) return;
    await setLaunch({ ...launch, phase: 'ended' });
    disarm(launch);
  });
  withState(async (l) => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || isSwitcherUrl(tab.url)) return l;
    return mru.touch(l, tab, Date.now());
  });
  scheduleCapture(windowId, tabId, CAPTURE_DELAY_ON_ACTIVATE_MS, 'activated');
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url != null || changeInfo.title != null) {
    withState((l) => {
      if (isSwitcherUrl(tab.url)) return l;
      const updated = mru.update(l, tabId, { url: mru.tabUrl(tab), title: tab.title, windowId: tab.windowId });
      return updated === l ? mru.adopt(l, tab) : updated;
    });
  }
  if (changeInfo.status === 'loading') {
    // ページが読み込み直された → オーバーレイは消えているので撮影禁止を解く
    chrome.storage.session.get('overlay').then(({ overlay }) => {
      if (overlay?.tabId === tabId) chrome.storage.session.remove('overlay');
    });
  }
  if (!tab.active) return;
  if (changeInfo.status === 'complete') {
    scheduleCapture(tab.windowId, tabId, CAPTURE_DELAY_ON_COMPLETE_MS, 'complete');
  } else if ((changeInfo.url != null || changeInfo.title != null) && tab.status === 'complete') {
    // 読み込み済みのページで内容が変わった（SPA の遷移、未読数つきタイトルの更新など）
    scheduleCapture(tab.windowId, tabId, CAPTURE_DELAY_ON_CHANGE_MS, 'contentChanged');
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  withState((l) => mru.adopt(l, tab));
});

chrome.tabs.onRemoved.addListener((tabId, { isWindowClosing }) => {
  // ウィンドウごと閉じた（終了時を含む）場合は孤児として残し、再起動後に URL で照合する
  withState((l) => (isWindowClosing ? mru.orphanize(l, tabId, Date.now()) : mru.remove(l, tabId)));
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  withState((l) => mru.replaceTabId(l, removedTabId, addedTabId));
});

chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  withState((l) => mru.update(l, tabId, { windowId: newWindowId }));
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  enqueueSession('native-panel: focus', async () => {
    const launch = await getLaunch();
    if (!launch?.nativePanel || launch.phase !== 'showing' || launch.windowId === windowId) return;
    await setLaunch({ ...launch, phase: 'ended' });
    disarm(launch);
  });
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  scheduleNativeWarm();
  const tab = await activeTabOfWindow(windowId).catch(() => null);
  if (!tab || isSwitcherUrl(tab.url)) return;
  withState((l) => (l[0]?.tabId === tab.id ? l : mru.touch(l, tab, Date.now())));
  scheduleCapture(windowId, tab.id, CAPTURE_DELAY_ON_ACTIVATE_MS, 'activated');
});

// Karabiner が物理 Ctrl の押下／解放を Brave のショートカットとして通知する。
function handleCtrlSignal(down, tab, at) {
  enqueueSession('ctrl-signal', async () => {
    if (down) {
      if (tab?.windowId != null) ctrlSignal = { windowId: tab.windowId, at };
      return;
    }
    const press = ctrlSignal;
    ctrlSignal = null;
    if (!press) return;
    const launch = await getLaunch();
    // 解放時のフォーカスは一覧の別ウィンドウに移っていることがある。
    if (!isLive(launch, at) || launch.ctrlSignalAt !== press.at) return;
    if (launch.signalledAt == null) {
      // 通常ページでは、同じ回の左 Ctrl の keyup があり、右 Ctrl も残っていないことを確かめる。
      if (tab?.windowId !== launch.windowId) return;
      const released = await Promise.race([
        chrome.tabs.sendMessage(launch.tabId, { type: 'kw:ctrlRelease', nonce: launch.nonce }).catch(() => null),
        sleep(CTRL_RELEASE_CHECK_MS).then(() => null),
      ]);
      if (!(released?.releasedAt >= launch.commandAt) || Math.abs(released.releasedAt - at) > CTRL_RELEASE_MATCH_MS) return;
    }
    await dispatch(launch, { type: 'release', confirmedRelease: true });
  });
}

chrome.commands.onCommand.addListener((command, tab) => {
  const commandAt = Date.now();
  blog('command', { command, tabId: tab?.id, url: tab?.url, at: commandAt });
  // -ctrl は Karabiner で Ctrl+Tab → ⌃Q に付け替えたとき用（修飾キーが Ctrl のまま変わらない）
  if (command === 'ctrl-signal-down' || command === 'ctrl-signal-up') {
    handleCtrlSignal(command === 'ctrl-signal-down', tab, commandAt);
  } else if (command === 'open-switcher' || command === 'open-switcher-ctrl') {
    requestOpen(false, tab, commandAt, { fromCtrl: command === 'open-switcher-ctrl' });
  } else if (command === 'open-switcher-reverse' || command === 'open-switcher-ctrl-reverse') {
    requestOpen(true, tab, commandAt, { fromCtrl: command === 'open-switcher-ctrl-reverse' });
  }
});

// ツールバーのボタンを押したときも同じく中央に開く
chrome.action.onClicked.addListener((tab) => requestOpen(false, tab, Date.now(), { fromButton: true }));

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) refreshVisibleTabs().catch((e) => console.debug('[tab-switcher] refresh failed', e));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    settingsCache = sanitizeSettings(changes.settings.newValue);
    if (settingsCache.nativePanel) scheduleNativeWarm();
    else nativePanel.invalidatePreviews();
    ensureAlarm();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'native:clearPreviews' && sender.url === chrome.runtime.getURL('options/options.html')) {
    nativePanel.invalidatePreviews();
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === 'debug:log' && sender.id === chrome.runtime.id) {
    appendLog(msg.entry);
    return false;
  }
  if (msg?.type === 'getSwitcherData') {
    getSwitcherData(msg, sender).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true; // 非同期で応答する
  }
  if (msg?.type === 'switchTo' && sender.id === chrome.runtime.id && isSwitcherUrl(sender.url)) {
    blog('switchTo', { tabId: msg.tabId, windowId: msg.windowId });
    switchTo(msg.tabId, msg.windowId).then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ error: String(e?.message || e) }),
    );
    return true;
  }
  if (msg?.type === 'debug:flush' && sender.id === chrome.runtime.id) {
    flushLog().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'kw:prime' && sender.id === chrome.runtime.id && sender.tab) {
    onPrime(msg, sender);
    return false;
  }
  if (msg?.type === 'kw:unprime' && sender.id === chrome.runtime.id && sender.tab) {
    onUnprime(msg, sender);
    return false;
  }
  if (msg?.type === 'kw:note' && sender.id === chrome.runtime.id) {
    const tr = msg.transition;
    if (tr && typeof tr.down === 'boolean' && Number.isFinite(tr.t)) noteTransitions([tr]);
    return false;
  }
  if (KEYWATCH_EVENTS[msg?.type] && sender.id === chrome.runtime.id) {
    onKeywatchMessage(msg, sender);
    return false;
  }
  if (msg?.type === 'switcherClosed') {
    onSwitcherClosed(msg);
  }
  return false;
});

chrome.runtime.onStartup.addListener(() => {
  withState((l) => l);
  scheduleNativeWarm();
});
chrome.runtime.onInstalled.addListener(() => {
  withState((l) => l);
  injectKeywatchIntoOpenTabs();
  scheduleNativeWarm();
});

/**
 * manifest の content_scripts は、拡張を入れた（再読み込みした）時点で開いていたタブには入らない。
 * そのままだと最初の 1 回は修飾キーの記録が無く「もう離したか」が分からないので、入れておく。
 */
async function injectKeywatchIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ windowType: 'normal' });
  let ok = 0;
  await Promise.all(
    tabs
      .filter((t) => isInjectableUrl(t.url) && !t.discarded)
      .map((t) =>
        chrome.scripting
          .executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content/keywatch.js'] })
          .then(() => ok++)
          .catch(() => {}),
      ),
  );
  blog('keywatch: 開いているタブに差し込んだ', { ok, total: tabs.length });
}

ensureAlarm().catch((e) => console.debug('[tab-switcher] alarm setup failed', e));
