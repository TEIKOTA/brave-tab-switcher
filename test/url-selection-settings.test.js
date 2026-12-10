import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripHash, safeOrigin, displayHost, isCapturableUrl, isInjectableUrl } from '../extension/lib/url.js';
import {
  cycle,
  initialIndex,
  gridMove,
  isReleaseToConfirm,
  isDuplicateCycle,
} from '../extension/lib/selection.js';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../extension/lib/settings.js';

test('stripHash / safeOrigin / displayHost', () => {
  assert.equal(stripHash('https://a.com/p?q=1#frag'), 'https://a.com/p?q=1');
  assert.equal(stripHash('not a url'), 'not a url');
  assert.equal(stripHash(''), '');
  assert.equal(safeOrigin('https://a.com:8080/x'), 'https://a.com:8080');
  assert.equal(safeOrigin('???'), '');
  assert.equal(displayHost('https://www.example.com/x'), 'www.example.com');
  assert.equal(displayHost('brave://settings'), 'settings');
});

test('isCapturableUrl: 内部ページ・拡張・Web ストアは撮らない', () => {
  for (const u of ['https://example.com/', 'http://localhost:3000/', 'file:///tmp/a.html']) {
    assert.equal(isCapturableUrl(u), true, u);
  }
  for (const u of [
    'brave://newtab/',
    'chrome://settings/',
    'chrome-extension://abc/popup.html',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com/',
    'about:blank',
    'https://chromewebstore.google.com/detail/x',
    'https://chrome.google.com/webstore/detail/x',
    '',
    undefined,
  ]) {
    assert.equal(isCapturableUrl(u), false, String(u));
  }
  assert.equal(isCapturableUrl('https://chrome.google.com/other'), true);
});

test('isCapturableUrl: 起動直後（activeTab あり）は brave:// / chrome:// も撮る。Web ストア・拡張ページは不可', () => {
  const opt = { withActiveTab: true };
  assert.equal(isCapturableUrl('brave://newtab/', opt), true);
  assert.equal(isCapturableUrl('chrome://settings/', opt), true);
  assert.equal(isCapturableUrl('https://example.com/', opt), true);
  assert.equal(isCapturableUrl('chrome-extension://abc/x.html', opt), false);
  assert.equal(isCapturableUrl('https://chromewebstore.google.com/detail/x', opt), false);
});

test('isInjectableUrl: オーバーレイを出せるのは通常のページだけ', () => {
  assert.equal(isInjectableUrl('https://example.com/'), true);
  assert.equal(isInjectableUrl('file:///tmp/a.html'), true);
  for (const u of ['brave://newtab/', 'chrome://settings/', 'about:blank', 'chrome-extension://a/b', 'https://chromewebstore.google.com/', '']) {
    assert.equal(isInjectableUrl(u), false, u);
  }
});

test('cycle: 両方向に循環する', () => {
  assert.equal(cycle(0, 3, 1), 1);
  assert.equal(cycle(2, 3, 1), 0);
  assert.equal(cycle(0, 3, -1), 2);
  assert.equal(cycle(0, 0, 1), -1);
});

test('initialIndex: 順方向は 2 番目（直前のタブ）、逆方向は末尾', () => {
  assert.equal(initialIndex(5), 1);
  assert.equal(initialIndex(5, true), 4);
  assert.equal(initialIndex(1), 0);
  assert.equal(initialIndex(0), 0);
});

test('gridMove: 4 列グリッドでの移動と端の扱い', () => {
  // 0 1 2 3
  // 4 5 6
  assert.equal(gridMove(1, 7, 4, 'down'), 5);
  assert.equal(gridMove(3, 7, 4, 'down'), 3, '下に無ければ動かない');
  assert.equal(gridMove(5, 7, 4, 'up'), 1);
  assert.equal(gridMove(1, 7, 4, 'up'), 1);
  assert.equal(gridMove(3, 7, 4, 'right'), 4, '左右は行をまたぐ');
  assert.equal(gridMove(6, 7, 4, 'right'), 6);
  assert.equal(gridMove(0, 7, 4, 'left'), 0);
});

test('isReleaseToConfirm: 修飾キーを全部離したときだけ true', () => {
  assert.equal(isReleaseToConfirm({ key: 'Alt', altKey: false, ctrlKey: false, metaKey: false }), true);
  assert.equal(isReleaseToConfirm({ key: 'Control', altKey: false, ctrlKey: false, metaKey: false }), true);
  // Karabiner で Option だけ離れて Ctrl はまだ押されている
  assert.equal(isReleaseToConfirm({ key: 'Alt', altKey: false, ctrlKey: true, metaKey: false }), false);
  // Shift を離しただけでは確定しない
  assert.equal(isReleaseToConfirm({ key: 'Shift', altKey: true, ctrlKey: false, metaKey: false }), false);
  assert.equal(isReleaseToConfirm({ key: 'q', altKey: false, ctrlKey: false, metaKey: false }), false);
});

test('isDuplicateCycle: 別経路から短時間に来た同じ打鍵だけ重複とみなす', () => {
  assert.equal(isDuplicateCycle(null, 'key', 0), false);
  assert.equal(isDuplicateCycle({ source: 'command', at: 100 }, 'key', 200), true);
  assert.equal(isDuplicateCycle({ source: 'command', at: 100 }, 'key', 300), false);
  assert.equal(isDuplicateCycle({ source: 'key', at: 100 }, 'key', 110), false, '同じ経路の連打は通す');
});

test('sanitizeSettings: 既定値の補完と範囲の丸め', () => {
  assert.deepEqual(sanitizeSettings(undefined), { ...DEFAULT_SETTINGS });
  const s = sanitizeSettings({ confirmOnRelease: false, scope: 'all', maxThumbnails: '99999', maxThumbnailMB: 'x', thumbnailWidth: 10 });
  assert.equal(s.confirmOnRelease, false);
  assert.equal(Object.hasOwn(s, 'scope'), false, '以前の全ウィンドウ設定は引き継がない');
  assert.equal(s.maxThumbnails, 5000);
  assert.equal(s.maxThumbnailMB, DEFAULT_SETTINGS.maxThumbnailMB);
  assert.equal(s.thumbnailWidth, 160);
  assert.equal(sanitizeSettings({ refreshIntervalMin: 0 }).refreshIntervalMin, 0, '0 = 定期更新オフを保つ');
  assert.equal(sanitizeSettings({ refreshIntervalMin: 999 }).refreshIntervalMin, 60);
  assert.equal(sanitizeSettings({ maxAutoCapturesPerMinute: 0 }).maxAutoCapturesPerMinute, 1);
  assert.equal(DEFAULT_SETTINGS.showDelayMs, 100); // AltTab の既定値（windowDisplayDelay = 100）に合わせた
  assert.equal(sanitizeSettings({ showDelayMs: 0 }).showDelayMs, 0, '0 = 遅延なし');
  assert.equal(sanitizeSettings({ showDelayMs: 99999 }).showDelayMs, 3000);
  assert.equal(sanitizeSettings({ showDelayMs: "x" }).showDelayMs, 100);
});
