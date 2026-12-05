// service worker（MV3）。
// MV3 の SW は 30 秒ほど何もしないと止まるので、MRU は毎回 chrome.storage.local に書き、
// 起き直すたびに保存値と実在タブを突き合わせて（reconcile）から使う。
// メモリ上の値はキャッシュに過ぎず、止まって困る状態は storage.session / local に置く。

import * as mru from './lib/mru.js';
import { isCapturableUrl, isInjectableUrl, stripHash } from './lib/url.js';
import { fitSize, planEviction } from './lib/thumbs.js';
import { shouldCapture, isAutomatic, consumeBudget, pickPeriodicTargets } from './lib/refresh.js';
import { centerRect } from './lib/geometry.js';
import { newLaunch, reducePending, foldIntoLaunch, quickSwitchIndex, isLive } from './lib/session.js';
import { decideOnArm } from './lib/keystate.js';
import { loadSettings } from './lib/settings.js';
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
/** UI を開く直前の撮影に待つ上限。これを過ぎた撮影結果はオーバーレイが写り込みうるので捨てる */
const PRE_OPEN_CAPTURE_TIMEOUT_MS = 150;
/** content script の差し込みに待つ上限。過ぎたら中央の別ウィンドウで開く */
const OVERLAY_INJECT_TIMEOUT_MS = 500;
/** オーバーレイ表示中はそのタブを撮らない（写り込み防止）。閉じた通知が来なかった場合の保険の期限 */
const OVERLAY_FLAG_TTL_MS = 2 * 60 * 1000;
/** 定期更新で 1 回に撮るウィンドウ数の上限 */
const MAX_WINDOWS_PER_ROUND = 4;

const isSwitcherUrl = (url) => Boolean(url && url.startsWith(SWITCHER_PAGE));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 一時的なデバッグログ（lib/debug.js の DEBUG で切り替え）。全コンテキストのログをここで直列に保存する
// ---------------------------------------------------------------------------

let logChain = Promise.resolve();
function appendLog(entry) {
  if (!DEBUG) return;
  logChain = logChain
    .then(async () => {
      const { [DEBUG_LOG_KEY]: log = [] } = await chrome.storage.local.get(DEBUG_LOG_KEY);
      log.push(entry);
      if (log.length > MAX_ENTRIES) log.splice(0, log.length - MAX_ENTRIES);
      await chrome.storage.local.set({ [DEBUG_LOG_KEY]: log });
    })
    .catch(() => {});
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
async function getSessionId() {
  const { sessionId } = await chrome.storage.session.get('sessionId');
  if (sessionId) return sessionId;
  const id = crypto.randomUUID();
  await chrome.storage.session.set({ sessionId: id });
  return id;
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
  await putThumb({
    key,
    url: tab.url,
    tabKey: `${sessionId}:${tabId}`,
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

/** ショートカット・ツールバーのボタン */
/**
 * @param commandAt ショートカットを受けた時刻。ページ側の修飾キーの記録と突き合わせて
 *                  「その回の押下がもう離されたか」を判断するのに使う（chain で待たされる前に測る）
 */
function requestOpen(reverse, invokedTab, commandAt = Date.now(), { fromButton = false } = {}) {
  enqueueSession('command', () => handleCommand(reverse, invokedTab, commandAt, fromButton));
}

async function handleCommand(reverse, invokedTab, commandAt, fromButton) {
  const delta = reverse ? -1 : 1;
  const current = await getLaunch();
  if (isLive(current, Date.now())) {
    blog('command: 進行中の launch に渡す', { phase: current.phase, delta });
    if (await dispatch(current, { type: 'command', delta })) return;
    blog('command: UI が応答しないので新しく開く');
  }
  await startLaunch(reverse, invokedTab, commandAt, fromButton);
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

async function startLaunch(reverse, invokedTab, commandAt, fromButton = false) {
  clearTimeout(delayTimer);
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
  const injectable = isInjectableUrl(tab.url);
  let launch = newLaunch({
    nonce: crypto.randomUUID(),
    reverse,
    tabId: tab.id,
    windowId: tab.windowId,
    mode: injectable ? 'overlay' : 'window',
    now: Date.now(),
  });
  await setLaunch(launch);

  // ページ側の見張りを最初に始める（撮影などで遅れるほど、高速な繰り返しで取り違えやすくなるため）。
  // 返事に入っている修飾キーの記録とショートカットの時刻から、この回の押下がもう離されたかを決める
  const kw = injectable ? await armKeywatch(tab.id, launch.nonce, commandAt) : null;
  // ツールバーのボタンは修飾キーを使わないので、常にすぐ一覧を出す
  const decision = fromButton ? 'show' : decideOnArm(kw, commandAt, settings);
  blog('open: 開始', {
    url: tab.url,
    mode: launch.mode,
    decision,
    sinceCommandMs: Date.now() - commandAt,
    keywatch: kw && {
      focused: kw.focused,
      top: kw.top,
      held: kw.held,
      // ショートカットを受けた時刻からの相対 ms（負 = それより前）
      transitions: (kw.transitions || []).map((tr) => `${tr.down ? 'down' : 'up'}@${tr.t - commandAt}`),
    },
    delayMs: settings.showDelayMs,
    reverse,
  });

  if (decision === 'quickSwitch') {
    // もう離されている → 一覧を出さずに直前のタブへ。後から届く「離した」は ended なので無視される
    await dispatch(launch, { type: 'release' });
    return;
  }

  // 離れる直前の画面を撮る（切り替え後はもう撮れない）。UI を出す前に済ませ、
  // 間に合わなかった撮影結果は写り込みを避けるため捨てる
  const job = { cancelled: false };
  await Promise.race([
    enqueueCapture(tab.windowId, tab.id, { reason: 'command', noWait: true, job }),
    sleep(PRE_OPEN_CAPTURE_TIMEOUT_MS),
  ]);
  job.cancelled = true;

  if (decision === 'delay') {
    // 撮影を待った分も遅延に含める（ショートカットからの経過で数える）
    const remaining = Math.max(0, settings.showDelayMs - (Date.now() - commandAt));
    launch = { ...launch, delayMs: settings.showDelayMs };
    await setLaunch(launch);
    const nonce = launch.nonce;
    delayTimer = setTimeout(() => enqueueSession('timer', () => onDelayTimer(nonce)), remaining);
    return;
  }
  // 遅延なし（設定で 0・離して確定がオフ・内部ページ・見張りを差し込めない）→ すぐ出す
  await dispatch(launch, { type: 'timer' });
}

async function onDelayTimer(nonce) {
  const launch = await getLaunch();
  if (!launch || launch.nonce !== nonce || launch.phase !== 'pending') return;
  blog('timer: 遅延が過ぎても押されたまま → UI を出す', { delayMs: launch.delayMs });
  await dispatch(launch, { type: 'timer' });
}

async function runEffects(launch, effects) {
  for (const effect of effects) {
    if (effect === 'show') await showUi(launch);
    else if (effect === 'quickSwitch') await quickSwitch(launch);
    else if (effect === 'disarm') disarm(launch);
  }
}

function disarm(launch) {
  clearTimeout(delayTimer);
  chrome.tabs.sendMessage(launch.tabId, { type: 'kw:disarm', nonce: launch.nonce }).catch(() => {});
}

/** ページの全フレームの keywatch に「見張り開始」を伝える。常駐していなければ差し込む */
async function armKeywatch(tabId, nonce, commandAt) {
  const arm = () =>
    Promise.race([chrome.tabs.sendMessage(tabId, { type: 'kw:arm', nonce, commandAt }), sleep(300).then(() => null)]);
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
  const ordered = await orderedTabsFor(launch);
  const index = quickSwitchIndex(ordered.length, launch.reverse, launch.extra);
  const target = ordered[index];
  blog('quickSwitch: UI を出さずに切り替え', { index, title: target?.title, sameTab: target?.id === launch.tabId });
  if (target && target.id !== launch.tabId) await switchTo(target.id, target.windowId);
}

async function switchTo(tabId, windowId) {
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(windowId, { focused: true });
}

/** UI を中央に出す。通常ページはオーバーレイ、だめなら元ウィンドウの中央に別ウィンドウ */
async function showUi(launch) {
  clearTimeout(delayTimer);
  const tab = await chrome.tabs.get(launch.tabId).catch(() => null);
  if (!tab || !tab.active) {
    blog('show: 元のタブがもう表示されていないので出さない');
    await setLaunch({ ...launch, phase: 'ended' });
    disarm(launch);
    return;
  }
  await setLaunch({ ...launch, shownAt: Date.now() });
  if (launch.mode === 'overlay') {
    // 表示より先に「このタブは撮らない」印を付ける（自動撮影にオーバーレイが写り込まないように）
    await chrome.storage.session.set({ overlay: { tabId: tab.id, at: Date.now(), nonce: launch.nonce } });
    const ok = await openOverlay(tab, launch.nonce);
    blog('show: overlay の結果', { ok, tabId: tab.id });
    if (ok) return;
    await chrome.storage.session.remove('overlay');
    await setLaunch({ ...(await getLaunch()), mode: 'window' });
  }
  blog('show: 中央の別ウィンドウで開く', { url: tab.url });
  await openCenteredWindow(tab.windowId, launch.nonce);
}

/** 通常ページ: content script でページ中央に iframe を重ねる */
async function openOverlay(tab, nonce) {
  const url = `${SWITCHER_PAGE}?mode=overlay#${nonce}`;
  const run = (async () => {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/overlay.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (u, n) => globalThis.__tabSwitcherOverlay?.open(u, n) ?? false,
      args: [url, nonce],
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
  const settings = await loadSettings();
  await withState((l) => l); // 読み込みと突き合わせを済ませる
  const query = settings.scope === 'currentWindow' ? { windowId: launch.windowId } : { windowType: 'normal' };
  const tabs = (await chrome.tabs.query(query)).filter((t) => !isSwitcherUrl(t.url));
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
  const ev = { type: KEYWATCH_EVENTS[msg.type], delta: msg.delta, repeat: msg.repeat };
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
    const launch = await getLaunch();
    if (launch && launch.nonce === msg.nonce && launch.phase !== 'ended') {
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
    const launch = await getLaunch();
    // 合言葉が一致しない = この拡張が開いた UI ではない（ページが iframe を勝手に埋め込んだ等）
    if (!launch || !msg.nonce || msg.nonce !== launch.nonce) return { error: '無効な呼び出しです' };
    if (launch.mode === 'overlay' && sender.tab?.id !== launch.tabId) return { error: '無効な呼び出しです' };
    await setLaunch({ ...launch, consumed: true });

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
      hostTabId: launch.mode === 'overlay' ? launch.tabId : null,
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
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const tab = await activeTabOfWindow(windowId).catch(() => null);
  if (!tab || isSwitcherUrl(tab.url)) return;
  withState((l) => (l[0]?.tabId === tab.id ? l : mru.touch(l, tab, Date.now())));
  scheduleCapture(windowId, tab.id, CAPTURE_DELAY_ON_ACTIVATE_MS, 'activated');
});

chrome.commands.onCommand.addListener((command, tab) => {
  const commandAt = Date.now();
  blog('command', { command, tabId: tab?.id, url: tab?.url, at: commandAt });
  // -ctrl は Karabiner で Ctrl+Tab → ⌃Q に付け替えたとき用（修飾キーが Ctrl のまま変わらない）
  if (command === 'open-switcher' || command === 'open-switcher-ctrl') requestOpen(false, tab, commandAt);
  else if (command === 'open-switcher-reverse' || command === 'open-switcher-ctrl-reverse') requestOpen(true, tab, commandAt);
});

// ツールバーのボタンを押したときも同じく中央に開く
chrome.action.onClicked.addListener((tab) => requestOpen(false, tab, Date.now(), { fromButton: true }));

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) refreshVisibleTabs().catch((e) => console.debug('[tab-switcher] refresh failed', e));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) ensureAlarm();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
});
chrome.runtime.onInstalled.addListener(() => {
  withState((l) => l);
  injectKeywatchIntoOpenTabs();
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
