// 「修飾キーを押したまま Shift を単独で押すたびに 1 つ戻る」の判定（純粋関数）
//
// Shift の keydown だけで 1 つ戻す。ただし Shift を押したまま ⌥⇧Q（Karabiner なら Ctrl+Shift+Tab）
// を押すと「前へ」のショートカットも届くので、Shift の keydown で戻した直後の 1 回目の「前へ」は
// 二重に戻らないよう吸収する。Shift を押したまま 2 回目以降の「前へ」は通常どおり 1 つずつ戻す。

export function initialGesture() {
  return { shiftAbsorb: false };
}

/** Shift の keydown。キーリピートは無視する */
export function applyShiftDown(gesture, { repeat = false } = {}) {
  if (repeat) return { gesture, delta: 0 };
  return { gesture: { shiftAbsorb: true }, delta: -1 };
}

/** Shift の keyup */
export function applyShiftUp() {
  return { gesture: { shiftAbsorb: false }, delta: 0 };
}

/** ショートカット・Tab による「次へ（+1）/ 前へ（-1）」 */
export function applyCycle(gesture, delta) {
  if (delta < 0 && gesture?.shiftAbsorb) return { gesture: { shiftAbsorb: false }, delta: 0 };
  return { gesture: gesture ?? initialGesture(), delta };
}
