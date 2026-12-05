// スクリーンショット用: lib/thumb-store.js の代わり。IndexedDB の代わりに、架空のページの
// サムネイルをその場で描く（make.mjs がこのファイルで lib/thumb-store.js を置き換える）。

const PALETTES = [
  ['#1c7ed6', '#e7f5ff'],
  ['#f59f00', '#fff9db'],
  ['#2b8a3e', '#ebfbee'],
  ['#c92a2a', '#fff5f5'],
  ['#e8590c', '#fff4e6'],
  ['#343a40', '#f8f9fa'],
  ['#862e9c', '#f8f0fc'],
  ['#0b7285', '#e3fafc'],
];

function hash(s) {
  return [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
}

/** 架空のページを描く（ヘッダ・見出し・本文の行・画像の枠） */
async function draw(url) {
  const h = hash(url);
  const [accent, bg] = PALETTES[h % PALETTES.length];
  const c = new OffscreenCanvas(480, 300);
  const g = c.getContext('2d');
  g.fillStyle = bg;
  g.fillRect(0, 0, 480, 300);
  g.fillStyle = accent;
  g.fillRect(0, 0, 480, 40);
  g.fillStyle = 'rgba(255,255,255,0.85)';
  g.fillRect(20, 14, 70, 12);
  for (let i = 0; i < 3; i++) g.fillRect(300 + i * 54, 15, 40, 10);
  g.fillStyle = accent;
  g.globalAlpha = 0.8;
  g.fillRect(28, 64, 180 + (h % 160), 18);
  g.globalAlpha = 1;
  const layout = h % 3;
  g.fillStyle = 'rgba(0,0,0,0.16)';
  if (layout === 0) {
    for (let i = 0; i < 8; i++) g.fillRect(28, 100 + i * 22, 420 - ((h >> i) % 90), 9);
  } else if (layout === 1) {
    for (let col = 0; col < 3; col++) {
      g.fillStyle = accent;
      g.globalAlpha = 0.22;
      g.fillRect(28 + col * 146, 100, 130, 90);
      g.globalAlpha = 1;
      g.fillStyle = 'rgba(0,0,0,0.16)';
      g.fillRect(28 + col * 146, 202, 120, 9);
      g.fillRect(28 + col * 146, 220, 90, 9);
    }
  } else {
    g.fillStyle = accent;
    g.globalAlpha = 0.22;
    g.fillRect(28, 100, 200, 170);
    g.globalAlpha = 1;
    g.fillStyle = 'rgba(0,0,0,0.16)';
    for (let i = 0; i < 7; i++) g.fillRect(250, 104 + i * 24, 200 - ((h >> i) % 60), 9);
  }
  return c.convertToBlob({ type: 'image/png' });
}

export async function getThumb(key) {
  // 1 つはサムネイルなし（ファビコンで代わりに表示する様子も見せる）
  if (key.includes('tasks.example')) return null;
  return { key, url: key, blob: await draw(key), capturedAt: Date.now() };
}
export async function getThumbsByTabKey() {
  return [];
}
export async function putThumb() {}
export async function listMeta() {
  return [];
}
export async function deleteKeys() {}
export async function clearThumbs() {}
