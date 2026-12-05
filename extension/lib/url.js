// URL まわりの純粋関数（chrome.* に依存しない。node --test でテストする）

/** URL から #hash を取り除く。サムネイルのキーと、再起動後の照合の 2 段目に使う。 */
export function stripHash(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

/** オリジン（scheme://host:port）。解釈できなければ空文字。 */
export function safeOrigin(url) {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** ホスト名（表示用）。取れなければ scheme を返す（brave://settings → "brave:"）。 */
export function displayHost(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.host || u.protocol;
  } catch {
    return '';
  }
}

/**
 * captureVisibleTab で撮れる（撮ってよい）URL か。
 * brave:// / chrome:// / 拡張ページ / Web ストアなどは API 側で拒否されるので最初から撮らない。
 */
export function isCapturableUrl(url) {
  if (!url) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!['http:', 'https:', 'file:'].includes(u.protocol)) return false;
  if (u.hostname === 'chromewebstore.google.com') return false;
  if (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return false;
  return true;
}
