// Stockage local (IndexedDB). Les fichiers sont gardés en Blob : le navigateur
// les conserve sur le disque, ils ne sont jamais chargés entièrement en mémoire.
const DB_NAME = 'livre-audio';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
        if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(stores, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let result;
    const r = fn(t);
    if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction annulée'));
  });
}

export const db = {
  getBooks: () => run('books', 'readonly', (t) => t.objectStore('books').getAll()),
  getBook: (id) => run('books', 'readonly', (t) => t.objectStore('books').get(id)),
  putBook: (book) => run('books', 'readwrite', (t) => t.objectStore('books').put(book)),
  putFile: (id, blob) => run('files', 'readwrite', (t) => t.objectStore('files').put(blob, id)),
  getFile: (id) => run('files', 'readonly', (t) => t.objectStore('files').get(id)),
  deleteBook: (id) => run(['books', 'files'], 'readwrite', (t) => {
    t.objectStore('books').delete(id);
    t.objectStore('files').delete(id);
  }),
  getSetting: (key) => run('settings', 'readonly', (t) => t.objectStore('settings').get(key)),
  setSetting: (key, value) => run('settings', 'readwrite', (t) => t.objectStore('settings').put(value, key)),
};
