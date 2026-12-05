import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialGesture, applyCycle, applyShiftDown, applyShiftUp } from '../extension/lib/gesture.js';
import { newLaunch, reducePending, foldIntoLaunch, quickSwitchIndex, isLive } from '../extension/lib/session.js';

// --- Shift 単独で戻る ---------------------------------------------------------

/** イベント列を流して、選択の移動量の合計を返す */
function run(events) {
  let g = initialGesture();
  let total = 0;
  for (const ev of events) {
    const r =
      ev === 'shift' ? applyShiftDown(g) : ev === 'shiftUp' ? applyShiftUp(g) : ev === 'shiftRepeat' ? applyShiftDown(g, { repeat: true }) : applyCycle(g, ev);
    g = r.gesture;
    total += r.delta;
  }
  return total;
}

test('gesture: Q（+1）で進み、Shift を単独で押すたびに 1 つ戻る', () => {
  assert.equal(run([+1, +1, 'shift', 'shiftUp', 'shift', 'shiftUp']), 0);
  assert.equal(run([+1, +1, +1, 'shift', 'shiftUp']), 2);
});

test('gesture: Shift を押したまま ⌥⇧Q を押しても、最初の 1 回は二重に戻らない', () => {
  // Shift の keydown で -1、続く「前へ」ショートカットは吸収、その次からは -1 ずつ
  assert.equal(run(['shift', -1]), -1);
  assert.equal(run(['shift', -1, -1]), -2);
  assert.equal(run(['shift', -1, -1, -1]), -3);
});

test('gesture: Shift を離したら吸収はリセットされる', () => {
  assert.equal(run(['shift', 'shiftUp', -1]), -2);
});

test('gesture: Shift のキーリピートでは戻らない・Shift を押したままの「次へ」は普通に進む', () => {
  assert.equal(run(['shift', 'shiftRepeat', 'shiftRepeat']), -1);
  assert.equal(run(['shift', +1]), 0);
});

test('gesture: gesture が無くても applyCycle は動く', () => {
  assert.deepEqual(applyCycle(undefined, -1), { gesture: initialGesture(), delta: -1 });
});

// --- 表示の遅延（pending） -------------------------------------------------------

const base = () => newLaunch({ nonce: 'n', tabId: 1, windowId: 1, mode: 'overlay', now: 1000, delayMs: 800 });

test('pending: 遅延が過ぎたら UI を出す（選択は初期位置のまま）', () => {
  const r = reducePending(base(), { type: 'timer' });
  assert.deepEqual(r.effects, ['show']);
  assert.equal(r.launch.phase, 'showing');
  assert.equal(r.launch.extra, 0);
});

test('pending: 遅延中に離したら UI を出さずに直前のタブへ切り替える', () => {
  const r = reducePending(base(), { type: 'release' });
  assert.deepEqual(r.effects, ['quickSwitch', 'disarm']);
  assert.equal(r.launch.phase, 'ended');
});

test('pending: 遅延中にもう一度 Q → 待たずに出して 1 つ進める', () => {
  const r = reducePending(base(), { type: 'command', delta: 1 });
  assert.deepEqual(r.effects, ['show']);
  assert.equal(r.launch.extra, 1);
});

test('pending: 遅延中に Shift → 待たずに出して 1 つ戻る。続く ⌥⇧Q は吸収', () => {
  const r = reducePending(base(), { type: 'shiftDown' });
  assert.deepEqual(r.effects, ['show']);
  assert.equal(r.launch.extra, -1);
  assert.equal(r.launch.gesture.shiftAbsorb, true);
  const folded = foldIntoLaunch(r.launch, { type: 'command', delta: -1 });
  assert.equal(folded.extra, -1);
});

test('pending: Esc は何もせず終える。修飾キーの押し直しや Shift のリピートでは何もしない', () => {
  assert.deepEqual(reducePending(base(), { type: 'escape' }).effects, ['disarm']);
  assert.deepEqual(reducePending(base(), { type: 'modDown' }).effects, []);
  const rep = reducePending(base(), { type: 'shiftDown', repeat: true });
  assert.deepEqual(rep.effects, []);
  assert.equal(rep.launch.phase, 'pending');
});

test('pending 以外では reducePending は何もしない', () => {
  const showing = { ...base(), phase: 'showing' };
  assert.deepEqual(reducePending(showing, { type: 'release' }), { launch: showing, effects: [] });
  assert.deepEqual(reducePending(null, { type: 'timer' }), { launch: null, effects: [] });
});

// --- UI の読み込み中に溜める --------------------------------------------------------

test('foldIntoLaunch: 読み込み中の操作を溜め、Karabiner の一瞬の離しは押し直しで取り消す', () => {
  let l = { ...base(), phase: 'showing' };
  l = foldIntoLaunch(l, { type: 'command', delta: 1 });
  l = foldIntoLaunch(l, { type: 'release' });
  assert.equal(l.released, true);
  l = foldIntoLaunch(l, { type: 'modDown' });
  assert.equal(l.released, false);
  l = foldIntoLaunch(l, { type: 'command', delta: 1 });
  l = foldIntoLaunch(l, { type: 'release' });
  assert.equal(l.extra, 2);
  assert.equal(l.released, true);
});

test('foldIntoLaunch: 離した後にまた進めたら「離した」は無効', () => {
  let l = { ...base(), phase: 'showing' };
  l = foldIntoLaunch(l, { type: 'release' });
  l = foldIntoLaunch(l, { type: 'tab', delta: 1 });
  assert.equal(l.released, false);
});

test('foldIntoLaunch: Esc・Enter・未知のイベント', () => {
  const l = { ...base(), phase: 'showing' };
  assert.equal(foldIntoLaunch(l, { type: 'escape' }).cancelled, true);
  assert.equal(foldIntoLaunch(l, { type: 'enter' }).confirmOnLoad, true);
  assert.equal(foldIntoLaunch(l, { type: 'bogus' }), l);
});

// --- 切り替え先・生存判定 ------------------------------------------------------------

test('quickSwitchIndex: 直前のタブ（2 番目）。逆方向は末尾。タブ 1 枚なら自分', () => {
  assert.equal(quickSwitchIndex(5, false), 1);
  assert.equal(quickSwitchIndex(5, true), 4);
  assert.equal(quickSwitchIndex(5, false, 1), 2);
  assert.equal(quickSwitchIndex(1, false), 0);
  assert.equal(quickSwitchIndex(0, false), -1);
});

test('isLive: pending は遅延＋猶予の間だけ、showing は読み込み済みなら閉じるまで', () => {
  const l = base(); // at=1000, delayMs=800
  assert.equal(isLive(l, 1000 + 800 + 1999), true);
  assert.equal(isLive(l, 1000 + 800 + 2000), false);
  const loading = { ...l, phase: 'showing', shownAt: 5000 };
  assert.equal(isLive(loading, 7999), true);
  assert.equal(isLive(loading, 8000), false);
  assert.equal(isLive({ ...loading, consumed: true }, 1e9), true);
  assert.equal(isLive({ ...l, phase: 'ended' }, 1000), false);
  assert.equal(isLive(null, 0), false);
});
