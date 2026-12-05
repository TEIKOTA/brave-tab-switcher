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

/** ショートカットの通知の遅れとして見込む上限。これより前の、割り当てていない押下は別の用途（⌥+← など）とみなす */
export const LATE_COMMAND_LOOKBACK_MS = 250;

/**
 * この回の押し始め（修飾キーの down）の時刻を選ぶ。見つからなければ null（= まだ見ていない）。
 * 前の回に割り当てた down（claimedAt 以前）は使わない。ページの処理が遅れてこの回の down を
 * まだ見ていないとき、前の回の「押して離した」を拾って「もう離した」と取り違えないため。
 * 普段は「ショートカットを受けた時刻以前で、前の回より後の最後の down」。
 *
 * SW の起動待ちでショートカットが遅れて届いたとき（woken）は、届いた時刻にはもう次の押下が
 * 始まっていることがあるので、最後の down とは限らない:
 *   - この起動でまだ 1 回も割り当てていない（claimedAt が無い）なら、後ろに控えているショートカットの数
 *     （queuedAfter）だけ最後の down からさかのぼる。起動前に ⌥ だけを押していても拾わない
 *   - 割り当て済みなら、それより後の最初の down
 * @param {{down: boolean, t: number}[]} transitions
 * @param {number} commandAt
 * @param {{woken?: boolean, claimedAt?: number|null, queuedAfter?: number, lookbackMs?: number, notBefore?: number}} [o]
 */
export function pickPressStart(
  transitions = [],
  commandAt,
  { woken = false, claimedAt = null, queuedAfter = 0, lookbackMs = 0, notBefore = -Infinity } = {},
) {
  const claimed = Number.isFinite(claimedAt) ? claimedAt : -Infinity;
  const downs = transitions.filter((tr) => tr.down && tr.t <= commandAt && tr.t > claimed);
  if (!downs.length) return null;
  if (woken && Number.isFinite(claimedAt)) return downs[0].t;
  if (woken) {
    // 起動直後の最初の回。最後の押下がもう離されているなら、起動待ちの間の押下はどれも済んでいるので
    // 一番古いものがこの回（⌥ だけの押下だったとしても、どちらを選んでも「一覧なしで切り替え」になる）。
    // まだ押されているなら、後ろに控えているショートカットの数だけさかのぼる（直前の ⌥ だけの押下を拾わない）
    const kw = { held: null, transitions };
    const inWindow = downs.filter((tr) => tr.t >= notBefore);
    const last = downs[downs.length - 1];
    if (inWindow.length && releasedSincePress(kw, last.t)) return inWindow[0].t;
    return downs[downs.length - 1 - Math.min(Math.max(0, queuedAfter), downs.length - 1)].t;
  }
  // ショートカットの通知が押下の間隔より遅れると、届いた時点で次の押下が始まっている。
  // 直前（lookbackMs 以内）にまだどの回にも割り当てていない押下があれば、古い方がこの回のもの。
  // 範囲を絞るのは、⌥+← などで少し前に ⌥ だけを使った押下を拾わないため。
  // lookbackMs は呼び出し側が「前の回の割り当てを把握している」ときだけ渡す（SW は把握している。
  // SW で最初の回なら、直前の押下が前の回のものであることはない: SW は 30 秒放置しないと止まらない）
  if (!(lookbackMs > 0)) return downs[downs.length - 1].t;
  const recent = downs.find((tr) => tr.t >= commandAt - lookbackMs);
  return (recent ?? downs[downs.length - 1]).t;
}

/**
 * この回の押下が離されたか。
 * @param {{held: boolean|null, transitions: {down: boolean, t: number}[]}} kw
 * @param {{downAt?: number|null, claimedBefore?: number|null, commandAt: number}} press
 *   downAt が null = ショートカットの時点では押し始めを見ていなかった（ページの処理が遅い・別のタブで押した・
 *   見張りを差し込んだ直後）。その後に見えた「前の回より後の down」を押し始めとする。
 *   down がまったく見えていなければ、ショートカットより後の up があるかで判断する。
 */
export function releasedForPress(kw, { downAt = null, claimedBefore = null, commandAt }, { glitchMs = GLITCH_MS } = {}) {
  const transitions = kw?.transitions ?? [];
  if (downAt != null) return releasedSincePress(kw, downAt, { glitchMs });
  const claimed = Number.isFinite(claimedBefore) ? claimedBefore : -Infinity;
  const later = transitions.find((tr) => tr.down && tr.t > claimed);
  if (later) return releasedSincePress(kw, later.t, { glitchMs });
  return transitions.some((tr, i) => {
    if (tr.down || tr.t <= commandAt) return false;
    const next = transitions[i + 1];
    return !next || next.t - tr.t >= glitchMs;
  });
}

/**
 * 押し始め（downAt）の後に、修飾キーが離されたか。
 * downAt が null（押し始めを見ていない: 差し込んだ直後、別のタブ・フレームで押された）なら、いまの状態で判断する。
 * @param {{held: boolean|null, transitions: {down: boolean, t: number}[]}} kw
 */
export function releasedSincePress(kw, downAt, { glitchMs = GLITCH_MS } = {}) {
  const transitions = kw?.transitions ?? [];
  const held = kw?.held ?? null;
  if (downAt == null) return held === false;
  const start = transitions.findIndex((tr) => tr.down && tr.t === downAt);
  const from = start >= 0 ? start + 1 : transitions.findIndex((tr) => tr.t > downAt);
  if (from < 0) return false;
  for (let i = from; i < transitions.length; i++) {
    const tr = transitions[i];
    if (tr.down || tr.t < downAt) continue;
    const next = transitions[i + 1];
    if (!next || next.t - tr.t >= glitchMs) return true;
  }
  return false;
}

/**
 * ショートカットを受けた時刻（commandAt）以前の最後の down を押し始めとして、離されたか。
 * @param {{held: boolean|null, transitions: {down: boolean, t: number}[]}} kw
 * @param {number} commandAt ショートカットを service worker が受けた時刻（Date.now()）
 */
export function releasedSinceCommand(kw, commandAt, { glitchMs = GLITCH_MS } = {}) {
  return releasedSincePress(kw, pickPressStart(kw?.transitions ?? [], commandAt), { glitchMs });
}

/**
 * 「見張り開始」の返事を受けて、この回をどう進めるか。
 * @returns {'quickSwitch'|'delay'|'show'}
 *   quickSwitch … もう離されている、またはキーが見えない → 一覧を出さずに直前のタブへ
 *   delay       … まだ押されている → 表示の遅延を待つ
 *   show        … すぐ一覧を出す（離して確定がオフ・遅延 0）
 *
 * キーが見えない（kw が null = ブラウザ内部のページ・見張りを差し込めない、
 * focused が false = フォーカスがアドレスバーなどページの外にある）ときは、
 * 「離した」が届かないので待っても一覧を出すことしかできない。素早く押した 1 回を
 * 一覧で邪魔しないよう、一覧を出さずに直前のタブへ切り替える（2026-12-05 決定）。
 */
export function decideOnArm(kw, commandAt, { confirmOnRelease, showDelayMs }, press = null) {
  const waits = Boolean(confirmOnRelease) && showDelayMs > 0;
  if (!kw || kw.focused === false) return waits ? 'quickSwitch' : 'show';
  const released = press ? releasedForPress(kw, { ...press, commandAt }) : releasedSinceCommand(kw, commandAt);
  if (confirmOnRelease && released) return 'quickSwitch';
  if (waits) return 'delay';
  return 'show';
}
