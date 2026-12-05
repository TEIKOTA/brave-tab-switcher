import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releasedSinceCommand, decideOnArm } from '../extension/lib/keystate.js';

// transitions: ページ側（keywatch）が記録した「修飾キーが 1 つも押されていない ⇄ どれか押されている」の変化
const down = (t) => ({ down: true, t });
const up = (t) => ({ down: false, t });
const settings = { confirmOnRelease: true, showDelayMs: 800 };

test('高速の繰り返し: 「見張り開始」が届く前に 1 回目を離して 2 回目を押していても、1 回目は離したと判定する', () => {
  // 0ms ⌥ 押す → 20ms Q（ショートカットを service worker が受けた時刻 = commandAt）
  // → 70ms ⌥ を離す → 150ms 2 回目の ⌥ を押す → 160ms にやっと 1 回目の「見張り開始」が届く
  const kw = { held: true, transitions: [down(0), up(70), down(150)] };
  assert.equal(releasedSinceCommand(kw, 20), true);
  assert.equal(decideOnArm(kw, 20, settings), 'quickSwitch');
});

test('2 回目のショートカットは 2 回目の押下を基準にする（まだ押されていれば遅延して待つ）', () => {
  const kw = { held: true, transitions: [down(0), up(70), down(150)] };
  assert.equal(releasedSinceCommand(kw, 170), false);
  assert.equal(decideOnArm(kw, 170, settings), 'delay');
  // 2 回目もすでに離していれば一覧なしで切り替え
  const kw2 = { held: false, transitions: [down(0), up(70), down(150), up(210)] };
  assert.equal(decideOnArm(kw2, 170, settings), 'quickSwitch');
});

test('押したまま（まだ離していない）なら遅延して待つ', () => {
  assert.equal(decideOnArm({ held: true, transitions: [down(0)] }, 20, settings), 'delay');
});

test('Karabiner の付け替えで一瞬だけ離れたように見えても、離したとはみなさない', () => {
  // Ctrl を押したまま Tab → Ctrl+Q。付け替えの瞬間に Ctrl の up/down が数 ms で挟まる場合
  const kw = { held: true, transitions: [down(0), up(30), down(31)] };
  assert.equal(releasedSinceCommand(kw, 40), false);
  assert.equal(releasedSinceCommand({ held: true, transitions: [down(0), up(45), down(47)] }, 40), false);
});

test('押し始めを見ていない（差し込んだ直後・別のタブで押された）ときは、いまの状態で判断する', () => {
  assert.equal(releasedSinceCommand({ held: false, transitions: [up(100)] }, 50), true);
  assert.equal(releasedSinceCommand({ held: null, transitions: [] }, 50), false);
  assert.equal(releasedSinceCommand({ held: true, transitions: [] }, 50), false);
  assert.equal(releasedSinceCommand(undefined, 50), false);
});

test('decideOnArm: 見張りなし・離して確定がオフ・遅延 0', () => {
  const released = { held: false, transitions: [down(0), up(70)] };
  assert.equal(decideOnArm(null, 20, settings), 'quickSwitch', '内部ページなどキーが見えないときは一覧を出さない');
  assert.equal(decideOnArm(null, 20, { confirmOnRelease: false, showDelayMs: 800 }), 'show', '離して確定がオフなら一覧を出す');
  assert.equal(decideOnArm(null, 20, { confirmOnRelease: true, showDelayMs: 0 }), 'show', '遅延 0 なら一覧を出す');
  assert.equal(decideOnArm(released, 20, { confirmOnRelease: false, showDelayMs: 800 }), 'show');
  assert.equal(decideOnArm(released, 20, { confirmOnRelease: true, showDelayMs: 0 }), 'quickSwitch', '遅延 0 でも、もう離していれば一覧は出さない');
  assert.equal(decideOnArm({ held: true, transitions: [down(0)] }, 20, { confirmOnRelease: true, showDelayMs: 0 }), 'show');
});

test('decideOnArm: フォーカスがページの外（アドレスバーなど）なら、記録が古くても一覧を出さない', () => {
  // 押したままに見える古い記録が残っていても、この回のキーは見えていないので信用しない
  const stale = { focused: false, held: true, transitions: [] };
  assert.equal(decideOnArm(stale, 20, settings), 'quickSwitch');
  const staleUp = { focused: false, held: null, transitions: [] };
  assert.equal(decideOnArm(staleUp, 20, settings), 'quickSwitch');
  assert.equal(decideOnArm(stale, 20, { confirmOnRelease: false, showDelayMs: 800 }), 'show');
});

test('keywatch.js（ES module を読めない content script）の GLITCH_MS が lib と一致している', async () => {
  const { readFile } = await import('node:fs/promises');
  const { GLITCH_MS } = await import('../extension/lib/keystate.js');
  const src = await readFile(new URL('../extension/content/keywatch.js', import.meta.url), 'utf8');
  const m = src.match(/const GLITCH_MS = (\d+);/);
  assert.ok(m, 'keywatch.js に GLITCH_MS がある');
  assert.equal(Number(m[1]), GLITCH_MS);
});
