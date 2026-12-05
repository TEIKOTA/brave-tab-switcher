// README 用のスクリーンショットを作る（個人情報が写らないよう、架空のタブだけで描く）。
//
//   node scripts/screenshot/make.mjs        → docs/screenshot-light.png, docs/screenshot-dark.png
//   CHROME=/path/to/chrome node scripts/screenshot/make.mjs
//
// 本物の popup/popup.html・popup.css・popup.js をそのまま使い、chrome.* API とサムネイル置き場
// （lib/thumb-store.js）だけを差し替える。後ろのページとオーバーレイの枠は、content/overlay.js の
// shadow DOM の中身（スタイル）をそのまま抜き出して使う（見た目を変えたら撮り直すだけで追従する）。
// ヘッドレスの Chrome（または Brave）で撮る。ネットワークには出ない（ファビコンもここで作る）。

import { createServer } from 'node:http';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXT = join(ROOT, 'extension');
const HERE = join(ROOT, 'scripts', 'screenshot');
const OUT = join(ROOT, 'docs');

const CHROMES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const chrome = CHROMES.find((p) => existsSync(p));
if (!chrome) throw new Error('Chrome / Brave が見つからない（CHROME=... で指定）');

// --- 組み立て ---------------------------------------------------------------
const build = mkdtempSync(join(tmpdir(), 'tab-switcher-shot-'));
cpSync(join(EXT, 'popup'), join(build, 'popup'), { recursive: true });
cpSync(join(EXT, 'lib'), join(build, 'lib'), { recursive: true });
cpSync(join(HERE, 'fake-thumb-store.js'), join(build, 'lib', 'thumb-store.js'));
cpSync(join(HERE, 'fake-chrome.js'), join(build, 'popup', 'fake-chrome.js'));
const popupHtml = readFileSync(join(build, 'popup', 'popup.html'), 'utf8').replace(
  '<script type="module" src="popup.js"></script>',
  '<script src="fake-chrome.js"></script>\n    <script type="module" src="popup.js"></script>',
);
writeFileSync(join(build, 'popup', 'popup.html'), popupHtml);

// overlay.js が shadow root に入れる中身（<style> と backdrop と iframe）をそのまま使う
const overlaySrc = readFileSync(join(EXT, 'content', 'overlay.js'), 'utf8');
const shadow = overlaySrc.match(/root\.innerHTML = `([\s\S]*?)`;/)?.[1];
if (!shadow) throw new Error('overlay.js から shadow DOM の中身を取り出せない');
writeFileSync(
  join(build, 'index.html'),
  readFileSync(join(HERE, 'page.html'), 'utf8').replace('/*SHADOW*/', JSON.stringify(shadow)),
);

// --- 配信（ファビコンは拡張の /_favicon/ の代わりにここで作る） ---------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const FAV_COLORS = ['#e8590c', '#1971c2', '#2f9e44', '#c2255c', '#6741d9', '#0c8599', '#f08c00', '#495057'];
function favicon(pageUrl) {
  let host = 'x';
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./, '');
  } catch {}
  const color = FAV_COLORS[[...host].reduce((a, c) => a + c.charCodeAt(0), 0) % FAV_COLORS.length];
  const letter = host[0].toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="8" fill="${color}"/><text x="16" y="22" font-family="-apple-system,Helvetica,sans-serif" font-size="18" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`;
}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/_favicon/') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    return res.end(favicon(url.searchParams.get('pageUrl')));
  }
  const file = join(build, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname));
  if (!file.startsWith(build) || !existsSync(file)) {
    res.writeHead(404);
    return res.end();
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

// --- 撮影 -----------------------------------------------------------------
function shoot(scheme, file) {
  const profile = join(build, `profile-${scheme}`);
  const args = [
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain', // これが無いと macOS でキーチェーンの確認待ちのまま止まる
    '--password-store=basic',
    '--disable-extensions',
    '--hide-scrollbars',
    `--user-data-dir=${profile}`,
    '--window-size=1280,760',
    '--force-device-scale-factor=2',
    `--blink-settings=preferredColorScheme=${scheme === 'dark' ? 0 : 1}`,
    '--virtual-time-budget=4000', // 一覧の読み込みとサムネイルの生成を待つ
    `--screenshot=${file}`,
    `${base}?scheme=${scheme}`,
  ];
  return new Promise((resolve, reject) => {
    const p = spawn(chrome, args, { stdio: 'ignore' });
    const timer = setTimeout(() => p.kill('SIGKILL'), 60_000);
    p.on('exit', () => {
      clearTimeout(timer);
      existsSync(file) ? resolve() : reject(new Error(`撮れなかった: ${file}`));
    });
  });
}

mkdirSync(OUT, { recursive: true });
try {
  for (const scheme of ['light', 'dark']) {
    const file = join(OUT, `screenshot-${scheme}.png`);
    rmSync(file, { force: true });
    await shoot(scheme, file);
    console.log(`→ ${file}`);
  }
} finally {
  server.close();
  rmSync(build, { recursive: true, force: true });
}
