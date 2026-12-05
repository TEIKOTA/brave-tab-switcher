// 通常のページに切り替え UI を中央に重ねる content script。
// background.js が chrome.scripting.executeScript でその都度差し込む（常駐はしない）。
//
// - 中身は拡張ページ popup/popup.html?mode=overlay を iframe で表示する。
//   拡張オリジンの iframe はストレージ分割の対象外なので、IndexedDB のサムネイルをそのまま読める。
// - iframe とのやり取りは chrome.runtime / chrome.tabs のメッセージで行う
//   （window.postMessage だとページ側のスクリプトにも見えてしまうため）。
// - iframe が読み込まれてフォーカスを得るまでの間はページ側でキーを拾い、
//   「修飾キーを離した」「Tab」「Enter」を溜めておいて読み込み後に渡す。
//   これで、素早く押して離した場合も AltTab と同じく直前のタブへ切り替わる。

(() => {
  if (globalThis.__tabSwitcherOverlay) return;

  const MODIFIERS = new Set(['Control', 'Alt', 'Meta']);
  const Z_MAX = '2147483647';

  let host = null;
  let iframe = null;
  let nonce = null;
  let ready = false;
  let queue = [];
  let prevFocus = null;

  function send(msg) {
    const full = { ...msg, type: 'overlay:key', nonce };
    if (ready) chrome.runtime.sendMessage(full).catch(() => {});
    else queue.push(full);
  }

  function iframeHasFocus() {
    // iframe は closed shadow root の中なので、フォーカス中は activeElement が host になる
    return document.activeElement === host;
  }

  function stop(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKeyDown(e) {
    if (!host || iframeHasFocus()) return;
    if (MODIFIERS.has(e.key)) {
      // 修飾キーが押し直された → 溜めていた「離した」は取り消す（Karabiner の一瞬の離し対策）
      queue = queue.filter((m) => m.action !== 'release');
      return;
    }
    if (e.key === 'Escape') {
      stop(e);
      close();
    } else if (e.key === 'Tab') {
      // ⌥Q 自体はブラウザのショートカットとして background.js 側に届くので、ここでは数えない（二重送り防止）
      stop(e);
      send({ action: 'cycle', delta: e.shiftKey ? -1 : 1 });
    } else if (e.key === 'Enter') {
      stop(e);
      send({ action: 'confirm' });
    }
  }

  function onKeyUp(e) {
    if (!host || iframeHasFocus()) return;
    if (MODIFIERS.has(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      send({ action: 'release' });
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') close();
  }

  function onMessage(msg) {
    if (!host || !msg || msg.nonce !== nonce) return;
    if (msg.type === 'overlay:ready') {
      ready = true;
      iframe.focus();
      const pending = queue;
      queue = [];
      for (const m of pending) chrome.runtime.sendMessage(m).catch(() => {});
    } else if (msg.type === 'overlay:close') {
      close();
    }
  }

  function open(url, n) {
    if (host) {
      iframe.focus();
      return true;
    }
    nonce = n;
    ready = false;
    queue = [];
    prevFocus = document.activeElement;

    host = document.createElement('tab-switcher-overlay');
    // ページ側の CSS に負けないよう、インラインの !important で固める
    host.setAttribute(
      'style',
      [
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
      ].join(';'),
    );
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
      close();
    });

    // 動画の全画面表示などの top layer より上に出すため、使えれば popover で表示する
    (document.body || document.documentElement).appendChild(host);
    if (typeof host.showPopover === 'function') {
      host.setAttribute('popover', 'manual');
      try {
        host.showPopover();
      } catch {
        /* 古いブラウザや既に表示中なら通常の fixed 表示のまま */
      }
    }

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('visibilitychange', onVisibility);
    return true;
  }

  function close() {
    if (!host) return;
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    document.removeEventListener('visibilitychange', onVisibility);
    host.remove();
    host = null;
    iframe = null;
    ready = false;
    queue = [];
    chrome.runtime.sendMessage({ type: 'switcherClosed', nonce }).catch(() => {});
    if (document.visibilityState === 'visible' && prevFocus && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        /* 元の要素が消えていれば何もしない */
      }
    }
    prevFocus = null;
  }

  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.__tabSwitcherOverlay = { open, close };
})();
