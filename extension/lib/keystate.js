// ショートカットを押した「その回」の修飾キーが、もう離されたかの判定（純粋関数）
//
// ページ側の keywatch は、修飾キー（Ctrl / Option / Cmd）が
// 「1 つも押されていない → どれか押されている」（down）と「→ 1 つも押されていない」（up）に
// 変わった時刻を記録している（transitions）。service worker が「見張り開始」を送ると、
// その記録と現在の状態（held）を返してくる。
//
// 修正前は「見張り開始が届いた時点で押されているか（held）」だけで判断していた。
// ⌥Q を高速に繰り返すと、見張り開始が届く前に 1 回目を離して 2 回目を押し始めているので、
// held は 2 回目の押下で true になっており、1 回目が「まだ押されている」と誤判定していた。
// そこで、ショートカットを受けた時刻（commandAt）以前の最後の down を「その回の押し始め」とし、
// それ以降に up があったかで判断する。

/** これより短い up → down は、Karabiner の付け替えなどで一瞬離れたように見えただけとみなす */
export const GLITCH_MS = 40;

/**
 * @param {{held: boolean|null, transitions: {down: boolean, t: number}[]}} kw
 * @param {number} commandAt ショートカットを service worker が受けた時刻（Date.now()）
 */
export function releasedSinceCommand(kw, commandAt, { glitchMs = GLITCH_MS } = {}) {
  const transitions = kw?.transitions ?? [];
  const held = kw?.held ?? null;
  let start = -1;
  for (let i = 0; i < transitions.length; i++) {
    if (transitions[i].down && transitions[i].t <= commandAt) start = i;
  }
  // 押し始めを見ていない（差し込んだ直後、別のタブ・フレームで押された）→ いまの状態で判断する
  if (start < 0) return held === false;
  for (let i = start + 1; i < transitions.length; i++) {
    const tr = transitions[i];
    if (tr.down) continue;
    const next = transitions[i + 1];
    if (!next || next.t - tr.t >= glitchMs) return true;
  }
  return false;
}

/**
 * 「見張り開始」の返事を受けて、この回をどう進めるか。
 * @returns {'quickSwitch'|'delay'|'show'}
 *   quickSwitch … もう離されている → 一覧を出さずに直前のタブへ
 *   delay       … まだ押されている → 表示の遅延を待つ
 *   show        … すぐ一覧を出す（見張れない・離して確定がオフ・遅延 0）
 */
export function decideOnArm(kw, commandAt, { confirmOnRelease, showDelayMs }) {
  if (!kw) return 'show';
  if (confirmOnRelease && releasedSinceCommand(kw, commandAt)) return 'quickSwitch';
  if (confirmOnRelease && showDelayMs > 0) return 'delay';
  return 'show';
}
