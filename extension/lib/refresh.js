// サムネイルの撮り直し方針（いつ撮るか・どれだけ撮ってよいか）の純粋関数

/**
 * 撮影のきっかけ
 *   activated      … タブが表示された / ウィンドウのフォーカスが移った
 *   complete       … 表示中のタブの読み込みが終わった
 *   command        … 切り替え UI を開く直前（離れる直前の画面を残す）
 *   contentChanged … 表示中のタブのタイトルや URL（SPA の遷移など）が変わった
 *   periodic       … alarms による定期更新
 */
export const REASONS = Object.freeze(['activated', 'complete', 'command', 'contentChanged', 'periodic']);

/** 同じページを撮り直すまでの最短間隔（ms） */
export const MIN_AGE_MS = Object.freeze({
  activated: 1_000,
  complete: 1_000,
  command: 3_000,
  contentChanged: 15_000,
});

/** alarms の発火時刻は多少ずれるので、定期更新の「古さ」判定に持たせる余裕 */
export const PERIODIC_SLACK_MS = 20_000;

/**
 * このきっかけで撮り直すべきか。
 * @param {{reason: string, lastCapturedAt: number|null|undefined, now: number, refreshIntervalMs: number}} p
 */
export function shouldCapture({ reason, lastCapturedAt, now, refreshIntervalMs }) {
  const age = lastCapturedAt == null ? Infinity : now - lastCapturedAt;
  if (reason === 'periodic') {
    return refreshIntervalMs > 0 && age >= Math.max(0, refreshIntervalMs - PERIODIC_SLACK_MS);
  }
  const min = MIN_AGE_MS[reason];
  return min != null && age >= min;
}

/** ユーザー操作を伴わない自動撮影か（こちらだけ 1 分あたりの上限をかける） */
export function isAutomatic(reason) {
  return reason === 'contentChanged' || reason === 'periodic';
}

/**
 * 直近 windowMs の撮影回数が max 未満なら許可して履歴に今回を足す。
 * @param {number[]} history 過去の撮影時刻
 * @returns {{allowed: boolean, history: number[]}} 古い記録を捨てた新しい履歴
 */
export function consumeBudget(history, now, { windowMs = 60_000, max }) {
  const recent = (history || []).filter((t) => now - t < windowMs && t <= now);
  if (recent.length >= max) return { allowed: false, history: recent };
  return { allowed: true, history: [...recent, now] };
}

/**
 * 定期更新で撮るウィンドウを選ぶ。最小化しているものは撮れないので除き、
 * フォーカス中のウィンドウを優先して max 個まで。
 * @param {{id: number, focused: boolean, state: string, tab: object|null}[]} windows
 */
export function pickPeriodicTargets(windows, { max }) {
  return windows
    .filter((w) => w.state !== 'minimized' && w.tab)
    .sort((a, b) => Number(b.focused) - Number(a.focused))
    .slice(0, Math.max(0, max));
}
