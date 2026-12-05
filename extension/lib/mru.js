// MRU（最近使った順）リストの純粋ロジック。
// すべての関数は元の配列を書き換えず、新しい配列を返す。
//
// エントリの形:
//   { tabId: number|null, windowId: number|null, url: string, title: string,
//     lastActive: number, orphanedAt?: number }
//
// tabId が null のエントリは「孤児」。ブラウザ再起動直後などで、保存済みの履歴に
// 対応する現存タブがまだ見つかっていない状態を表す。後からタブが作られた（復元された）
// ときに URL で照合して元の順位に戻す（adopt）。

import { stripHash } from './url.js';

export const MAX_ENTRIES = 500;
/** 孤児を残しておく期間。これを過ぎて照合されなかった孤児は捨てる。 */
export const ORPHAN_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_TITLE = 200;

/** タブオブジェクトの URL（読み込み前は pendingUrl にしか入っていないことがある） */
export function tabUrl(tab) {
  return tab.url || tab.pendingUrl || '';
}

function toEntry(tab, lastActive) {
  return {
    tabId: tab.id,
    windowId: tab.windowId ?? null,
    url: tabUrl(tab),
    title: (tab.title || '').slice(0, MAX_TITLE),
    lastActive,
  };
}

/** 上限を超えたら、まず後ろの孤児から、次に後ろの通常エントリから削る */
export function trim(list, max = MAX_ENTRIES) {
  if (list.length <= max) return list;
  const out = [...list];
  for (let i = out.length - 1; i >= 0 && out.length > max; i--) {
    if (out[i].tabId == null) out.splice(i, 1);
  }
  return out.length > max ? out.slice(0, max) : out;
}

/** タブがアクティブになった: 先頭へ移動（無ければ追加） */
export function touch(list, tab, now) {
  const rest = list.filter((e) => e.tabId !== tab.id);
  return trim([toEntry(tab, now), ...rest]);
}

/** タブが閉じられた: 履歴から消す */
export function remove(list, tabId) {
  const out = list.filter((e) => e.tabId !== tabId);
  return out.length === list.length ? list : out;
}

/**
 * ウィンドウごと閉じられた（ブラウザ終了を含む）: 消さずに孤児にしておく。
 * 終了時に onRemoved が飛んで履歴が全消しされるのを防ぎ、再起動後に URL で照合し直す。
 */
export function orphanize(list, tabId, now) {
  let changed = false;
  const out = list.map((e) => {
    if (e.tabId !== tabId) return e;
    changed = true;
    return { ...e, tabId: null, windowId: null, orphanedAt: now };
  });
  return changed ? out : list;
}

/** URL・タイトル・ウィンドウの変化を反映する（順位は変えない） */
export function update(list, tabId, patch) {
  let changed = false;
  const out = list.map((e) => {
    if (e.tabId !== tabId) return e;
    const next = { ...e };
    if (patch.url != null) next.url = patch.url;
    if (patch.title != null) next.title = patch.title.slice(0, MAX_TITLE);
    if (patch.windowId != null) next.windowId = patch.windowId;
    changed = true;
    return next;
  });
  return changed ? out : list;
}

/** onReplaced（プリレンダーや破棄からの復帰でタブ ID が差し替わる）への対応 */
export function replaceTabId(list, removedTabId, addedTabId) {
  if (!list.some((e) => e.tabId === removedTabId)) return list;
  return list
    .filter((e) => e.tabId !== addedTabId)
    .map((e) => (e.tabId === removedTabId ? { ...e, tabId: addedTabId } : e));
}

/**
 * 新しく現れたタブ（再起動後の復元など）を、同じ URL の孤児に結び付ける。
 * 一致が無ければ list をそのまま返す（未登録タブは orderTabs が末尾に並べる）。
 */
export function adopt(list, tab) {
  if (list.some((e) => e.tabId === tab.id)) return list;
  const url = tabUrl(tab);
  if (!url) return list;
  let idx = list.findIndex((e) => e.tabId == null && e.url === url);
  if (idx < 0) {
    const bare = stripHash(url);
    idx = list.findIndex((e) => e.tabId == null && stripHash(e.url) === bare);
  }
  if (idx < 0) return list;
  const out = [...list];
  const { orphanedAt, ...rest } = out[idx];
  out[idx] = { ...rest, tabId: tab.id, windowId: tab.windowId ?? null, url, title: tab.title || rest.title };
  return out;
}

/**
 * 保存済みの履歴と、いま実在するタブを突き合わせる。service worker の起動ごとに呼ぶ。
 *
 * 照合の優先順:
 *   1. 同じ tabId かつ同じ URL（#hash 抜き）  … SW が止まって起き直しただけの場合
 *   2. 完全一致の URL（同 URL が複数あればタイトル一致を優先）… ブラウザ再起動で ID が変わった場合
 *   3. #hash を除いた URL
 * どれにも当たらなかったエントリは孤児にし、ORPHAN_TTL_MS を過ぎた孤児は捨てる。
 */
export function reconcile(list, tabs, now) {
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const used = new Set();
  const matched = new Array(list.length).fill(null);

  // 1. 同じ ID・同じ URL
  list.forEach((e, i) => {
    if (e.tabId == null) return;
    const t = byId.get(e.tabId);
    if (t && !used.has(t.id) && stripHash(tabUrl(t)) === stripHash(e.url)) {
      matched[i] = t;
      used.add(t.id);
    }
  });

  // 2, 3. URL で照合
  const passes = [(u) => u, stripHash];
  for (const key of passes) {
    const buckets = new Map();
    for (const t of tabs) {
      if (used.has(t.id)) continue;
      const k = key(tabUrl(t));
      if (!k) continue;
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(t);
    }
    list.forEach((e, i) => {
      if (matched[i] || !e.url) return;
      const cands = (buckets.get(key(e.url)) || []).filter((t) => !used.has(t.id));
      if (cands.length === 0) return;
      const t = cands.find((c) => c.title && c.title === e.title) || cands[0];
      matched[i] = t;
      used.add(t.id);
    });
  }

  const out = [];
  list.forEach((e, i) => {
    const t = matched[i];
    if (t) {
      const { orphanedAt, ...rest } = e;
      out.push({ ...rest, tabId: t.id, windowId: t.windowId ?? null, url: tabUrl(t), title: (t.title || rest.title || '').slice(0, MAX_TITLE) });
      return;
    }
    const orphanedAt = e.orphanedAt ?? now;
    if (now - orphanedAt > ORPHAN_TTL_MS) return; // 期限切れの孤児は捨てる
    out.push({ ...e, tabId: null, windowId: null, orphanedAt });
  });
  return trim(out);
}

/**
 * 切り替え UI に出す順にタブを並べる。
 *   - 履歴にあるタブ: 履歴の順
 *   - 履歴に無いタブ（一度も表示していない背景タブなど）: tab.lastAccessed の新しい順で末尾に
 *   - currentTabId を渡すと必ず先頭に置く（「1 つ前のタブ」が 2 番目に来るように）
 */
export function orderTabs(list, tabs, currentTabId) {
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (e.tabId == null) continue;
    const t = byId.get(e.tabId);
    if (t && !seen.has(t.id)) {
      out.push(t);
      seen.add(t.id);
    }
  }
  const rest = tabs
    .filter((t) => !seen.has(t.id))
    .sort(
      (a, b) =>
        (b.lastAccessed || 0) - (a.lastAccessed || 0) ||
        (a.windowId || 0) - (b.windowId || 0) ||
        (a.index || 0) - (b.index || 0),
    );
  out.push(...rest);
  if (currentTabId != null) {
    const i = out.findIndex((t) => t.id === currentTabId);
    if (i > 0) out.unshift(...out.splice(i, 1));
  }
  return out;
}
