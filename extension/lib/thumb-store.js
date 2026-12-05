// サムネイルの IndexedDB 保存（service worker とポップアップの両方から使う）
//
// レコード: { key, url, tabKey, blob, size, width, height, capturedAt }
//   key    … #hash を除いた URL（同じページを開いたタブ同士で共有する）
//   tabKey … "<ブラウザセッションID>:<tabId>"。タブ ID は再起動で振り直されるので
//            セッション ID と組にして、別セッションの同じ番号と取り違えないようにする

const DB_NAME = 'tab-switcher';
const DB_VERSION = 1;
const STORE = 'thumbs';

let dbPromise = null;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const store = db.createObjectStore(STORE, { keyPath: 'key' });
      store.createIndex('tabKey', 'tabKey');
    };
    req.onsuccess = () => {
      const db = req.result;
      // 別のコンテキストがバージョンを上げようとしたら閉じて次回開き直す
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function db() {
  if (!dbPromise) {
    dbPromise = openDb().catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

function promisify(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function putThumb(record) {
  const tx = (await db()).transaction(STORE, 'readwrite');
  tx.objectStore(STORE).put(record);
  await done(tx);
}

export async function getThumb(key) {
  const tx = (await db()).transaction(STORE, 'readonly');
  return (await promisify(tx.objectStore(STORE).get(key))) ?? null;
}

export async function getThumbsByTabKey(tabKey) {
  const tx = (await db()).transaction(STORE, 'readonly');
  return promisify(tx.objectStore(STORE).index('tabKey').getAll(tabKey));
}

/** 削除計画用のメタデータだけを集める（Blob の中身は読まない） */
export async function listMeta() {
  const tx = (await db()).transaction(STORE, 'readonly');
  const out = [];
  await new Promise((resolve, reject) => {
    const req = tx.objectStore(STORE).openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      const { key, size, capturedAt } = cur.value;
      out.push({ key, size, capturedAt });
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return out;
}

export async function deleteKeys(keys) {
  if (keys.length === 0) return;
  const tx = (await db()).transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  for (const k of keys) store.delete(k);
  await done(tx);
}

export async function clearThumbs() {
  const tx = (await db()).transaction(STORE, 'readwrite');
  tx.objectStore(STORE).clear();
  await done(tx);
}
