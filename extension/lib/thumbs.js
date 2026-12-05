// サムネイルまわりの純粋関数（縮小サイズの計算・削除計画・表示する画像の選択）

import { safeOrigin } from './url.js';

/** 縦横比を保ったまま maxW × maxH に収まるサイズ（拡大はしない） */
export function fitSize(width, height, maxW, maxH) {
  if (!(width > 0 && height > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, maxW / width, maxH / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * 件数と合計バイト数の上限を超えた分を、撮影が古いものから削除する計画を立てる。
 * @param {{key: string, size: number, capturedAt: number}[]} records
 * @param {{maxEntries: number, maxBytes: number}} limits
 * @returns {string[]} 削除するキー（古い順）
 */
export function planEviction(records, { maxEntries, maxBytes }) {
  const sorted = [...records].sort((a, b) => a.capturedAt - b.capturedAt);
  let count = sorted.length;
  let bytes = sorted.reduce((s, r) => s + (r.size || 0), 0);
  const del = [];
  for (const r of sorted) {
    if (count <= maxEntries && bytes <= maxBytes) break;
    del.push(r.key);
    count -= 1;
    bytes -= r.size || 0;
  }
  return del;
}

/**
 * タブに表示するサムネイルを選ぶ。
 *   1. 同じ URL（#hash 抜き）で撮ったもの → そのまま使う
 *   2. 無ければ、同じブラウザセッション中に同じタブで撮ったもののうち、
 *      同じオリジンの最新のもの（SPA で URL だけ変わった場合など）→ stale=true
 *   どちらも無ければ null（favicon とタイトルで代替表示）
 */
export function pickThumbnail(tabUrl, exact, sameTabRecords = []) {
  if (exact) return { record: exact, stale: false };
  const origin = safeOrigin(tabUrl);
  if (!origin || origin === 'null') return null;
  const best = sameTabRecords
    .filter((r) => safeOrigin(r.url) === origin)
    .sort((a, b) => b.capturedAt - a.capturedAt)[0];
  return best ? { record: best, stale: true } : null;
}
