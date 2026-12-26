// Lokale Datenbank (IndexedDB). Alle Daten bleiben auf dem Gerät.
import { checkBackup } from './backup.js';

// Die Layoutprüfung (tests/handy.js) öffnet die App in einem Fenster mit diesem Namen und bekommt eine eigene Datenbank (seit v74)
const DB_NAME = globalThis.name === 'autodarts180-pruefung' ? 'autodarts180-pruefung' : 'autodarts180';
const DB_VERSION = 1;
const STORES = ['players', 'matches', 'kv', 'samples'];

let dbPromise = null;

/** Diese Verbindung ist weg oder kam nie zustande: Der nächste Zugriff verbindet neu */
const lost = (p) => { if (dbPromise === p) dbPromise = null; };

function open() {
  if (dbPromise) return dbPromise;
  const p = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('players')) db.createObjectStore('players', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('matches')) {
        const s = db.createObjectStore('matches', { keyPath: 'id' });
        s.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('samples')) db.createObjectStore('samples', { keyPath: 'id' });
    };
    req.onsuccess = () => { req.result.onclose = () => lost(p); resolve(req.result); };
    req.onerror = () => reject(req.error);
  });
  p.catch(() => lost(p));
  dbPromise = p;
  return p;
}

// Fehler, die eine abgerissene Verbindung meldet; Eingabefehler und voller Speicher gehören nicht dazu
const LOST = ['InvalidStateError', 'UnknownError', 'AbortError'];

/**
 * fn(t) in einer einzigen Transaktion, auch über mehrere Speicher: Am Ende gilt alles oder nichts.
 * Ist die Verbindung abgerissen (der Browser darf sie im Hintergrund schließen), wird einmal neu verbunden und wiederholt
 * (seit v78; bis v77 schlug danach jedes Speichern fehl, bis die App neu gestartet wurde).
 */
function run(stores, mode, fn) {
  const attempt = () => { const p = open(); return p.then((db) => transact(db, stores, mode, fn)).catch((e) => { if (LOST.includes(e?.name)) lost(p); throw e; }); };
  return attempt().catch((e) => { if (LOST.includes(e?.name)) return attempt(); throw e; });
}

function transact(db, stores, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onabort = () => reject(t.error || new Error('Datenbank: Vorgang abgebrochen')); // auch nach jedem Fehler
    try {
      const r = fn(t);
      if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
    } catch (e) { reject(e); t.abort(); }
  });
}

const tx = (store, mode, fn) => run(store, mode, (t) => fn(t.objectStore(store)));

export const db = {
  name: DB_NAME,
  get: (store, key) => tx(store, 'readonly', (s) => s.get(key)),
  all: (store) => tx(store, 'readonly', (s) => s.getAll()),
  put: (store, value) => tx(store, 'readwrite', (s) => s.put(structuredClone(value))),
  del: (store, key) => tx(store, 'readwrite', (s) => s.delete(key)),
  clear: (store) => tx(store, 'readwrite', (s) => s.clear()),

  async getKV(key, fallback = null) {
    const r = await this.get('kv', key);
    return r ? r.value : fallback;
  },
  setKV(key, value) {
    return this.put('kv', { key, value });
  },

  async exportAll({ includeSamples = false } = {}) {
    const out = { app: 'Autodarts180', format: 1, exportedAt: new Date().toISOString() };
    for (const s of STORES) {
      if (s === 'samples' && !includeSamples) continue;
      out[s] = await this.all(s);
    }
    return out;
  },

  /**
   * Sicherung einspielen. Seit v78 erst prüfen, dann alles in einer Transaktion: Ist die Sicherung beschädigt, der Speicher voll
   * oder wird die App dabei geschlossen, bleibt der alte Stand vollständig (bis v77 blieben dann z. B. 6 von 400 Spielen).
   * Ohne replace (Zusammenführen) bleiben Einstellungen und Kalibrierung dieses Geräts; aus der Sicherung kommt davon nur,
   * was hier fehlt (seit v78).
   */
  async importAll(data, { replace = false } = {}) {
    checkBackup(data);
    const names = STORES.filter((s) => data[s]);
    await run(names, 'readwrite', (t) => {
      for (const s of names) {
        const store = t.objectStore(s);
        if (replace) store.clear();
        for (const item of data[s]) {
          if (replace || s !== 'kv') { store.put(item); continue; }
          const q = store.get(item.key);
          q.onsuccess = () => { if (q.result?.value == null) store.put(item); };
        }
      }
    });
  },

  async wipe() {
    for (const s of STORES) await this.clear(s);
  },
};
