import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mru from '../extension/lib/mru.js';

const tab = (id, url, extra = {}) => ({ id, windowId: 1, url, title: `t${id}`, ...extra });
const ids = (list) => list.map((e) => e.tabId);

test('touch: アクティブにしたタブが先頭に来て、重複しない', () => {
  let l = [];
  l = mru.touch(l, tab(1, 'https://a/'), 1);
  l = mru.touch(l, tab(2, 'https://b/'), 2);
  l = mru.touch(l, tab(3, 'https://c/'), 3);
  l = mru.touch(l, tab(1, 'https://a/'), 4);
  assert.deepEqual(ids(l), [1, 3, 2]);
  assert.equal(l[0].lastActive, 4);
});

test('touch: 元の配列を書き換えない', () => {
  const l = [{ tabId: 1, url: 'https://a/', title: '', lastActive: 0, windowId: 1 }];
  const copy = structuredClone(l);
  mru.touch(l, tab(2, 'https://b/'), 1);
  assert.deepEqual(l, copy);
});

test('trim: 上限超過時は孤児から先に削る', () => {
  const l = [
    { tabId: 1, url: 'a' },
    { tabId: null, url: 'x', orphanedAt: 0 },
    { tabId: 2, url: 'b' },
    { tabId: null, url: 'y', orphanedAt: 0 },
  ];
  assert.deepEqual(mru.trim(l, 3).map((e) => e.url), ['a', 'x', 'b']);
  assert.deepEqual(mru.trim(l, 2).map((e) => e.url), ['a', 'b']);
  assert.deepEqual(mru.trim(l, 1).map((e) => e.url), ['a']);
});

test('remove / orphanize', () => {
  let l = [tab(1, 'https://a/'), tab(2, 'https://b/')].map((t) => mru.touch([], t, 0)[0]);
  assert.deepEqual(ids(mru.remove(l, 1)), [2]);
  assert.equal(mru.remove(l, 99), l, '該当なしなら同じ配列を返す');
  const o = mru.orphanize(l, 2, 100);
  assert.equal(o[1].tabId, null);
  assert.equal(o[1].orphanedAt, 100);
  assert.equal(o[1].url, 'https://b/');
});

test('update: 順位は変えずに URL・タイトルを更新', () => {
  let l = mru.touch(mru.touch([], tab(1, 'https://a/'), 0), tab(2, 'https://b/'), 1);
  l = mru.update(l, 1, { url: 'https://a/2', title: 'new' });
  assert.deepEqual(ids(l), [2, 1]);
  assert.equal(l[1].url, 'https://a/2');
  assert.equal(l[1].title, 'new');
});

test('replaceTabId: 差し替え後の ID に付け替える', () => {
  const l = mru.touch(mru.touch([], tab(1, 'https://a/'), 0), tab(2, 'https://b/'), 1);
  assert.deepEqual(ids(mru.replaceTabId(l, 1, 10)), [2, 10]);
  assert.equal(mru.replaceTabId(l, 99, 10), l);
});

test('adopt: 同じ URL の孤児に新しいタブを結び付け、順位を保つ', () => {
  const l = [
    { tabId: null, windowId: null, url: 'https://a/#x', title: 'A', lastActive: 3, orphanedAt: 0 },
    { tabId: 5, windowId: 1, url: 'https://b/', title: 'B', lastActive: 2 },
  ];
  const out = mru.adopt(l, tab(42, 'https://a/'));
  assert.deepEqual(ids(out), [42, 5], '#hash 違いでも照合される');
  assert.equal(out[0].orphanedAt, undefined);
  assert.equal(mru.adopt(l, tab(43, 'https://zzz/')), l, '一致なしならそのまま');
});

test('reconcile: SW 再起動（ID も URL も同じ）なら順序をそのまま保つ', () => {
  const l = [3, 1, 2].map((i) => ({ tabId: i, windowId: 1, url: `https://${i}/`, title: `t${i}`, lastActive: 0 }));
  const tabs = [1, 2, 3].map((i) => tab(i, `https://${i}/`));
  assert.deepEqual(ids(mru.reconcile(l, tabs, 0)), [3, 1, 2]);
});

test('reconcile: ブラウザ再起動で ID が振り直されても URL で照合する', () => {
  const l = [
    { tabId: 7, windowId: 1, url: 'https://mail/', title: 'Mail', lastActive: 3 },
    { tabId: 8, windowId: 1, url: 'https://docs/#h', title: 'Docs', lastActive: 2 },
    { tabId: 9, windowId: 1, url: 'https://news/', title: 'News', lastActive: 1 },
  ];
  // 再起動後: ID は 1.. から振り直し。偶然 ID=9 の別 URL タブがある
  const tabs = [tab(1, 'https://news/'), tab(2, 'https://docs/'), tab(3, 'https://mail/'), tab(9, 'https://other/')];
  const out = mru.reconcile(l, tabs, 1000);
  assert.deepEqual(ids(out), [3, 2, 1], 'ID=9 は URL が違うので照合しない。#hash 抜きで docs も一致');
});

test('reconcile: 同じ URL のタブが複数あるときはタイトル一致を優先する', () => {
  const l = [{ tabId: 50, windowId: 1, url: 'https://x/', title: 'B', lastActive: 0 }];
  const tabs = [tab(1, 'https://x/', { title: 'A' }), tab(2, 'https://x/', { title: 'B' })];
  assert.deepEqual(ids(mru.reconcile(l, tabs, 0)), [2]);
});

test('reconcile: 同じ URL の履歴が 2 つあれば別々のタブに割り当てる', () => {
  const l = [
    { tabId: 50, url: 'https://x/', title: '', lastActive: 0 },
    { tabId: 51, url: 'https://x/', title: '', lastActive: 0 },
  ];
  const tabs = [tab(1, 'https://x/', { title: '' }), tab(2, 'https://x/', { title: '' })];
  const out = mru.reconcile(l, tabs, 0);
  assert.deepEqual(ids(out).sort(), [1, 2]);
});

test('reconcile: 見つからないエントリは孤児になり、期限切れなら捨てる', () => {
  const now = 10 * 24 * 3600 * 1000;
  const l = [
    { tabId: 1, url: 'https://gone/', title: '', lastActive: 0 },
    { tabId: null, url: 'https://old/', title: '', lastActive: 0, orphanedAt: now - mru.ORPHAN_TTL_MS - 1 },
    { tabId: null, url: 'https://recent/', title: '', lastActive: 0, orphanedAt: now - 1000 },
  ];
  const out = mru.reconcile(l, [], now);
  assert.deepEqual(out.map((e) => e.url), ['https://gone/', 'https://recent/']);
  assert.equal(out[0].tabId, null);
  assert.equal(out[0].orphanedAt, now);
});

test('reconcile: 期限切れ前の孤児は後から URL で照合される', () => {
  const l = [{ tabId: null, url: 'https://a/', title: '', lastActive: 0, orphanedAt: 0 }];
  assert.deepEqual(ids(mru.reconcile(l, [tab(4, 'https://a/')], 1000)), [4]);
});

test('reconcile: 読み込み前で pendingUrl しかないタブも照合する', () => {
  const l = [{ tabId: 9, url: 'https://a/', title: '', lastActive: 0 }];
  const t = { id: 1, windowId: 1, url: '', pendingUrl: 'https://a/', title: '' };
  assert.deepEqual(ids(mru.reconcile(l, [t], 0)), [1]);
});

test('orderTabs: 履歴順 → 履歴に無いタブは lastAccessed の新しい順', () => {
  const l = [2, 4].map((i) => ({ tabId: i, url: '', title: '', lastActive: 0 }));
  const tabs = [
    tab(1, 'u1', { lastAccessed: 10 }),
    tab(2, 'u2'),
    tab(3, 'u3', { lastAccessed: 30 }),
    tab(4, 'u4'),
  ];
  assert.deepEqual(mru.orderTabs(l, tabs).map((t) => t.id), [2, 4, 3, 1]);
});

test('orderTabs: 現在のタブを必ず先頭に置き、孤児や存在しないタブは無視する', () => {
  const l = [
    { tabId: 2 },
    { tabId: null, url: 'x' },
    { tabId: 99 },
    { tabId: 4 },
  ];
  const tabs = [tab(2, 'u2'), tab(4, 'u4'), tab(5, 'u5')];
  assert.deepEqual(mru.orderTabs(l, tabs, 4).map((t) => t.id), [4, 2, 5]);
});
