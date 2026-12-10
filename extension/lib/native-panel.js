import { foldIntoLaunch, quickSwitchIndex } from './session.js';
import { stripHash } from './url.js';
import { pickThumbnail } from './thumbs.js';
import { getThumb, getThumbsByTabKey } from './thumb-store.js';
import { isDuplicateCycle } from './selection.js';

const HOST = 'org.teikota.brave_tab_switcher_panel';
const CONNECT_TIMEOUT_MS = 750;
const RELEASE_GRACE_MS = 120;
const SHIFT_REPEAT_DELAY_MS = 500;
const SHIFT_REPEAT_INTERVAL_MS = 50;
const SHIFT_COMMAND_OVERLAP_MS = 40;
const PREVIEW_CACHE_LIMIT = 32;
const WARM_PREVIEW_COUNT = 10;

async function encodeImage(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

async function thumbnail(tab, sessionId) {
  const urlKey = stripHash(tab.url);
  const tabKey = `${sessionId}:${tab.id}`;
  const exact = await getThumb(urlKey);
  const history = exact ? [] : await getThumbsByTabKey(tabKey);
  const picked = pickThumbnail(tab.url, exact, history);
  const blob = picked?.record.blob;
  if (!blob || blob.size > 2_000_000) return { urlKey, tabKey };
  return { urlKey, tabKey, recordKey: picked.record.key, image: await encodeImage(blob), stale: picked.stale };
}

const previewIdentity = (tab) => `${tab.id}:${stripHash(tab.url)}`;
const iconIdentity = (tab) => tab.favIconUrl || stripHash(tab.url);

export function createNativePanel({ finish, log }) {
  let connection = null;
  let current = null;
  const icons = new Map();

  function loadIcon(tab) {
    const key = iconIdentity(tab);
    const cached = icons.get(key);
    if (cached) return cached.ready;
    const entry = {};
    entry.ready = (async () => {
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', tab.url);
      url.searchParams.set('size', '32');
      const response = await fetch(url);
      if (!response.ok) return null;
      const blob = await response.blob();
      if (!(blob.size > 0 && blob.size < 32_768)) return null;
      entry.image = await encodeImage(blob);
      return entry.image;
    })().catch(() => null);
    icons.set(key, entry);
    if (icons.size > PREVIEW_CACHE_LIMIT) icons.delete(icons.keys().next().value);
    return entry.ready;
  }

  async function sendIcons(state, host, initialIcons) {
    for (const [index, tab] of state.tabs.entries()) {
      if (current !== state || connection !== host) break;
      if (initialIcons[index]) continue;
      const image = await loadIcon(tab);
      if (image && current === state && connection === host) {
        host.port.postMessage({ type: 'icon', nonce: state.launch.nonce, index, image });
      }
    }
  }

  function connect() {
    if (connection) return connection.ready;
    let port;
    try {
      port = chrome.runtime.connectNative(HOST);
    } catch (error) {
      log('native: 接続できない', { error: String(error) });
      return Promise.resolve(false);
    }
    let settle;
    const ready = new Promise((resolve) => { settle = resolve; });
    const host = { port, ready, previews: new Map(), pending: new Map(), revision: 0, nextKey: 0 };
    connection = host;
    const timer = setTimeout(() => {
      settle(false);
      port.disconnect();
      if (connection?.port === port) connection = null;
    }, CONNECT_TIMEOUT_MS);
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      log('native: 切断', { error });
      clearTimeout(timer);
      settle(false);
      if (connection?.port !== port) return;
      connection = null;
      if (current) complete(null);
    });
    port.onMessage.addListener((message) => {
      if (connection?.port !== port) return;
      if (message.type === 'ready') {
        clearTimeout(timer);
        host.thumbnailCache = message.thumbnailCache === true;
        settle(message.version === 1);
        return;
      }
      if (message.nonce !== current?.launch.nonce) return;
      if (message.type === 'shown') {
        log('native: パネル表示', message);
        if (host.thumbnailCache) {
          const state = current;
          const cached = new Set(message.cachedIndexes ?? []);
          for (const [index, key] of state.previewKeys.entries()) {
            const id = previewIdentity(state.tabs[index]);
            if (key && !cached.has(index) && host.previews.get(id)?.key === key) host.previews.delete(id);
          }
          loadThumbnails(state, host, cached);
        }
      }
      if (message.type === 'previewReady') log('native: プレビュー表示', message);
      if (current.nativeShift && (message.type === 'shiftDown' || message.type === 'shiftUp')) {
        const state = current;
        if (message.type === 'shiftDown' && state.confirmTimer != null) return;
        handle(message.nonce, { type: message.type, native: true });
      }
      if (message.type === 'dismissed') complete(null);
      if (message.type === 'picked' && Number.isInteger(message.index)) complete(current.tabs[message.index]);
    });
    port.postMessage({ type: 'hello' });
    return ready;
  }

  function selected(s) {
    return quickSwitchIndex(s.tabs.length, s.launch.reverse, s.launch.extra);
  }

  async function complete(tab) {
    const closing = current;
    if (!closing || closing.finishing) return;
    closing.finishing = true;
    clearTimeout(closing.confirmTimer);
    clearTimeout(closing.shiftTimer);
    if (!tab) hide(closing.launch.nonce);
    try {
      await finish(closing.launch, tab);
    } catch (error) {
      log('native: 一覧の確定に失敗', { error: String(error) });
    } finally {
      hide(closing.launch.nonce);
    }
  }

  function hide(nonce) {
    if (current?.launch.nonce !== nonce) return;
    clearTimeout(current.confirmTimer);
    clearTimeout(current.shiftTimer);
    current = null;
    connection?.port.postMessage({ type: 'hide', nonce });
  }

  function discardPreview(host, id) {
    const entry = host.previews.get(id);
    host.previews.delete(id);
    if (entry?.key) host.port.postMessage({ type: 'previewDrop', key: entry.key });
  }

  function preparePreview(host, tab, sessionId) {
    const id = previewIdentity(tab);
    const cached = host.previews.get(id);
    if (cached) {
      host.previews.delete(id);
      host.previews.set(id, cached);
      return Promise.resolve(cached);
    }
    if (host.pending.has(id)) return host.pending.get(id);
    const revision = host.revision;
    const pending = thumbnail(tab, sessionId).then(({ image, ...entry }) => {
      if (connection !== host || revision !== host.revision) return null;
      if (image) {
        entry.key = String(++host.nextKey);
        host.port.postMessage({ type: 'previewStore', key: entry.key, image });
      }
      host.previews.set(id, entry);
      if (host.previews.size > PREVIEW_CACHE_LIMIT) discardPreview(host, host.previews.keys().next().value);
      return entry;
    }).finally(() => {
      if (host.pending.get(id) === pending) host.pending.delete(id);
    });
    host.pending.set(id, pending);
    return pending;
  }

  function invalidatePreviews(predicate = () => true) {
    const host = connection;
    if (!host?.thumbnailCache) return;
    host.revision++;
    host.pending.clear();
    for (const [id, entry] of host.previews) {
      if (predicate(entry)) discardPreview(host, id);
    }
  }

  async function sendThumbnails(state, host, sessionId, cached) {
    const nonce = state.launch.nonce;
    const preferred = new Set([selected(state), ...state.tabs.keys()]);
    for (const index of preferred) {
      if (current !== state || connection !== host) break;
      if (cached.has(index)) continue;
      const tab = state.tabs[index];
      const preview = await (host.thumbnailCache ? preparePreview(host, tab, sessionId) : thumbnail(tab, sessionId))
        .catch(() => null);
      if (preview && (preview.key || preview.image) && current === state && connection === host) {
        host.port.postMessage({
          type: 'thumbnail', nonce, index, cacheKey: preview.key, image: preview.image, stale: preview.stale,
        });
      }
    }
  }

  function loadThumbnails(state, host, cached = new Set()) {
    state.loadSessionId()
      .then((sessionId) => sendThumbnails(state, host, sessionId, cached))
      .catch((error) => log('native: サムネイルの送信に失敗', { error: String(error) }));
  }

  function repeatShift(state) {
    if (current !== state) return;
    state.launch = { ...state.launch, extra: state.launch.extra - 1 };
    connection?.port.postMessage({ type: 'select', nonce: state.launch.nonce, selected: selected(state) });
    state.shiftTimer = setTimeout(() => repeatShift(state), SHIFT_REPEAT_INTERVAL_MS);
  }

  function handle(nonce, ev) {
    if (current?.launch.nonce !== nonce) return false;
    if (current.finishing) return true;
    if (ev.type === 'escape') {
      complete(null);
      return true;
    }
    if (ev.type === 'enter') {
      complete(current.tabs[selected(current)]);
      return true;
    }
    if (ev.type === 'release') {
      clearTimeout(current.shiftTimer);
      current.shiftTimer = null;
      if (!current.confirmOnRelease) return true;
      if (ev.confirmedRelease) {
        complete(current.tabs[selected(current)]);
      } else if (current.confirmTimer == null) {
        const state = current;
        state.confirmTimer = setTimeout(() => {
          if (current === state) complete(state.tabs[selected(state)]);
        }, RELEASE_GRACE_MS);
      }
      return true;
    }
    if (ev.type === 'command' || ev.type === 'tab') {
      const at = Date.now();
      if (isDuplicateCycle(current.lastCycle, ev.type, at)) return true;
      current.lastCycle = { source: ev.type, at, delta: ev.delta };
    }
    const previous = selected(current);
    const shiftAfterReverse = ev.type === 'shiftDown' && ev.native && current.lastCycle?.delta < 0
      && Date.now() - current.lastCycle.at <= SHIFT_COMMAND_OVERLAP_MS;
    // macOS の Shift 状態が逆方向ショートカットより後から届いても 1 回だけ戻る。
    if (!shiftAfterReverse) current.launch = foldIntoLaunch(current.launch, ev);
    if ((ev.type === 'shiftDown' && !ev.repeat) || ev.type === 'shiftUp' || ev.type === 'command' || ev.type === 'tab') {
      clearTimeout(current.shiftTimer);
      current.shiftTimer = null;
    }
    if (ev.type === 'shiftDown' && !ev.repeat) {
      const state = current;
      state.shiftTimer = setTimeout(() => repeatShift(state), SHIFT_REPEAT_DELAY_MS);
    }
    if (['command', 'tab', 'shiftDown', 'modDown'].includes(ev.type)) {
      clearTimeout(current.confirmTimer);
      current.confirmTimer = null;
    }
    const index = selected(current);
    if (index !== previous) connection?.port.postMessage({ type: 'select', nonce, selected: index });
    return true;
  }

  return {
    prepare: connect,
    async warm(tabs, loadSessionId) {
      if (!tabs.length || !(await connect()) || !connection?.thumbnailCache) return;
      const host = connection;
      const sessionId = await loadSessionId();
      for (const tab of tabs.slice(0, WARM_PREVIEW_COUNT)) {
        if (connection !== host || current) break;
        loadIcon(tab);
        await preparePreview(host, tab, sessionId);
      }
    },
    invalidatePreviews,
    async show(launch, tabs, bounds, confirmOnRelease, loadSessionId) {
      if (!tabs.length || !bounds || !(await connect()) || !connection) return false;
      if (current) hide(current.launch.nonce);
      const host = connection;
      const previews = tabs.map((tab) => host.previews.get(previewIdentity(tab)));
      const initialIcons = tabs.map((tab) => icons.get(iconIdentity(tab))?.image);
      const nativeShift = launch.fromCtrl && launch.signalledAt != null;
      current = {
        launch, tabs, confirmOnRelease, nativeShift, loadSessionId, previewKeys: previews.map((p) => p?.key),
        confirmTimer: null, shiftTimer: null, lastCycle: null,
      };
      host.port.postMessage({
        type: 'show', nonce: launch.nonce, selected: selected(current), nativeShift,
        tabs: tabs.map((tab, index) => ({
          title: tab.title, icon: initialIcons[index], cacheKey: previews[index]?.key, stale: previews[index]?.stale,
        })),
        bounds: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
      });
      if (launch.gesture.shiftAbsorb) {
        const state = current;
        state.shiftTimer = setTimeout(() => repeatShift(state), SHIFT_REPEAT_DELAY_MS);
      }
      if (!host.thumbnailCache) loadThumbnails(current, host);
      sendIcons(current, host, initialIcons).catch((error) => log('native: アイコンの送信に失敗', { error: String(error) }));
      return true;
    },
    handle,
    hide,
  };
}
