import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitSize, planEviction, pickThumbnail } from '../extension/lib/thumbs.js';

test('fitSize: 縦横比を保って収め、拡大はしない', () => {
  assert.deepEqual(fitSize(2880, 1800, 480, 480), { width: 480, height: 300 });
  assert.deepEqual(fitSize(1000, 3000, 480, 480), { width: 160, height: 480 });
  assert.deepEqual(fitSize(300, 200, 480, 480), { width: 300, height: 200 });
  assert.deepEqual(fitSize(0, 100, 480, 480), { width: 0, height: 0 });
});

const rec = (key, size, capturedAt) => ({ key, size, capturedAt });

test('planEviction: 上限内なら何も消さない', () => {
  assert.deepEqual(planEviction([rec('a', 10, 1), rec('b', 10, 2)], { maxEntries: 2, maxBytes: 20 }), []);
});

test('planEviction: 件数上限を超えた分を古い順に消す', () => {
  const rs = [rec('new', 1, 30), rec('old', 1, 10), rec('mid', 1, 20)];
  assert.deepEqual(planEviction(rs, { maxEntries: 1, maxBytes: 1e9 }), ['old', 'mid']);
});

test('planEviction: 容量上限を超えた分を古い順に消す', () => {
  const rs = [rec('a', 50, 1), rec('b', 30, 2), rec('c', 40, 3)];
  // 合計 120 > 80 → a(50) を消して 70 ≤ 80
  assert.deepEqual(planEviction(rs, { maxEntries: 100, maxBytes: 80 }), ['a']);
  // 合計 120 > 30 → a, b を消して 40 > 30 → c も消す
  assert.deepEqual(planEviction(rs, { maxEntries: 100, maxBytes: 30 }), ['a', 'b', 'c']);
});

test('planEviction: 入力配列を並べ替えない', () => {
  const rs = [rec('b', 1, 2), rec('a', 1, 1)];
  planEviction(rs, { maxEntries: 0, maxBytes: 0 });
  assert.deepEqual(rs.map((r) => r.key), ['b', 'a']);
});

test('pickThumbnail: URL 一致を最優先', () => {
  const exact = { url: 'https://a/x', capturedAt: 1 };
  assert.deepEqual(pickThumbnail('https://a/x', exact, []), { record: exact, stale: false });
});

test('pickThumbnail: 同じタブの同一オリジンの最新を stale として使う', () => {
  const rs = [
    { url: 'https://a/old', capturedAt: 1 },
    { url: 'https://a/newer', capturedAt: 5 },
    { url: 'https://other/', capturedAt: 9 },
  ];
  assert.deepEqual(pickThumbnail('https://a/now', null, rs), { record: rs[1], stale: true });
});

test('pickThumbnail: 別オリジンしかない・内部ページなら null（favicon 表示）', () => {
  assert.equal(pickThumbnail('https://b/', null, [{ url: 'https://a/', capturedAt: 1 }]), null);
  assert.equal(pickThumbnail('brave://settings', null, [{ url: 'brave://newtab', capturedAt: 1 }]), null);
});
