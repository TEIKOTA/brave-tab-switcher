import { loadSettings, saveSettings } from '../lib/settings.js';
import { clearThumbs } from '../lib/thumb-store.js';
import { DEBUG_LOG_KEY, formatEntry } from '../lib/debug.js';

const $ = (id) => document.getElementById(id);
const status = (msg) => {
  $('status').textContent = msg;
  setTimeout(() => ($('status').textContent = ''), 2500);
};

async function init() {
  const s = await loadSettings();
  $('nativePanel').checked = s.nativePanel;
  $('confirmOnRelease').checked = s.confirmOnRelease;
  $('showDelayMs').value = s.showDelayMs;
  $('maxThumbnails').value = s.maxThumbnails;
  $('maxThumbnailMB').value = s.maxThumbnailMB;
  $('thumbnailWidth').value = s.thumbnailWidth;
  $('refreshIntervalMin').value = s.refreshIntervalMin;
  $('maxAutoCapturesPerMinute').value = s.maxAutoCapturesPerMinute;

  const commands = await chrome.commands.getAll();
  for (const c of commands) {
    const li = document.createElement('li');
    li.textContent = `${c.description || c.name}: ${c.shortcut || '（未設定）'}`;
    $('shortcuts').appendChild(li);
  }
}

$('save').addEventListener('click', async () => {
  const s = await saveSettings({
    nativePanel: $('nativePanel').checked,
    confirmOnRelease: $('confirmOnRelease').checked,
    showDelayMs: $('showDelayMs').value,
    maxThumbnails: $('maxThumbnails').value,
    maxThumbnailMB: $('maxThumbnailMB').value,
    thumbnailWidth: $('thumbnailWidth').value,
    refreshIntervalMin: $('refreshIntervalMin').value,
    maxAutoCapturesPerMinute: $('maxAutoCapturesPerMinute').value,
  });
  $('showDelayMs').value = s.showDelayMs;
  $('maxThumbnails').value = s.maxThumbnails;
  $('maxThumbnailMB').value = s.maxThumbnailMB;
  $('thumbnailWidth').value = s.thumbnailWidth;
  $('refreshIntervalMin').value = s.refreshIntervalMin;
  $('maxAutoCapturesPerMinute').value = s.maxAutoCapturesPerMinute;
  status('保存しました（上限は次の撮影時に適用されます）');
});

$('clear').addEventListener('click', async () => {
  await clearThumbs();
  await chrome.runtime.sendMessage({ type: 'native:clearPreviews' });
  status('サムネイルを削除しました');
});

$('openShortcuts').addEventListener('click', () => {
  // Brave でも chrome://extensions/shortcuts は brave://extensions/shortcuts に読み替えられる
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

init();

// --- 一時的なデバッグログ ---
async function showLog() {
  // service worker はログをメモリに溜めてからまとめて書くので、先に書き出させる
  await chrome.runtime.sendMessage({ type: 'debug:flush' }).catch(() => {});
  const { [DEBUG_LOG_KEY]: log = [] } = await chrome.storage.local.get(DEBUG_LOG_KEY);
  $('log').value = log.map(formatEntry).join('\n');
  $('log').scrollTop = $('log').scrollHeight;
}
$('logRefresh').addEventListener('click', showLog);
$('logCopy').addEventListener('click', async () => {
  await showLog();
  await navigator.clipboard.writeText($('log').value);
  status('ログをコピーしました');
});
$('logClear').addEventListener('click', async () => {
  await chrome.storage.local.remove(DEBUG_LOG_KEY);
  await showLog();
  status('ログを消去しました');
});
showLog();
