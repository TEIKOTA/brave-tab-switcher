// 通常のページに切り替え UI を中央に重ねる content script。
// background.js が chrome.scripting.executeScript でその都度差し込む（常駐はしない）。
//
// - 中身は拡張ページ popup/popup.html?mode=overlay を iframe で表示する。
//   拡張オリジンの iframe はストレージ分割の対象外なので、IndexedDB のサムネイルをそのまま読める。
// - iframe とのやり取りは chrome.runtime / chrome.tabs のメッセージで行う
//   （window.postMessage だとページ側のスクリプトにも見えてしまうため）。
// - iframe が読み込まれてフォーカスを得るまでのキー操作（修飾キーを離した・Shift・Tab・Enter・Esc）は、
//   常駐している content/keywatch.js が拾って service worker 経由で UI に渡す。ここではキーを扱わない。

(() => {
  // 拡張を再読み込みした後も古い版がページに残っていることがある。生きていなければ新しい版で置き換える
  const existing = globalThis.__tabSwitcherOverlay;
  if (existing && typeof existing.alive === 'function' && existing.alive()) return;
  try {
    existing?.close?.('replaced-by-new-version');
  } catch {
    /* 古い版の後始末に失敗しても続ける */
  }

  // 一時的なデバッグログ（lib/debug.js の DEBUG と合わせて切り替える）
  const DEBUG = true;
  const dlog = (event, data) => {
    if (!DEBUG) return;
    console.log(`[tab-switcher:page] ${event}`, data ?? '');
    try {
      chrome.runtime.sendMessage({ type: 'debug:log', entry: { t: Date.now(), ctx: 'page', event, data } }).catch(() => {});
    } catch {
      /* 拡張が再読み込みされた後など */
    }
  };
  const Z_MAX = '2147483647';

  let host = null;
  let iframe = null;
  let nonce = null;
  let prevFocus = null;
  /** 見せたか（先読みで見えない状態で差し込んだ一覧は、reveal で見せる） */
  let revealed = false;

  // ページ側の CSS に負けないよう、インラインの !important で固める。見えない間は描画もクリックもさせない
  function hostStyle(visible) {
    return [
      'all: initial !important',
      'position: fixed !important',
      'inset: 0 !important',
      'width: 100vw !important',
      'height: 100vh !important',
      'margin: 0 !important',
      'padding: 0 !important',
      'border: 0 !important',
      'background: transparent !important',
      `z-index: ${Z_MAX} !important`,
      'display: block !important',
      `visibility: ${visible ? 'visible' : 'hidden'} !important`,
      `pointer-events: ${visible ? 'auto' : 'none'} !important`,
    ].join(';');
  }

  /** 先読みした一覧を見せる */
  function reveal(n) {
    if (!host || n !== nonce) return false;
    if (!revealed) {
      revealed = true;
      host.setAttribute('style', hostStyle(true));
      dlog('reveal');
    }
    return true;
  }

  function iframeHasFocus() {
    // iframe は closed shadow root の中なので、フォーカス中は activeElement が host になる
    return document.activeElement === host;
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') close('visibility-hidden');
  }

  function onMessage(msg) {
    if (!host || !msg || msg.nonce !== nonce) return;
    if (msg.type === 'overlay:ready') {
      dlog('overlay:ready 受信', { focusHost: iframeHasFocus() });
      // iframe が自分でフォーカスを取れていれば触らない（取り直すと一瞬 blur が起きるため）
      if (!iframeHasFocus()) iframe.focus();
    } else if (msg.type === 'overlay:close') {
      close('ui-requested');
    }
  }

  function open(url, n, { hidden = false } = {}) {
    dlog('open', { already: Boolean(host), hidden, url: location.href });
    // 前の回の一覧が残っていたら（先読みのまま片付け損ねたなど）、作り直す
    if (host && n !== nonce) close('replaced-by-next');
    if (host) {
      if (!hidden) {
        reveal(nonce);
        iframe.focus();
      }
      return true;
    }
    nonce = n;
    revealed = !hidden;
    prevFocus = document.activeElement;

    host = document.createElement('tab-switcher-overlay');
    host.setAttribute('style', hostStyle(!hidden));
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        .backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.28); }
        iframe {
          position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%);
          width: min(1000px, 92vw); height: min(680px, 86vh);
          border: 0; border-radius: 14px; background: transparent;
          box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35); color-scheme: normal;
        }
      </style>
      <div class="backdrop"></div>
      <iframe allow="" tabindex="-1"></iframe>`;
    iframe = root.querySelector('iframe');
    iframe.src = url;
    root.querySelector('.backdrop').addEventListener('mousedown', (e) => {
      e.preventDefault();
      close('backdrop-click');
    });

    // 動画の全画面表示などの top layer より上に出すため、使えれば popover で表示する
    (document.body || document.documentElement).appendChild(host);
    if (typeof host.showPopover === 'function') {
      host.setAttribute('popover', 'manual');
      try {
        host.showPopover();
        dlog('showPopover 成功');
      } catch (err) {
        /* 古いブラウザや既に表示中なら通常の fixed 表示のまま */
        dlog('showPopover 失敗', { error: String(err) });
      }
    }

    document.addEventListener('visibilitychange', onVisibility);
    return true;
  }

  function close(reason = 'unknown') {
    if (!host) return;
    dlog('close', { reason });
    document.removeEventListener('visibilitychange', onVisibility);
    host.remove();
    host = null;
    iframe = null;
    chrome.runtime.sendMessage({ type: 'switcherClosed', nonce }).catch(() => {});
    // 見せていない（先読みのまま片付けた）ならフォーカスは動いていないので戻さない
    if (revealed && document.visibilityState === 'visible' && prevFocus && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        /* 元の要素が消えていれば何もしない */
      }
    }
    prevFocus = null;
    revealed = false;
  }

  chrome.runtime.onMessage.addListener(onMessage);
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  globalThis.__tabSwitcherOverlay = { open, close, reveal, alive };
})();
