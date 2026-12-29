const DB_NAME = 'chordfinder';
const DB_VERSION = 1;
const STORE = 'songs';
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
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const listFavorites = () =>
  run('readonly', (s) => s.getAll()).then((list) =>
    (list || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
  );

export const getFavorite = (id) => run('readonly', (s) => s.get(id));

export const saveFavorite = (record) => run('readwrite', (s) => s.put(record));

export const deleteFavorite = (id) => run('readwrite', (s) => s.delete(id));
