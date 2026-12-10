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
      'user-select: none !important', // ページを全選択しても iframe に選択色を重ねない
      `z-index: ${Z_MAX} !important`,
      'display: grid !important',
      'grid-template: minmax(0, 1fr) / minmax(0, 1fr) !important',
      'place-items: center !important',
      `visibility: ${visible ? 'visible' : 'hidden'} !important`,
      `pointer-events: ${visible ? 'auto' : 'none'} !important`,
    ].join(';');
  }

  // ピンチ拡大中は、レイアウト全体より実際に見える範囲が小さく、原点も移動する。
  function fitToVisualViewport() {
    const viewport = window.visualViewport;
    if (!host || !viewport) return;
    const shifted = viewport.scale !== 1 || viewport.offsetLeft !== 0 || viewport.offsetTop !== 0;
    host.style.setProperty('inset', shifted ? `${viewport.offsetTop}px auto auto ${viewport.offsetLeft}px` : '0', 'important');
    host.style.setProperty('width', shifted ? `${viewport.width}px` : '100vw', 'important');
    host.style.setProperty('height', shifted ? `${viewport.height}px` : '100vh', 'important');
  }

  /** 先読みした一覧を見せる */
  function reveal(n) {
    if (!host || n !== nonce) return false;
    if (!revealed) {
      revealed = true;
      host.setAttribute('style', hostStyle(true));
      showOnTop();
      fitToVisualViewport();
      dlog('reveal');
    }
    return true;
  }

  // 動画の全画面表示などの top layer より上に出すため、使えれば popover で表示する。
  // 見えない先読みの間は top layer に入れない（ページ側の popover や全画面表示に影響させないため）
  function showOnTop() {
    if (typeof host.showPopover !== 'function') return;
    host.setAttribute('popover', 'manual');
    try {
      host.showPopover();
    } catch (err) {
      /* 古いブラウザや既に表示中なら通常の fixed 表示のまま */
      dlog('showPopover 失敗', { error: String(err) });
    }
  }

  function iframeHasFocus() {
    // iframe は closed shadow root の中なので、フォーカス中は activeElement が host になる
    return document.activeElement === host;
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') close('visibility-hidden');
  }

  function onMessage(msg, _sender, sendResponse) {
    if (msg?.type === 'overlay:reveal') {
      sendResponse({ ok: reveal(msg.nonce) });
      return false;
    }
    if (!host || !msg || msg.nonce !== nonce) return false;
    if (msg.type === 'overlay:ready') {
      dlog('overlay:ready 受信', { focusHost: iframeHasFocus() });
      // iframe が自分でフォーカスを取れていれば触らない（取り直すと一瞬 blur が起きるため）
      if (!iframeHasFocus()) iframe.focus();
    } else if (msg.type === 'overlay:close') {
      close('ui-requested');
    } else if (msg.type === 'overlay:resize') {
      const w = Number(msg.width);
      const h = Number(msg.height);
      if (w > 0 && h > 0) {
        iframe.style.setProperty('width', `${Math.ceil(w)}px`);
        iframe.style.setProperty('height', `${Math.ceil(h)}px`);
        iframe.classList.add('sized');
      }
      sendResponse({ ok: true });
    }
    return false;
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
        /* ページは暗くしない（AltTab と同じ）。背景のクリックで閉じるためだけに全面を覆う */
        .backdrop { position: absolute; inset: 0; background: transparent; }
        /* 最初は最大の大きさで差し込み、一覧が中身に合わせて縮めてくる（overlay:resize）。
           縮めるまでは透明なので見えない。後ろのページをぼかして、半透明のパネルにする */
        iframe {
          position: relative;
          width: min(1400px, 94%); height: min(860px, 88%);
          max-width: 94%; max-height: 88%;
          border: 0; border-radius: 16px; background: transparent;
          color-scheme: light dark;
        }
        iframe.sized {
          box-shadow: 0 24px 70px rgba(0, 0, 0, 0.35), 0 0 0 0.5px rgba(0, 0, 0, 0.3);
          -webkit-backdrop-filter: blur(30px) saturate(1.6);
          backdrop-filter: blur(30px) saturate(1.6);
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

    (document.body || document.documentElement).appendChild(host);
    if (!hidden) showOnTop();
    fitToVisualViewport();
    window.visualViewport?.addEventListener('resize', fitToVisualViewport);
    window.visualViewport?.addEventListener('scroll', fitToVisualViewport);

    document.addEventListener('visibilitychange', onVisibility);
    return true;
  }

  function close(reason = 'unknown') {
    if (!host) return;
    dlog('close', { reason });
    document.removeEventListener('visibilitychange', onVisibility);
    window.visualViewport?.removeEventListener('resize', fitToVisualViewport);
    window.visualViewport?.removeEventListener('scroll', fitToVisualViewport);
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
