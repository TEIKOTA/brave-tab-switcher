// 設定（chrome.storage.local の "settings" キー）

export const DEFAULT_SETTINGS = Object.freeze({
  /** 修飾キー（Ctrl / Alt / Cmd）を全部離したら選択中のタブに切り替える */
  confirmOnRelease: true,
  /** ショートカットを押してから UI を出すまでの遅延（ms）。それより前に修飾キーを離したら
   *  UI を出さずに直前のタブへ切り替える。0 で遅延なし。既定は AltTab の既定値（100ms）に合わせた。根拠は README の「表示の遅延」 */
  showDelayMs: 100,
  /** 'all' = 全ウィンドウのタブ / 'currentWindow' = いまのウィンドウだけ */
  scope: 'all',
  /** サムネイル保存件数の上限 */
  maxThumbnails: 300,
  /** サムネイル保存容量の上限（MB） */
  maxThumbnailMB: 50,
  /** サムネイルの最大幅（px）。高さは縦横比から決まる */
  thumbnailWidth: 480,
  /** 表示中のタブを定期的に撮り直す間隔（分）。0 で定期更新しない */
  refreshIntervalMin: 3,
  /** 自動撮影（定期更新・内容の変化）の 1 分あたりの上限回数 */
  maxAutoCapturesPerMinute: 6,
});

function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 保存値を検証して既定値で補う（純粋関数） */
export function sanitizeSettings(raw = {}) {
  const d = DEFAULT_SETTINGS;
  return {
    confirmOnRelease: typeof raw.confirmOnRelease === 'boolean' ? raw.confirmOnRelease : d.confirmOnRelease,
    showDelayMs: clampInt(raw.showDelayMs, 0, 3000, d.showDelayMs),
    scope: raw.scope === 'currentWindow' ? 'currentWindow' : 'all',
    maxThumbnails: clampInt(raw.maxThumbnails, 10, 5000, d.maxThumbnails),
    maxThumbnailMB: clampInt(raw.maxThumbnailMB, 1, 1000, d.maxThumbnailMB),
    thumbnailWidth: clampInt(raw.thumbnailWidth, 160, 1280, d.thumbnailWidth),
    refreshIntervalMin: clampInt(raw.refreshIntervalMin, 0, 60, d.refreshIntervalMin),
    maxAutoCapturesPerMinute: clampInt(raw.maxAutoCapturesPerMinute, 1, 30, d.maxAutoCapturesPerMinute),
  };
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return sanitizeSettings(settings);
}

export async function saveSettings(s) {
  const clean = sanitizeSettings(s);
  await chrome.storage.local.set({ settings: clean });
  return clean;
}
