// 切り替え UI の選択位置とキー操作の純粋ロジック

/** 循環して delta だけ進めた位置 */
export function cycle(index, length, delta) {
  if (length <= 0) return -1;
  return (((index + delta) % length) + length) % length;
}

/** 開いた直後の選択位置。順方向なら「1 つ前に使ったタブ」、逆方向なら一番古いタブ */
export function initialIndex(length, reverse = false) {
  if (length <= 1) return 0;
  return reverse ? length - 1 : 1;
}

/** グリッド上の矢印キー移動（端では止まる。左右だけは行をまたいで進む） */
export function gridMove(index, length, columns, dir) {
  if (length <= 0) return -1;
  const cols = Math.max(1, columns);
  switch (dir) {
    case 'left':
      return Math.max(0, index - 1);
    case 'right':
      return Math.min(length - 1, index + 1);
    case 'up':
      return index - cols >= 0 ? index - cols : index;
    case 'down':
      return index + cols < length ? index + cols : index;
    default:
      return index;
  }
}

export const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Meta']);

export function isModifierKey(key) {
  return MODIFIER_KEYS.has(key);
}

/**
 * 「修飾キーを全部離した」keyup か。
 * keyup では離したキー自身のフラグはもう false になっている。Shift は対象外
 * （Alt+Shift+Q で逆送り中に Shift だけ離しても確定しない）。
 */
export function isReleaseToConfirm(e) {
  return isModifierKey(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey;
}

/**
 * 同じ 1 回の打鍵が「ページの keydown」と「chrome.commands 経由のメッセージ」の
 * 両方で届いたときに二重に進めないための判定。
 * 直前に受け付けたのが別経路で、windowMs 以内なら重複とみなす。
 */
export function isDuplicateCycle(last, source, now, windowMs = 150) {
  return Boolean(last && last.source !== source && now - last.at < windowMs);
}
