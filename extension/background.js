// service worker（MV3）。
// MV3 の SW は 30 秒ほど何もしないと止まるので、MRU は毎回 chrome.storage.local に書き、
// 起き直すたびに保存値と実在タブを突き合わせて（reconcile）から使う。
// メモリ上の list はそのキャッシュに過ぎない。

import * as mru from './lib/mru.js';
import { isCapturableUrl, stripHash } from './lib/url.js';
import { fitSize, planEviction } from './lib/thumbs.js';
import { loadSettings } from './lib/settings.js';
import { putThumb, listMeta, deleteKeys } from './lib/thumb-store.js';

const MRU_KEY = 'mru';
const SWITCHER_PAGE = chrome.runtime.getURL('popup/popup.html');
/** captureVisibleTab は 1 秒あたり 2 回までに制限されているので間隔を空ける */
const MIN_CAPTURE_INTERVAL_MS = 600;
/** タブが表示されてから描画が落ち着くまで待つ時間 */
const CAPTURE_DELAY_ON_ACTIVATE_MS = 350;
const CAPTURE_DELAY_ON_COMPLETE_MS = 500;
/** ショートカットの向き（逆送りか）をポップアップに渡す有効期限 */
const LAUNCH_TTL_MS = 3000;

const isSwitcherUrl = (url) => Boolean(url && url.startsWith(SWITCHER_PAGE));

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

function scheduleCapture(windowId, tabId, delayMs) {
  clearTimeout(captureTimers.get(windowId));
  captureTimers.set(
    windowId,
    setTimeout(() => {
      captureTimers.delete(windowId);
      captureChain = captureChain
        .then(() => captureNow(windowId, tabId))
        .catch((e) => console.debug('[tab-switcher] capture skipped:', e?.message || e));
    }, delayMs),
  );
}

async function isStillVisible(windowId, tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.active || tab.windowId !== windowId) return null;
  return tab;
}

async function captureNow(windowId, tabId) {
  const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));

  const tab = await isStillVisible(windowId, tabId);
  if (!tab || tab.status !== 'complete' || !isCapturableUrl(tab.url)) return;
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (!win || win.state === 'minimized' || win.type !== 'normal') return;

  lastCaptureAt = Date.now();
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 85 });

  // 撮っている間に別のタブへ切り替わっていたら捨てる（別タブの画像を保存しないため）
  const after = await isStillVisible(windowId, tabId);
  if (!after || stripHash(after.url) !== stripHash(tab.url)) return;

  const settings = await loadSettings();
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
    key: stripHash(tab.url),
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

// ---------------------------------------------------------------------------
// 切り替え UI を開く
// ---------------------------------------------------------------------------

async function isSwitcherOpen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB'] });
  return contexts.some((c) => c.contextType === 'POPUP' || isSwitcherUrl(c.documentUrl));
}

async function openSwitcher(reverse) {
  // 既に開いていれば「次へ / 前へ」の合図だけ送る
  if (await isSwitcherOpen()) {
    chrome.runtime.sendMessage({ type: 'cycle', delta: reverse ? -1 : 1 }).catch(() => {});
    return;
  }
  await chrome.storage.session.set({ launch: { reverse, at: Date.now() } });
  try {
    // ツールバーのポップアップとして開く（Chromium 127 以降はユーザー操作なしでも呼べる）
    await chrome.action.openPopup();
  } catch (e) {
    console.warn('[tab-switcher] openPopup failed, falling back to a window:', e?.message || e);
    await openFallbackWindow();
  }
}

/** openPopup が使えないとき（フォーカス中のウィンドウが無い等）は小さな別ウィンドウで開く */
async function openFallbackWindow() {
  const width = 820;
  const height = 640;
  const base = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const opts = { url: `${SWITCHER_PAGE}?mode=window`, type: 'popup', width, height, focused: true };
  if (base && base.left != null && base.width) {
    opts.left = Math.round(base.left + (base.width - width) / 2);
    opts.top = Math.round(base.top + (base.height - height) / 3);
  }
  await chrome.windows.create(opts);
}

async function activeTabOfWindow(windowId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  return tab ?? null;
}

// ---------------------------------------------------------------------------
// ポップアップへのデータ提供
// ---------------------------------------------------------------------------

async function getSwitcherData() {
  const settings = await loadSettings();
  await withState((l) => l); // 読み込みと突き合わせを済ませる
  const sessionId = await getSessionId();

  const lastWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const currentTab = lastWin ? await activeTabOfWindow(lastWin.id) : null;

  const query = settings.scope === 'currentWindow' && lastWin ? { windowId: lastWin.id } : { windowType: 'normal' };
  const tabs = (await chrome.tabs.query(query)).filter((t) => !isSwitcherUrl(t.url));
  const ordered = mru.orderTabs(list, tabs, currentTab?.id);

  const { launch } = await chrome.storage.session.get('launch');
  await chrome.storage.session.remove('launch');
  const reverse = Boolean(launch && Date.now() - launch.at < LAUNCH_TTL_MS && launch.reverse);

  return {
    sessionId,
    settings,
    reverse,
    currentTabId: currentTab?.id ?? null,
    tabs: ordered.map((t) => ({
      id: t.id,
      windowId: t.windowId,
      title: t.title || '',
      url: mru.tabUrl(t),
      discarded: Boolean(t.discarded),
      audible: Boolean(t.audible),
      pinned: Boolean(t.pinned),
    })),
  };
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
  scheduleCapture(windowId, tabId, CAPTURE_DELAY_ON_ACTIVATE_MS);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url != null || changeInfo.title != null) {
    withState((l) => {
      if (isSwitcherUrl(tab.url)) return l;
      const updated = mru.update(l, tabId, { url: mru.tabUrl(tab), title: tab.title, windowId: tab.windowId });
      return updated === l ? mru.adopt(l, tab) : updated;
    });
  }
  if (changeInfo.status === 'complete' && tab.active) {
    scheduleCapture(tab.windowId, tabId, CAPTURE_DELAY_ON_COMPLETE_MS);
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
  scheduleCapture(windowId, tab.id, CAPTURE_DELAY_ON_ACTIVATE_MS);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'open-switcher' && command !== 'open-switcher-reverse') return;
  openSwitcher(command === 'open-switcher-reverse').catch((e) => console.error('[tab-switcher]', e));
  // 離れる直前のいまの画面を撮っておく（切り替え後はもう撮れないため）。ポップアップは写らない
  if (tab?.id != null && tab.windowId != null) scheduleCapture(tab.windowId, tab.id, 0);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'getSwitcherData') {
    getSwitcherData().then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true; // 非同期で応答する
  }
  return false;
});

chrome.runtime.onStartup.addListener(() => {
  withState((l) => l);
});
chrome.runtime.onInstalled.addListener(() => {
  withState((l) => l);
});
