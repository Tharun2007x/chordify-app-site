// Favourites store. Two object stores:
//   songs — metadata + analysis (small, listed on the home page)
//   audio — audio blobs, kept separate so listing favourites never reads MBs
const DB_NAME = 'chordfinder';
const DB_VERSION = 2;
const STORE = 'songs';
const AUDIO_STORE = 'audio';
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(AUDIO_STORE)) {
          db.createObjectStore(AUDIO_STORE, { keyPath: 'id' });
        }
        // v1 → v2: move audio blobs out of the songs records
        if (db.objectStoreNames.contains(STORE)) {
          const tx = req.transaction;
          const songs = tx.objectStore(STORE);
          const audio = tx.objectStore(AUDIO_STORE);
          const cur = songs.openCursor();
          cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return;
            const rec = c.value;
            if (rec && rec.audio) {
              audio.put({ id: rec.id, audio: rec.audio });
              const copy = { ...rec };
              delete copy.audio;
              copy.hasAudio = true;
              c.update(copy);
            }
            c.continue();
          };
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const listFavorites = () =>
  run(STORE, 'readonly', (s) => s.getAll()).then((list) =>
    (list || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
  );

export const getFavorite = (id) => run(STORE, 'readonly', (s) => s.get(id));

export const getFavoriteAudio = (id) =>
  run(AUDIO_STORE, 'readonly', (s) => s.get(id)).then((r) => (r ? r.audio : null));

export const saveFavorite = async (record) => {
  const { audio, ...meta } = record;
  if (audio) {
    await run(AUDIO_STORE, 'readwrite', (s) => s.put({ id: record.id, audio }));
    meta.hasAudio = true;
  }
  return run(STORE, 'readwrite', (s) => s.put(meta));
};

export const deleteFavorite = async (id) => {
  await run(AUDIO_STORE, 'readwrite', (s) => s.delete(id));
  return run(STORE, 'readwrite', (s) => s.delete(id));
};
