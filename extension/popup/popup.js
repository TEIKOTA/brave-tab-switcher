// 切り替え UI。どちらの表示方法でも画面（ウィンドウ）の中央に出る。
//   ?mode=overlay … 通常ページ: content script が中央に重ねた iframe の中
//   ?mode=window  … 内部ページなど: ウィンドウ中央に置いた type=popup の別ウィンドウ
// URL の #以降は background.js が開くたびに発行する使い捨ての合言葉（nonce）。
// ページ側が勝手にこの UI を埋め込んでもタブ一覧を受け取れないようにするため。

import {
  cycle,
  initialIndex,
  gridMove,
  isModifierKey,
  isReleaseToConfirm,
  isDuplicateCycle,
} from '../lib/selection.js';
import { stripHash, displayHost } from '../lib/url.js';
import { pickThumbnail } from '../lib/thumbs.js';
import { getThumb, getThumbsByTabKey } from '../lib/thumb-store.js';
import { dlog as debugLog } from '../lib/debug.js';

/** 修飾キーを離してから確定するまでの猶予。Karabiner の付け替えで一瞬だけ修飾キーが
 *  離れたように見える場合に、すぐ次の keydown が来たら確定を取り消すため */
const RELEASE_GRACE_MS = 120;
/** フォーカスが外れてから「本当に外れた」と判断するまでの待ち時間。
 *  overlay では親ページが iframe.focus() を呼んだ瞬間などに一瞬だけ blur → focus が起きるため、
 *  blur だけで閉じると開いた直後に消えてしまう（2026-12-05 のログで確認） */
const BLUR_GRACE_MS = 150;

const mode = new URLSearchParams(location.search).get('mode') === 'overlay' ? 'overlay' : 'window';
const nonce = location.hash.slice(1);
const grid = document.getElementById('grid');
const template = document.getElementById('card-template');

let items = [];
let cards = [];
let selected = 0;
let loaded = false;
let pendingDelta = 0; // 一覧の読み込み前に届いた「次へ / 前へ」
let hostTabId = null; // overlay のとき、この iframe を載せているタブ
let settings = { confirmOnRelease: true };
let lastCycle = null;
let confirmTimer = null;
let closing = false;
const objectUrls = [];
const dlog = (event, data) => debugLog(mode === 'overlay' ? 'ui-ov' : 'ui-win', event, data);
const keyInfo = (e) => ({ key: e.key, code: e.code, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });

document.body.classList.add(`${mode}-mode`);

function faviconUrl(pageUrl) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl || 'about:blank');
  u.searchParams.set('size', '32');
  return u.toString();
}

function render() {
  grid.textContent = '';
  cards = items.map((item, i) => {
    const el = template.content.firstElementChild.cloneNode(true);
    el.dataset.index = String(i);
    el.title = `${item.title}\n${item.url}`;
    el.querySelector('.title').textContent = item.title || item.url || '(無題)';
    el.querySelector('.host').textContent = displayHost(item.url);
    const fav = faviconUrl(item.url);
    el.querySelector('.fav').src = fav;
    el.querySelector('.fav-large').src = fav;
    if (item.discarded) el.classList.add('discarded');
    el.addEventListener('click', () => {
      select(i);
      confirm();
    });
    // マウスを動かしたときだけ選択を追従させる（開いた瞬間にカーソル下のカードが選ばれないように）
    el.addEventListener('mousemove', () => {
      if (selected !== i) select(i);
    });
    grid.appendChild(el);
    return el;
  });
  if (items.length === 0) {
    const p = document.createElement('div');
    p.className = 'empty';
    p.textContent = '切り替えられるタブがありません';
    grid.appendChild(p);
  }
}

function select(i) {
  if (i < 0 || i >= cards.length) return;
  cards[selected]?.classList.remove('selected');
  cards[selected]?.setAttribute('aria-selected', 'false');
  selected = i;
  cards[i].classList.add('selected');
  cards[i].setAttribute('aria-selected', 'true');
  cards[i].scrollIntoView({ block: 'nearest' });
}

function columns() {
  if (cards.length === 0) return 1;
  const top = cards[0].offsetTop;
  const n = cards.findIndex((c) => c.offsetTop !== top);
  return n < 0 ? cards.length : n;
}

function doCycle(delta, source) {
  const now = performance.now();
  if (isDuplicateCycle(lastCycle, source, now)) {
    dlog('cycle: 重複として無視', { delta, source });
    return;
  }
  dlog('cycle', { delta, source, loaded, selected });
  lastCycle = { source, at: now };
  cancelPendingConfirm();
  if (!loaded) {
    pendingDelta += delta;
    return;
  }
  select(cycle(selected, items.length, delta));
}

function cancelPendingConfirm() {
  clearTimeout(confirmTimer);
  confirmTimer = null;
}

function scheduleReleaseConfirm() {
  dlog('release: 確定を予約', { confirmOnRelease: settings.confirmOnRelease, items: items.length, loaded });
  if (!settings.confirmOnRelease || items.length === 0) return;
  cancelPendingConfirm();
  confirmTimer = setTimeout(confirm, RELEASE_GRACE_MS);
}

/** UI を閉じる。overlay なら載せているページの content script に外してもらう */
function closeUi(reason = 'unknown') {
  if (closing) return;
  dlog('closeUi', { reason });
  closing = true;
  if (mode === 'overlay') {
    if (hostTabId != null) {
      chrome.tabs.sendMessage(hostTabId, { type: 'overlay:close', nonce }, { frameId: 0 }).catch(() => {});
    }
  } else {
    window.close();
  }
}

async function confirm() {
  cancelPendingConfirm();
  if (closing || !loaded) return;
  const item = items[selected];
  dlog('confirm', { selected, title: item?.title });
  if (!item) return closeUi('confirm-no-item');
  // 切り替え自体は service worker に頼む。overlay の iframe は閉じると同時に消えるので、
  // ここで tabs.update → windows.update を順に await すると後半が実行されないことがあるため
  const switching = chrome.runtime
    .sendMessage({ type: 'switchTo', tabId: item.id, windowId: item.windowId })
    .catch((e) => console.warn('[tab-switcher] switch failed', e));
  // overlay は元のタブに残るので先に閉じる（後に回すと、次にそのタブへ戻ったとき一瞬見える）
  if (mode === 'overlay') closeUi('confirm');
  await switching;
  closeUi('confirm');
}

async function loadThumbnails(sessionId) {
  await Promise.all(
    items.map(async (item, i) => {
      try {
        const exact = await getThumb(stripHash(item.url));
        const sameTab = exact ? [] : await getThumbsByTabKey(`${sessionId}:${item.id}`);
        const picked = pickThumbnail(item.url, exact, sameTab);
        if (!picked || !cards[i]) return;
        const url = URL.createObjectURL(picked.record.blob);
        objectUrls.push(url);
        const img = cards[i].querySelector('.shot');
        img.src = url;
        img.hidden = false;
        if (picked.stale) cards[i].classList.add('stale');
      } catch (e) {
        console.debug('[tab-switcher] thumbnail load failed', e);
      }
    }),
  );
}

async function load() {
  dlog('load 開始', { hasFocus: document.hasFocus() });
  const data = await chrome.runtime.sendMessage({ type: 'getSwitcherData', nonce });
  if (!data || data.error) {
    grid.textContent = `読み込みに失敗しました: ${data?.error ?? '応答なし'}`;
    return;
  }
  settings = data.settings;
  items = data.tabs;
  hostTabId = data.hostTabId;
  render();
  loaded = true;
  const start = initialIndex(items.length, data.reverse);
  dlog('load 完了', { items: items.length, start, extra: data.extra, pendingDelta, confirmOnRelease: settings.confirmOnRelease, hasFocus: document.hasFocus() });
  select(cycle(start, items.length, (data.extra || 0) + pendingDelta));
  pendingDelta = 0;
  grid.focus();
  if (mode === 'overlay' && hostTabId != null) {
    // ページ側に「準備できた」と伝える → iframe にフォーカスが移り、溜まっていたキー操作が届く
    chrome.tabs.sendMessage(hostTabId, { type: 'overlay:ready', nonce }, { frameId: 0 }).catch(() => {});
  }
  loadThumbnails(data.sessionId);
}

// --- キー操作 -------------------------------------------------------------

document.addEventListener(
  'keydown',
  (e) => {
    dlog('keydown', keyInfo(e));
    if (e.isComposing) return;
    if (isModifierKey(e.key)) {
      // 修飾キーが押し直された → 直前の「離した」は Karabiner 由来の一瞬の離しとみなす
      cancelPendingConfirm();
      return;
    }
    // ショートカット（既定 ⌥Q / ⌥⇧Q）。e.key は「œ」になるので物理キーの code で見る
    if (e.code === 'KeyQ' && (e.altKey || e.ctrlKey)) {
      e.preventDefault();
      doCycle(e.shiftKey ? -1 : 1, 'key');
      return;
    }
    const dirs = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    if (dirs[e.key]) {
      e.preventDefault();
      cancelPendingConfirm();
      select(gridMove(selected, items.length, columns(), dirs[e.key]));
      return;
    }
    switch (e.key) {
      case 'Tab':
        e.preventDefault();
        doCycle(e.shiftKey ? -1 : 1, 'key');
        break;
      case 'Enter':
        e.preventDefault();
        confirm();
        break;
      case 'Escape':
        e.preventDefault();
        closeUi('escape');
        break;
    }
  },
  true,
);

document.addEventListener(
  'keyup',
  (e) => {
    dlog('keyup', keyInfo(e));
    if (isReleaseToConfirm(e)) scheduleReleaseConfirm();
  },
  true,
);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ショートカットが chrome.commands 側で処理された場合の「次へ / 前へ」
  if (msg?.type === 'cycle') {
    if (closing) return false;
    doCycle(msg.delta, 'command');
    sendResponse({ ok: true });
    return false;
  }
  // overlay の読み込み前にページ側で拾ったキー操作
  if (msg?.type === 'overlay:key' && msg.nonce === nonce && mode === 'overlay' && sender.tab?.id === hostTabId) {
    dlog('ページから受信', { action: msg.action });
    if (msg.action === 'cycle') doCycle(msg.delta, 'page');
    else if (msg.action === 'release') scheduleReleaseConfirm();
    else if (msg.action === 'confirm') confirm();
  }
  return false;
});

// フォーカスが外れたら閉じる（背景のクリック、別アプリへの切り替え、別タブへの移動など）。
// overlay は iframe にフォーカスが移ってから blur が起きるので、開いた直後に閉じることはない
window.addEventListener('focus', () => dlog('window focus'));
window.addEventListener('blur', () => {
  dlog('window blur');
  setTimeout(() => {
    if (document.hasFocus()) dlog('blur は一時的だったので閉じない');
    else closeUi('blur');
  }, BLUR_GRACE_MS);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') closeUi('visibility-hidden');
});

window.addEventListener('pagehide', () => objectUrls.forEach((u) => URL.revokeObjectURL(u)));

load();
