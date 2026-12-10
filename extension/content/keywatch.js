// 修飾キーの状態を見張る content script（manifest の content_scripts で全ページ・全フレームに常駐）。
//
// 目的: UI を出す前（表示の遅延中）や UI の読み込み中に、修飾キーが離されたか・Shift が押されたかを
// service worker に知らせる。ショートカット（⌥Q）自体はブラウザが受け取るのでページには届かないが、
// Option / Ctrl / Shift 単独の keydown / keyup はページ（フォーカスのあるフレーム）に届く。
//
// - 普段は何も送らない。service worker から kw:arm（合言葉つき）が来たときだけ送る。
// - 常駐しているので「ショートカットより前に押された修飾キー」も見えている。修飾キーが
//   「1 つも押されていない ⇄ どれか押されている」に変わった時刻（transitions）を記録しておき、
//   arm の返事で返す。service worker はショートカットを受けた時刻と突き合わせて、
//   「その回の押下がもう離されたか」を判断する（lib/keystate.js）。
//   arm が届いた時点の押下状態だけで判断すると、高速に繰り返したときに次の回の押下と取り違えるため。
// - 拡張を入れる前から開いていたタブには常駐していないので、service worker が必要なときに差し込む。
//   その場合は押下状態が分からない（held = null）ので、次の keyup を待つ。
// - 切り替え UI（拡張の iframe）にフォーカスが移ると、キーは UI 側が直接受け取る（ここには来ない）。

(() => {
  const existing = globalThis.__tabSwitcherKeywatch;
  if (existing && typeof existing.alive === 'function' && existing.alive()) return;

  const MODIFIERS = new Set(['Control', 'Alt', 'Meta']);
  /** ショートカットに使う修飾キー。押した瞬間に SW へ知らせ、一覧を見えないまま先読みさせる */
  const PRIME_KEYS = new Set(['Control', 'Alt']);
  /** lib/keystate.js の GLITCH_MS と合わせる（content script は ES module を読み込めないため） */
  const GLITCH_MS = 40;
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
  /** 修飾キーの押下状態が変わった時刻の記録 { down, t }（直近 TRANSITION_KEEP_MS の分だけ） */
  let transitions = [];
  const TRANSITION_KEEP_MS = 5000;
  const TRANSITION_MAX = 32;
  let armed = null; // 合言葉
  let armedAt = 0;
  let fromCtrl = false;
  /** 見張りを始めた・止めた時刻。この後 NOTE_WINDOW_MS の間は、修飾キーの変化を逐一 SW に知らせる */
  let lastArmActivity = 0;
  const NOTE_WINDOW_MS = 1500;
  /** 修飾キーが最後に押された時刻。blur で held と記録を消しても残す（「離した」を送るかの判断に使う） */
  let lastDownAt = 0;
  let lastLeftCtrlReleaseAt = 0;
  /** この押下で kw:prime を送った（離した・ほかのキーを押したら kw:unprime で取り消す） */
  let primeSent = false;

  const watchingCtrl = () => Boolean(armed && fromCtrl);
  const watchModifier = (key) => watchingCtrl() ? key === 'Control' : MODIFIERS.has(key);
  const anyHeld = (e) => e.ctrlKey || (!watchingCtrl() && (e.altKey || e.metaKey));
  const keyInfo = (e) => ({ key: e.key, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey, repeat: e.repeat, top: isTop });

  function send(type, data = {}) {
    if (!armed) return;
    try {
      chrome.runtime.sendMessage({ type, nonce: armed, ...data }).catch(() => {});
    } catch {
      armed = null; // 拡張が再読み込みされた
    }
  }

  function note(transition) {
    try {
      chrome.runtime.sendMessage({ type: 'kw:note', transition }).catch(() => {});
    } catch {
      /* 拡張が再読み込みされた */
    }
  }

  function sendRaw(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {
      /* 拡張が再読み込みされた */
    }
  }

  function unprime(reason) {
    if (!primeSent) return;
    primeSent = false;
    sendRaw({ type: 'kw:unprime', reason });
  }

  function stop(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  /** fresh = 修飾キーそのものの keydown（新しい押下）。記録上もう押されていても、新しい押下として残す
   *  （タブの切り替えの前後で状態が古いまま残っていても、次の押下を取りこぼさないため） */
  function setHeld(next, fresh = false) {
    const last = transitions[transitions.length - 1];
    if (!last || last.down !== next || (fresh && next)) {
      const now = Date.now();
      if (next) lastDownAt = now;
      transitions.push({ down: next, t: now });
      // 使っている最中と直後は、変化を SW にも知らせる。切り替えでこのタブが裏に回った後に届いた
      // 「離した」も、SW が次の回の判断に使えるようにするため（裏のタブにはもう問い合わせない）
      if (armed || now - lastArmActivity < NOTE_WINDOW_MS) note({ down: next, t: now });
      transitions = transitions.filter((tr) => now - tr.t < TRANSITION_KEEP_MS).slice(-TRANSITION_MAX);
    }
    held = next;
  }

  function onKeyDown(e) {
    // Ctrl の回では解放通知（Cmd+Shift+9）で押下状態を作り直さない。
    if (watchingCtrl() && MODIFIERS.has(e.key) && !watchModifier(e.key)) return;
    const modifier = watchModifier(e.key);
    setHeld(anyHeld(e) || modifier, modifier && !e.repeat);
    if (!armed) {
      if (PRIME_KEYS.has(e.key) && !e.repeat && !primeSent) {
        // ⌃ / ⌥ を押した → ショートカット（⌃Q など）が来るかもしれないので、SW に一覧を先読みさせる
        primeSent = true;
        sendRaw({ type: 'kw:prime', t: lastDownAt });
      } else if (!MODIFIERS.has(e.key) && e.key !== 'Shift') {
        // ページにキーが届いた = ショートカットではない（⌃A など）
        unprime('other-key');
      }
      return;
    }
    dlog('keydown', keyInfo(e));
    if (modifier) {
      send('kw:modDown');
    } else if (e.key === 'Shift') {
      if (!watchingCtrl() || e.ctrlKey) send('kw:shiftDown', { repeat: e.repeat, modifierHeld: e.ctrlKey || e.altKey });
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
    if (watchingCtrl() && MODIFIERS.has(e.key) && !watchModifier(e.key)) return;
    // keyup では離したキー自身のフラグはもう落ちている
    setHeld(anyHeld(e));
    if (e.key === 'Control' && e.code === 'ControlLeft' && !held) lastLeftCtrlReleaseAt = Date.now();
    if (!held) unprime('released');
    if (!armed) return;
    dlog('keyup', keyInfo(e));
    if (e.key === 'Shift') send('kw:shiftUp');
    else if (watchModifier(e.key) && !held) {
      // Karabiner の付け替えなどで一瞬だけ離れたように見える場合があるので、
      // GLITCH_MS（lib/keystate.js と同じ値）待ってもまだ離されていれば知らせる
      // 待っている間に一覧 UI がフォーカスを取ると blur で held が消える（null になる）ので、
      // held ではなく「離した後に押し直されたか」で判断する（held で見ると「離した」を送り損ね、一覧が残る）
      const releasedAt = Date.now();
      const pressedAtRelease = lastDownAt; // どの押下の「離した」か（0 = 押し始めを見ていない）
      const nonce = armed;
      setTimeout(() => {
        if (armed !== nonce) return;
        if (lastDownAt <= releasedAt) send('kw:release', { releasedAt, pressedAt: pressedAtRelease });
        else dlog('release: 一瞬で押し直されたので送らない');
      }, GLITCH_MS);
    }
  }

  function onMessage(msg, _sender, sendResponse) {
    if (msg?.type === 'kw:ctrlRelease' && msg.nonce === armed && fromCtrl && document.hasFocus()) {
      if (held === false && lastDownAt <= lastLeftCtrlReleaseAt) {
        sendResponse({ releasedAt: lastLeftCtrlReleaseAt });
      }
      return false;
    }
    if (msg?.type === 'kw:arm') {
      armed = msg.nonce;
      fromCtrl = Boolean(msg.fromCtrl);
      armedAt = Date.now();
      lastArmActivity = armedAt;
      const focused = document.hasFocus();
      // 「もう離されたか」は service worker がショートカットの時刻と突き合わせて決める（ここでは送らない）
      const reply = () => ({ present: true, focused, held, transitions, at: Date.now(), top: isTop });
      if (focused) {
        dlog('arm', { held, top: isTop, transitions: transitions.map((tr) => `${tr.down ? 'down' : 'up'}@${tr.t - msg.commandAt}`), url: isTop ? location.href : undefined });
        sendResponse(reply());
        return false;
      }
      if (isTop) {
        // フォーカスのあるフレームの返事を優先させるため、トップは少し遅れて返す
        // （どのフレームにもフォーカスが無い＝アドレスバーなどにある場合は、トップの記録で判断する）
        setTimeout(() => sendResponse(reply()), 40);
        return true;
      }
      return false;
    }
    if (msg?.type === 'kw:disarm' && (!msg.nonce || msg.nonce === armed)) {
      if (armed) dlog('disarm', { afterMs: Date.now() - armedAt, top: isTop });
      if (armed) lastArmActivity = Date.now();
      armed = null;
    }
    return false;
  }

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  // 別のアプリやタブに移った間のキー操作は見えないので、状態を「不明」に戻す
  window.addEventListener('blur', () => {
    unprime('blur');
    held = null;
    lastLeftCtrlReleaseAt = 0;
    transitions = [];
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
