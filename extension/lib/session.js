// ショートカットを押してから確定するまでの 1 回分（launch）の状態遷移（純粋関数）
//
// phase
//   pending … ショートカットは来たが UI はまだ出していない（表示の遅延中）
//   showing … UI を出した（読み込み中を含む）
//   ended   … 確定・取り消し・UI が閉じた
//
// イベント（ev.type）
//   timer      … 表示の遅延が過ぎた
//   command    … ショートカット（delta: +1 / -1）
//   tab        … ページ側で拾った Tab / Shift+Tab（delta）
//   shiftDown  … Shift の keydown（repeat）
//   shiftUp    … Shift の keyup
//   modDown    … Ctrl / Option / Cmd の keydown（押し直し）
//   release    … Ctrl / Option / Cmd が全部離れた
//   enter / escape

import { initialGesture, applyCycle, applyShiftDown, applyShiftUp } from './gesture.js';
import { cycle, initialIndex } from './selection.js';

export function newLaunch({ nonce, reverse = false, tabId, windowId, mode, now, delayMs = 0 }) {
  return {
    nonce,
    reverse,
    tabId,
    windowId,
    mode, // 'overlay' | 'window'
    at: now,
    delayMs,
    phase: 'pending',
    extra: 0, // UI の初期位置からさらに進める量
    gesture: initialGesture(),
    released: false, // UI の読み込み前に修飾キーが離された
    cancelled: false, // UI の読み込み前に Esc が押された
    confirmOnLoad: false, // UI の読み込み前に Enter が押された
    consumed: false, // UI が初期データを受け取った
  };
}

const show = (launch, delta) => ({
  launch: { ...launch, phase: 'showing', extra: launch.extra + delta },
  effects: ['show'],
});

/**
 * 遅延中（pending）のイベント処理。
 * @returns {{launch: object, effects: string[]}} effects: 'show' | 'quickSwitch' | 'disarm'
 */
export function reducePending(launch, ev) {
  if (!launch || launch.phase !== 'pending') return { launch, effects: [] };
  switch (ev.type) {
    case 'timer':
      return show(launch, 0);
    case 'command':
    case 'tab': {
      // 遅延中にもう一度押された → 待たずに出して、選択を 1 つ進める（AltTab と同じ）
      const g = applyCycle(launch.gesture, ev.delta);
      return show({ ...launch, gesture: g.gesture }, g.delta);
    }
    case 'shiftDown': {
      const g = applyShiftDown(launch.gesture, ev);
      if (g.delta === 0) return { launch: { ...launch, gesture: g.gesture }, effects: [] };
      return show({ ...launch, gesture: g.gesture }, g.delta);
    }
    case 'shiftUp':
      return { launch: { ...launch, gesture: applyShiftUp().gesture }, effects: [] };
    case 'release':
    case 'enter':
      // UI を出す前に離した → 出さずに直前のタブへ切り替えるだけ
      return { launch: { ...launch, phase: 'ended' }, effects: ['quickSwitch', 'disarm'] };
    case 'escape':
      return { launch: { ...launch, phase: 'ended' }, effects: ['disarm'] };
    default:
      return { launch, effects: [] };
  }
}

/**
 * UI を出したがまだ読み込み中（メッセージを受け取れない）ときに、イベントを launch に溜める。
 * UI は初期データ（getSwitcherData）と一緒にこれを受け取って反映する。
 */
export function foldIntoLaunch(launch, ev) {
  switch (ev.type) {
    case 'command':
    case 'tab': {
      const g = applyCycle(launch.gesture, ev.delta);
      return { ...launch, gesture: g.gesture, extra: launch.extra + g.delta, released: false };
    }
    case 'shiftDown': {
      const g = applyShiftDown(launch.gesture, ev);
      return { ...launch, gesture: g.gesture, extra: launch.extra + g.delta };
    }
    case 'shiftUp':
      return { ...launch, gesture: applyShiftUp().gesture };
    case 'release':
      return { ...launch, released: true };
    case 'modDown':
      // Karabiner の付け替えなどで一瞬離れたように見えただけ → 取り消す
      return { ...launch, released: false };
    case 'escape':
      return { ...launch, cancelled: true };
    case 'enter':
      return { ...launch, confirmOnLoad: true };
    default:
      return launch;
  }
}

/** 遅延中に離されたときの切り替え先（並べた一覧の何番目か） */
export function quickSwitchIndex(length, reverse, extra = 0) {
  if (length <= 0) return -1;
  return cycle(initialIndex(length, reverse), length, extra);
}

/** 残っている launch がまだ生きているとみなせるか（SW の再起動や通知漏れで残った古いものを捨てる） */
export function isLive(launch, now, { pendingGraceMs = 2000, loadingTtlMs = 3000 } = {}) {
  if (!launch || launch.phase === 'ended') return false;
  if (launch.phase === 'pending') return now - launch.at < (launch.delayMs || 0) + pendingGraceMs;
  // showing: 読み込み済み（consumed）なら UI が閉じた通知まで生きている。読み込み前は期限つき
  return launch.consumed || now - (launch.shownAt ?? launch.at) < loadingTtlMs;
}
