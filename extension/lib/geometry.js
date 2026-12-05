// 切り替えウィンドウを元のウィンドウの中央に置くための計算（純粋関数）

/**
 * bounds（chrome.windows.Window の left/top/width/height）の中央に置く矩形。
 * 幅・高さは bounds の fraction 倍と max の小さい方、ただし min 以上。
 * bounds が使えないとき（最小化中など）は位置を指定せず大きさだけ返す。
 */
export function centerRect(
  bounds,
  { maxWidth = 1000, maxHeight = 680, minWidth = 420, minHeight = 300, fraction = 0.9 } = {},
) {
  const ok = bounds && ['left', 'top', 'width', 'height'].every((k) => Number.isFinite(bounds[k]));
  if (!ok) return { width: maxWidth, height: maxHeight };
  const width = Math.round(Math.max(minWidth, Math.min(maxWidth, bounds.width * fraction)));
  const height = Math.round(Math.max(minHeight, Math.min(maxHeight, bounds.height * fraction)));
  return {
    left: Math.round(bounds.left + (bounds.width - width) / 2),
    top: Math.round(bounds.top + (bounds.height - height) / 2),
    width,
    height,
  };
}
