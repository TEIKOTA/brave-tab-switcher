// 一時的なデバッグログ。原因が分かったら DEBUG を false にする（または呼び出しごと消す）。
// 各コンテキスト（service worker・UI・ページの content script）のログを service worker に集め、
// chrome.storage.local の debugLog に最新 MAX_ENTRIES 件だけ残す。設定ページで表示・コピーできる。

export const DEBUG = true;
export const DEBUG_LOG_KEY = 'debugLog';
export const MAX_ENTRIES = 400;

/** UI（拡張ページ）から呼ぶ。service worker の中では使わない（自分宛てのメッセージは届かないため） */
export function dlog(ctx, event, data) {
  if (!DEBUG) return;
  console.log(`[tab-switcher:${ctx}] ${event}`, data ?? '');
  chrome.runtime
    .sendMessage({ type: 'debug:log', entry: { t: Date.now(), ctx, event, data } })
    .catch(() => {});
}

/** ログ 1 件を読みやすい 1 行にする（設定ページの表示とコピー用） */
export function formatEntry(e) {
  const d = new Date(e.t);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  const data = e.data === undefined ? '' : ` ${JSON.stringify(e.data)}`;
  return `${time} ${e.ctx.padEnd(5)} ${e.event}${data}`;
}
