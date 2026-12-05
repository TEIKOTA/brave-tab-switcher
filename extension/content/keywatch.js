// 修飾キーの状態を見張る content script（manifest の content_scripts で全ページ・全フレームに常駐）。
//
// 目的: UI を出す前（表示の遅延中）や UI の読み込み中に、修飾キーが離されたか・Shift が押されたかを
// service worker に知らせる。ショートカット（⌥Q）自体はブラウザが受け取るのでページには届かないが、
// Option / Ctrl / Shift 単独の keydown / keyup はページ（フォーカスのあるフレーム）に届く。
//
// - 普段は何も送らない。service worker から kw:arm（合言葉つき）が来たときだけ送る。
// - 常駐しているので「ショートカットより前に押された修飾キー」も見えており、
//   arm された時点ですでに離されていれば、その場で「離した」と知らせられる。
// - 拡張を入れる前から開いていたタブには常駐していないので、service worker が必要なときに差し込む。
//   その場合は押下状態が分からない（held = null）ので、次の keyup を待つ。
// - 切り替え UI（拡張の iframe）にフォーカスが移ると、キーは UI 側が直接受け取る（ここには来ない）。

(() => {
  const existing = globalThis.__tabSwitcherKeywatch;
  if (existing && typeof existing.alive === 'function' && existing.alive()) return;

  const MODIFIERS = new Set(['Control', 'Alt', 'Meta']);
  const isTop = window === window.top;

  // 一時的なデバッグログ（lib/debug.js の DEBUG と合わせて切り替える）
  const DEBUG = true;
  const dlog = (event, data) => {
    if (!DEBUG) return;
    console.log(`[tab-switcher:kw] ${event}`, data ?? '');
    try {
      chrome.runtime.sendMessage({ type: 'debug:log', entry: { t: Date.now(), ctx: 'kw', event, data } }).catch(() => {});
    } catch {
      /* 拡張が再読み込みされた後など */
    }
  };

  /** null = まだキーイベントを見ていないので分からない */
  let held = null;
  let armed = null; // 合言葉
  let armedAt = 0;

  const anyHeld = (e) => e.ctrlKey || e.altKey || e.metaKey;
  const keyInfo = (e) => ({ key: e.key, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey, repeat: e.repeat, top: isTop });

  function send(type, data = {}) {
    if (!armed) return;
    try {
      chrome.runtime.sendMessage({ type, nonce: armed, ...data }).catch(() => {});
    } catch {
      armed = null; // 拡張が再読み込みされた
    }
  }

  function stop(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKeyDown(e) {
    held = anyHeld(e) || MODIFIERS.has(e.key);
    if (!armed) return;
    dlog('keydown', keyInfo(e));
    if (MODIFIERS.has(e.key)) {
      send('kw:modDown');
    } else if (e.key === 'Shift') {
      send('kw:shiftDown', { repeat: e.repeat });
    } else if (e.key === 'Tab') {
      stop(e);
      send('kw:tab', { delta: e.shiftKey ? -1 : 1 });
    } else if (e.key === 'Enter') {
      stop(e);
      send('kw:enter');
    } else if (e.key === 'Escape') {
      stop(e);
      send('kw:escape');
    }
  }

  function onKeyUp(e) {
    // keyup では離したキー自身のフラグはもう落ちている
    held = anyHeld(e);
    if (!armed) return;
    dlog('keyup', keyInfo(e));
    if (e.key === 'Shift') send('kw:shiftUp');
    else if (MODIFIERS.has(e.key) && !held) send('kw:release');
  }

  function onMessage(msg, _sender, sendResponse) {
    if (msg?.type === 'kw:arm') {
      armed = msg.nonce;
      armedAt = Date.now();
      const focused = document.hasFocus();
      if (focused) {
        dlog('arm', { held, top: isTop, url: isTop ? location.href : undefined });
        // ショートカットの処理を待つ間にもう離されていた
        if (held === false) send('kw:release', { early: true });
        sendResponse({ present: true, focused: true, held });
        return false;
      }
      if (isTop) {
        // フォーカスのあるフレームの返事を優先させるため、トップは少し遅れて「いる」とだけ返す
        setTimeout(() => sendResponse({ present: true, focused: false, held }), 40);
        return true;
      }
      return false;
    }
    if (msg?.type === 'kw:disarm' && (!msg.nonce || msg.nonce === armed)) {
      if (armed) dlog('disarm', { afterMs: Date.now() - armedAt, top: isTop });
      armed = null;
    }
    return false;
  }

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  // 別のアプリやタブに移った間のキー操作は見えないので、状態を「不明」に戻す
  window.addEventListener('blur', () => {
    held = null;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') armed = null;
  });
  chrome.runtime.onMessage.addListener(onMessage);

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  globalThis.__tabSwitcherKeywatch = { alive };
})();
