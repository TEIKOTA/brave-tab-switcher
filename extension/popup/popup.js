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
import { initialGesture, applyCycle, applyShiftDown, applyShiftUp } from '../lib/gesture.js';

/** 修飾キーを離してから確定するまでの猶予。Karabiner の付け替えで一瞬だけ修飾キーが
 *  離れたように見える場合に、すぐ次の keydown が来たら確定を取り消すため */
const RELEASE_GRACE_MS = 120;
/** フォーカスが外れてから「本当に外れた」と判断するまでの待ち時間。
 *  overlay では親ページが iframe.focus() を呼んだ瞬間などに一瞬だけ blur → focus が起きるため、
 *  blur だけで閉じると開いた直後に消えてしまう（2026-12-05 のログで確認） */
const BLUR_GRACE_MS = 150;
// Shift 単独の keydown は OS が繰り返し送らないため、一覧側でリピートする。
const SHIFT_REPEAT_DELAY_MS = 500;
const SHIFT_REPEAT_INTERVAL_MS = 50;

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
let gesture = initialGesture(); // Shift で戻した直後の「前へ」を吸収するための状態
let confirmTimer = null;
let fromCtrl = false;
let shiftRepeatTimer = null;
let closing = false;
/** 先読みで見えないまま待っている */
let hidden = false;
/** 読み込み前に届いた ui:reveal の中身 */
let pendingReveal = null;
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
    el.querySelector('.title').textContent = item.title || displayHost(item.url) || '(無題)';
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

/**
 * overlay のとき、パネル（iframe）を中身の大きさに縮める（AltTab のように、タブが少なければ小さく出す）。
 * iframe は最初、最大の大きさで差し込まれるので、いまの大きさを上限として列数を決める。
 * 縮め終わってから描く（大きいまま一瞬見えないように）。別ウィンドウはウィンドウいっぱいに描く
 */
async function fitToContent() {
  if (mode === 'overlay' && hostTabId != null) {
    const css = getComputedStyle(grid);
    const gap = parseFloat(css.columnGap) || 0;
    const pad = parseFloat(css.paddingLeft) || 0;
    let width = 360;
    let height = 140;
    if (cards.length) {
      const itemW = cards[0].offsetWidth;
      const itemH = cards[0].offsetHeight;
      const fit = Math.floor((window.innerWidth - 2 * pad + gap) / (itemW + gap));
      const cols = Math.max(1, Math.min(cards.length, fit));
      const rows = Math.ceil(cards.length / cols);
      width = cols * itemW + (cols - 1) * gap + 2 * pad;
      height = Math.min(window.innerHeight, rows * itemH + (rows - 1) * gap + 2 * pad);
    }
    await chrome.tabs
      .sendMessage(hostTabId, { type: 'overlay:resize', nonce, width: Math.ceil(width), height: Math.ceil(height) }, { frameId: 0 })
      .catch(() => {});
  }
  document.body.classList.add('ready');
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
  stopShiftRepeat();
  const now = performance.now();
  if (isDuplicateCycle(lastCycle, source, now)) {
    dlog('cycle: 重複として無視', { delta, source });
    return;
  }
  lastCycle = { source, at: now };
  const g = applyCycle(gesture, delta);
  gesture = g.gesture;
  dlog('cycle', { delta, applied: g.delta, source, loaded, selected });
  cancelPendingConfirm();
  move(g.delta);
}

/** Shift を単独で押した → 1 つ戻る（修飾キーを押したままの操作。UI が出ている間だけ） */
function shiftBack(repeat, source, modifierHeld) {
  const g = applyShiftDown(gesture, { repeat });
  gesture = g.gesture;
  dlog('shift: 1 つ戻る', { applied: g.delta, source, selected });
  if (g.delta === 0) return;
  cancelPendingConfirm();
  move(g.delta);
  if (!modifierHeld || !loaded || hidden || closing) return;
  stopShiftRepeat();
  shiftRepeatTimer = setTimeout(repeatShiftBack, SHIFT_REPEAT_DELAY_MS);
}

function repeatShiftBack() {
  move(-1);
  shiftRepeatTimer = setTimeout(repeatShiftBack, SHIFT_REPEAT_INTERVAL_MS);
}

function stopShiftRepeat() {
  clearTimeout(shiftRepeatTimer);
  shiftRepeatTimer = null;
}

function releaseShift() {
  stopShiftRepeat();
  gesture = applyShiftUp().gesture;
}

function move(delta) {
  if (delta === 0) return;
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
  stopShiftRepeat();
  dlog('release: 確定を予約', { confirmOnRelease: settings.confirmOnRelease, items: items.length, loaded });
  if (!settings.confirmOnRelease || items.length === 0) return;
  if (fromCtrl && confirmTimer != null) return;
  cancelPendingConfirm();
  confirmTimer = setTimeout(confirm, RELEASE_GRACE_MS);
}

/** UI を閉じる。overlay なら載せているページの content script に外してもらう */
function closeUi(reason = 'unknown') {
  if (closing) return;
  dlog('closeUi', { reason });
  closing = true;
  stopShiftRepeat();
  // service worker に「この回は終わった」と伝える（ページ側の見張りも止める）
  chrome.runtime.sendMessage({ type: 'switcherClosed', nonce }).catch(() => {});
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
    document.body.classList.add('ready');
    return;
  }
  settings = data.settings;
  items = data.tabs;
  hostTabId = data.hostTabId;
  gesture = data.gesture ?? initialGesture();
  render();
  await fitToContent();
  loaded = true;
  loadThumbnails(data.sessionId);
  dlog('load 完了', { items: items.length, phase: data.phase, extra: data.extra, pendingDelta, confirmOnRelease: settings.confirmOnRelease, hasFocus: document.hasFocus() });
  if (data.phase === 'ended') {
    // 先読みした回が、読み込み終わる前に終わっていた（素早く離した）。見せずに閉じる
    return closeUi('ended-before-load');
  }
  if (data.phase === 'pending' && !pendingReveal) {
    // 先読み: まだ見えていない。service worker から ui:reveal が来たら見せる
    hidden = true;
    select(cycle(initialIndex(items.length, data.reverse), items.length, data.extra || 0));
    return;
  }
  activate(pendingReveal ?? data);
}

/**
 * 見えた一覧を操作できる状態にする。state は初期データか ui:reveal の中身で、
 * 読み込み前・見せる前にページ側で起きたこと（service worker が溜めておいたもの）を含む
 */
function activate(state) {
  hidden = false;
  pendingReveal = null;
  fromCtrl = Boolean(state.fromCtrl);
  if (state.gesture) gesture = state.gesture;
  select(cycle(initialIndex(items.length, state.reverse), items.length, (state.extra || 0) + pendingDelta));
  pendingDelta = 0;
  grid.focus();
  if (mode === 'overlay' && hostTabId != null) {
    // ページ側に「準備できた」と伝える → iframe にフォーカスが移り、溜まっていたキー操作が届く
    chrome.tabs.sendMessage(hostTabId, { type: 'overlay:ready', nonce }, { frameId: 0 }).catch(() => {});
  }
  if (state.cancelled) return closeUi('cancelled-before-load');
  if (state.confirmOnLoad) return confirm();
  if (state.released) scheduleReleaseConfirm();
}

// --- キー操作 -------------------------------------------------------------

document.addEventListener(
  'keydown',
  (e) => {
    dlog('keydown', keyInfo(e));
    if (e.isComposing) return;
    // Karabiner が Ctrl 解放を伝える Cmd+Shift+9 の修飾キーで選択を動かさない。
    if (fromCtrl && e.key === 'Shift' && !e.ctrlKey) return;
    if (e.key === 'Shift') {
      shiftBack(e.repeat, 'key', e.ctrlKey || e.altKey);
      return;
    }
    if (isModifierKey(e.key)) {
      // 修飾キーが押し直された → 直前の「離した」は Karabiner 由来の一瞬の離しとみなす
      if (!fromCtrl || e.key === 'Control') cancelPendingConfirm();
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
    if (e.key === 'Shift') releaseShift();
    else if (fromCtrl ? e.key === 'Control' && !e.ctrlKey : isReleaseToConfirm(e)) scheduleReleaseConfirm();
  },
  true,
);

// service worker から届く、UI の外で起きたキー操作（ショートカット・ページ側で拾ったキー）
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'ui:reveal' && msg.nonce === nonce && !closing) {
    dlog('ui:reveal 受信', { loaded, extra: msg.state?.extra });
    if (loaded) activate(msg.state || {});
    else pendingReveal = msg.state || {};
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type !== 'ui:key' || msg.nonce !== nonce) return false;
  if (hidden) return false;
  // 初期データを受け取る前は受け付けない（service worker が溜めて初期データと一緒に渡す）
  if (closing || !loaded) return false;
  const ev = msg.ev || {};
  dlog('ui:key 受信', { ev: ev.type, delta: ev.delta });
  switch (ev.type) {
    case 'command':
      doCycle(ev.delta, 'command');
      break;
    case 'tab':
      doCycle(ev.delta, 'page');
      break;
    case 'shiftDown':
      shiftBack(ev.repeat, 'page', ev.modifierHeld);
      break;
    case 'shiftUp':
      releaseShift();
      break;
    case 'modDown':
      cancelPendingConfirm();
      break;
    case 'release':
      scheduleReleaseConfirm();
      break;
    case 'enter':
      confirm();
      break;
    case 'escape':
      closeUi('escape-from-page');
      break;
  }
  sendResponse({ ok: true });
  return false;
});

// フォーカスが外れたら閉じる（背景のクリック、別アプリへの切り替え、別タブへの移動など）。
// overlay は iframe にフォーカスが移ってから blur が起きるので、開いた直後に閉じることはない
window.addEventListener('focus', () => dlog('window focus'));
window.addEventListener('blur', () => {
  stopShiftRepeat();
  dlog('window blur');
  setTimeout(() => {
    if (document.hasFocus()) dlog('blur は一時的だったので閉じない');
    else closeUi('blur');
  }, BLUR_GRACE_MS);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') closeUi('visibility-hidden');
});

window.addEventListener('pagehide', () => {
  stopShiftRepeat();
  objectUrls.forEach((u) => URL.revokeObjectURL(u));
  chrome.runtime.sendMessage({ type: 'switcherClosed', nonce }).catch(() => {});
});

load();
