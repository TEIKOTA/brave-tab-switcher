// 切り替え UI（ツールバーのポップアップ。開けないときは ?mode=window で小さな別ウィンドウ）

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

/** 修飾キーを離してから確定するまでの猶予。Karabiner の付け替えで一瞬だけ修飾キーが
 *  離れたように見える場合に、すぐ次の keydown が来たら確定を取り消すため */
const RELEASE_GRACE_MS = 120;

const isWindowMode = new URLSearchParams(location.search).get('mode') === 'window';
const grid = document.getElementById('grid');
const template = document.getElementById('card-template');

let items = [];
let cards = [];
let selected = 0;
let settings = { confirmOnRelease: true };
let lastCycle = null;
let confirmTimer = null;
let confirming = false;
const objectUrls = [];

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
  if (isDuplicateCycle(lastCycle, source, now)) return;
  lastCycle = { source, at: now };
  cancelPendingConfirm();
  select(cycle(selected, items.length, delta));
}

function cancelPendingConfirm() {
  clearTimeout(confirmTimer);
  confirmTimer = null;
}

async function confirm() {
  cancelPendingConfirm();
  if (confirming) return;
  const item = items[selected];
  if (!item) return window.close();
  confirming = true;
  try {
    await chrome.tabs.update(item.id, { active: true });
    await chrome.windows.update(item.windowId, { focused: true });
  } catch (e) {
    // 開いている間にタブが閉じられた等。一覧を取り直す
    console.warn('[tab-switcher] switch failed', e);
    confirming = false;
    await load();
    return;
  }
  window.close();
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
  const data = await chrome.runtime.sendMessage({ type: 'getSwitcherData' });
  if (!data || data.error) {
    grid.textContent = `読み込みに失敗しました: ${data?.error ?? '応答なし'}`;
    return;
  }
  settings = data.settings;
  items = data.tabs;
  render();
  select(initialIndex(items.length, data.reverse));
  grid.focus();
  loadThumbnails(data.sessionId);
}

// --- キー操作 -------------------------------------------------------------

document.addEventListener(
  'keydown',
  (e) => {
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
        window.close();
        break;
    }
  },
  true,
);

document.addEventListener(
  'keyup',
  (e) => {
    if (!settings.confirmOnRelease || items.length === 0) return;
    if (isReleaseToConfirm(e)) {
      cancelPendingConfirm();
      confirmTimer = setTimeout(confirm, RELEASE_GRACE_MS);
    }
  },
  true,
);

// ポップアップが開いている間にショートカットが chrome.commands 側で処理された場合の合図
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'cycle') doCycle(msg.delta, 'command');
});

if (isWindowMode) {
  document.body.classList.add('window-mode');
  // 別ウィンドウ方式ではフォーカスが外れたら閉じる（ポップアップと同じ振る舞いにする）
  window.addEventListener('blur', () => {
    if (!confirming) window.close();
  });
}

window.addEventListener('pagehide', () => objectUrls.forEach((u) => URL.revokeObjectURL(u)));

load();
