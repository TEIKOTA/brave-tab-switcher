import { loadSettings, saveSettings } from '../lib/settings.js';
import { clearThumbs } from '../lib/thumb-store.js';

const $ = (id) => document.getElementById(id);
const status = (msg) => {
  $('status').textContent = msg;
  setTimeout(() => ($('status').textContent = ''), 2500);
};

async function init() {
  const s = await loadSettings();
  $('confirmOnRelease').checked = s.confirmOnRelease;
  $('scope').value = s.scope;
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
    confirmOnRelease: $('confirmOnRelease').checked,
    scope: $('scope').value,
    maxThumbnails: $('maxThumbnails').value,
    maxThumbnailMB: $('maxThumbnailMB').value,
    thumbnailWidth: $('thumbnailWidth').value,
    refreshIntervalMin: $('refreshIntervalMin').value,
    maxAutoCapturesPerMinute: $('maxAutoCapturesPerMinute').value,
  });
  $('maxThumbnails').value = s.maxThumbnails;
  $('maxThumbnailMB').value = s.maxThumbnailMB;
  $('thumbnailWidth').value = s.thumbnailWidth;
  $('refreshIntervalMin').value = s.refreshIntervalMin;
  $('maxAutoCapturesPerMinute').value = s.maxAutoCapturesPerMinute;
  status('保存しました（上限は次の撮影時に適用されます）');
});

$('clear').addEventListener('click', async () => {
  await clearThumbs();
  status('サムネイルを削除しました');
});

$('openShortcuts').addEventListener('click', () => {
  // Brave でも chrome://extensions/shortcuts は brave://extensions/shortcuts に読み替えられる
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

init();
