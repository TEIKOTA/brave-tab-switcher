// スクリーンショット用: popup.js が使う chrome.* API の代わり（make.mjs が popup.html に差し込む）。
// タブはすべて架空（example ドメイン）。個人情報は含めない。
(() => {
  const TABS = [
    { title: 'Example Domain', url: 'https://example.com/' },
    { title: '今日の天気 — Weather Example', url: 'https://weather.example/tokyo' },
    { title: 'Getting Started · Example Docs', url: 'https://docs.example.org/start' },
    { title: '受信トレイ (3) — Example Mail', url: 'https://mail.example.net/inbox' },
    { title: '簡単カレーの作り方 | Recipe Example', url: 'https://recipes.example/curry' },
    { title: 'Example News — Technology', url: 'https://news.example.com/tech' },
    { title: 'Lo-fi beats to relax — Example Video', url: 'https://video.example/watch' },
    { title: 'Project board · Example Tasks', url: 'https://tasks.example.org/board' },
  ].map((t, i) => ({ id: i + 1, windowId: 1, discarded: false, ...t }));

  const data = {
    sessionId: 'demo',
    settings: { confirmOnRelease: true, showDelayMs: 100 },
    reverse: false,
    extra: 0,
    released: false,
    cancelled: false,
    confirmOnLoad: false,
    hostTabId: 1,
    phase: 'showing',
    tabs: TABS,
  };

  globalThis.chrome = {
    runtime: {
      id: 'demo',
      getURL: (p) => `${location.origin}/${p.replace(/^\//, '')}`,
      sendMessage: async (msg) => (msg?.type === 'getSwitcherData' ? structuredClone(data) : { ok: true }),
      onMessage: { addListener() {} },
    },
    tabs: {
      // overlay.js への依頼。大きさ合わせ（overlay:resize）だけを親のページに伝える
      sendMessage: async (_tabId, msg) => {
        if (msg?.type === 'overlay:resize') parent.postMessage({ resize: [msg.width, msg.height] }, '*');
        return { ok: true };
      },
    },
  };
})();
