import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldCapture,
  isAutomatic,
  consumeBudget,
  pickPeriodicTargets,
  MIN_AGE_MS,
  PERIODIC_SLACK_MS,
} from '../extension/lib/refresh.js';
import { centerRect } from '../extension/lib/geometry.js';

const MIN = 60_000;

test('shouldCapture: 一度も撮っていなければどのきっかけでも撮る（定期更新オフを除く）', () => {
  for (const reason of ['activated', 'complete', 'command', 'contentChanged', 'periodic']) {
    assert.equal(shouldCapture({ reason, lastCapturedAt: null, now: 0, refreshIntervalMs: 3 * MIN }), true, reason);
  }
  assert.equal(shouldCapture({ reason: 'periodic', lastCapturedAt: null, now: 0, refreshIntervalMs: 0 }), false);
});

test('shouldCapture: 内容の変化は 15 秒以内の撮り直しをしない', () => {
  const base = { reason: 'contentChanged', refreshIntervalMs: 3 * MIN };
  assert.equal(shouldCapture({ ...base, lastCapturedAt: 0, now: MIN_AGE_MS.contentChanged - 1 }), false);
  assert.equal(shouldCapture({ ...base, lastCapturedAt: 0, now: MIN_AGE_MS.contentChanged }), true);
});

test('shouldCapture: 表示・読み込み完了は 1 秒以内の重複だけ省く', () => {
  assert.equal(shouldCapture({ reason: 'activated', lastCapturedAt: 1000, now: 1500, refreshIntervalMs: 0 }), false);
  assert.equal(shouldCapture({ reason: 'complete', lastCapturedAt: 1000, now: 2000, refreshIntervalMs: 0 }), true);
});

test('shouldCapture: 定期更新は間隔（から alarms のずれの余裕を引いた分）より古いものだけ', () => {
  const interval = 3 * MIN;
  const base = { reason: 'periodic', lastCapturedAt: 0, refreshIntervalMs: interval };
  assert.equal(shouldCapture({ ...base, now: interval - PERIODIC_SLACK_MS - 1 }), false);
  assert.equal(shouldCapture({ ...base, now: interval - PERIODIC_SLACK_MS }), true);
  assert.equal(shouldCapture({ ...base, now: 10 * MIN }), true);
});

test('shouldCapture: 不明なきっかけは撮らない', () => {
  assert.equal(shouldCapture({ reason: 'bogus', lastCapturedAt: null, now: 0, refreshIntervalMs: MIN }), false);
});

test('isAutomatic: 上限をかけるのは定期更新と内容の変化だけ', () => {
  assert.equal(isAutomatic('periodic'), true);
  assert.equal(isAutomatic('contentChanged'), true);
  assert.equal(isAutomatic('activated'), false);
  assert.equal(isAutomatic('command'), false);
});

test('consumeBudget: 直近 1 分の回数が上限に達したら拒否し、古い記録は捨てる', () => {
  let h = [];
  for (let i = 0; i < 3; i++) {
    const r = consumeBudget(h, 1000 + i, { max: 3 });
    assert.equal(r.allowed, true);
    h = r.history;
  }
  assert.deepEqual(consumeBudget(h, 2000, { max: 3 }), { allowed: false, history: [1000, 1001, 1002] });
  // 1 分経てば古い記録が消えてまた撮れる
  const later = consumeBudget(h, 61_001, { max: 3 });
  assert.equal(later.allowed, true);
  assert.deepEqual(later.history, [1001, 1002, 61_001].filter((t) => 61_001 - t < 60_000));
});

test('consumeBudget: 未来の時刻（時計の巻き戻り）は数えない・履歴なしでも動く', () => {
  assert.deepEqual(consumeBudget([5000], 1000, { max: 1 }), { allowed: true, history: [1000] });
  assert.deepEqual(consumeBudget(undefined, 1, { max: 1 }), { allowed: true, history: [1] });
});

test('pickPeriodicTargets: 最小化とタブなしを除き、フォーカス中を優先して上限まで', () => {
  const t = { id: 1 };
  const wins = [
    { id: 1, focused: false, state: 'normal', tab: t },
    { id: 2, focused: false, state: 'minimized', tab: t },
    { id: 3, focused: true, state: 'fullscreen', tab: t },
    { id: 4, focused: false, state: 'normal', tab: null },
    { id: 5, focused: false, state: 'maximized', tab: t },
  ];
  assert.deepEqual(pickPeriodicTargets(wins, { max: 2 }).map((w) => w.id), [3, 1]);
  assert.deepEqual(pickPeriodicTargets(wins, { max: 10 }).map((w) => w.id), [3, 1, 5]);
  assert.deepEqual(pickPeriodicTargets(wins, { max: 0 }), []);
});

test('centerRect: 元ウィンドウの中央に、上限サイズで置く', () => {
  const r = centerRect({ left: 100, top: 50, width: 1600, height: 1000 });
  assert.deepEqual(r, { left: 100 + (1600 - 1000) / 2, top: 50 + (1000 - 680) / 2, width: 1000, height: 680 });
});

test('centerRect: 小さいウィンドウでは 90% に縮め、下限は守る', () => {
  assert.deepEqual(centerRect({ left: 0, top: 0, width: 800, height: 500 }), { left: 40, top: 25, width: 720, height: 450 });
  const tiny = centerRect({ left: 0, top: 0, width: 300, height: 200 });
  assert.equal(tiny.width, 420);
  assert.equal(tiny.height, 300);
  assert.equal(tiny.left, -60, '下限より小さいウィンドウでも中心は合わせる');
});

test('centerRect: 位置が分からなければ大きさだけ返す', () => {
  assert.deepEqual(centerRect(null), { width: 1000, height: 680 });
  assert.deepEqual(centerRect({ width: 800 }), { width: 1000, height: 680 });
});
