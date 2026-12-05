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
  // 拡張を再読み込みした後も古い版がページに残っていることがある。生きていなければ新しい版で置き換える
  const existing = globalThis.__tabSwitcherOverlay;
  if (existing && typeof existing.alive === 'function' && existing.alive()) return;
  try {
    existing?.close?.('replaced-by-new-version');
  } catch {
    /* 古い版の後始末に失敗しても続ける */
  }

  const MODIFIERS = new Set(['Control', 'Alt', 'Meta']);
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
  const keyInfo = (e) => ({ key: e.key, code: e.code, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey, focusHost: iframeHasFocus(), ready });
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
    if (host) dlog('keydown', keyInfo(e));
    if (!host || iframeHasFocus()) return;
    if (MODIFIERS.has(e.key)) {
      // 修飾キーが押し直された → 溜めていた「離した」は取り消す（Karabiner の一瞬の離し対策）
      queue = queue.filter((m) => m.action !== 'release');
      return;
    }
    if (e.key === 'Escape') {
      stop(e);
      close('escape');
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
    if (host) dlog('keyup', keyInfo(e));
    if (!host || iframeHasFocus()) return;
    if (MODIFIERS.has(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      dlog('release を送る/溜める', { ready, queued: queue.length });
      send({ action: 'release' });
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') close('visibility-hidden');
  }

  function onMessage(msg) {
    if (!host || !msg || msg.nonce !== nonce) return;
    if (msg.type === 'overlay:ready') {
      dlog('overlay:ready 受信', { queued: queue.map((m) => m.action) });
      ready = true;
      // iframe が自分でフォーカスを取れていれば触らない（取り直すと一瞬 blur が起きるため）
      if (!iframeHasFocus()) iframe.focus();
      const pending = queue;
      queue = [];
      for (const m of pending) chrome.runtime.sendMessage(m).catch(() => {});
    } else if (msg.type === 'overlay:close') {
      close('ui-requested');
    }
  }

  function open(url, n) {
    dlog('open', { already: Boolean(host), url: location.href });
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

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('visibilitychange', onVisibility);
    return true;
  }

  function close(reason = 'unknown') {
    if (!host) return;
    dlog('close', { reason });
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
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  globalThis.__tabSwitcherOverlay = { open, close, alive };
})();
