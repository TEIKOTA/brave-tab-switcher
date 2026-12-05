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
 * 通常は http(s) / file のみ。brave:// / chrome:// などの内部ページは、ユーザーが
 * ショートカットやツールバーのボタンで拡張を起動した直後だけ activeTab の権限で撮れるので、
 * そのときは withActiveTab: true で呼ぶ。Web ストアと拡張ページはどちらの場合も撮らない。
 */
export function isCapturableUrl(url, { withActiveTab = false } = {}) {
  const u = parse(url);
  if (!u || isWebStore(u)) return false;
  if (['http:', 'https:', 'file:'].includes(u.protocol)) return true;
  return withActiveTab && ['chrome:', 'brave:'].includes(u.protocol);
}

/**
 * content script（中央のオーバーレイ）を差し込めるページか。
 * 内部ページ・Web ストア・拡張ページには差し込めないので、中央配置の別ウィンドウで代替する。
 */
export function isInjectableUrl(url) {
  const u = parse(url);
  if (!u || isWebStore(u)) return false;
  return ['http:', 'https:', 'file:'].includes(u.protocol);
}

function parse(url) {
  if (!url) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isWebStore(u) {
  if (u.hostname === 'chromewebstore.google.com') return true;
  return u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore');
}
