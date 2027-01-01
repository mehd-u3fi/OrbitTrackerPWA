// Durable on-device storage: IndexedDB is the primary store (large quota,
// survives catalog syncs), with localStorage used as the fallback and as the
// source of an automatic one-time migration of older saved data.

const DB_NAME = 'orbittracker';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const LS_PREFIX = 'orbittracker.';

let db = null;
let idbOk = false;
let initialized = false;
let loadedOk = false;
let initError = null;
const cache = new Map();
const dirty = new Set();
let flushTimer = null;
let flushChain = Promise.resolve();

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
  ]);
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
    request.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

function writeLocal(key, value) {
  try {
    if (value === undefined) localStorage.removeItem(LS_PREFIX + key);
    else localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage full or blocked; IndexedDB is still the primary copy.
  }
}

function readLocalKeys() {
  const keys = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith(LS_PREFIX)) keys.push(key);
    }
  } catch {
    // localStorage unavailable.
  }
  return keys;
}

function putKey(key, value) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (value === undefined) store.delete(key);
      else store.put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function readAll() {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const keysRequest = store.getAllKeys();
      const valuesRequest = store.getAll();
      tx.oncomplete = () => {
        const keys = keysRequest.result || [];
        const values = valuesRequest.result || [];
        for (let index = 0; index < keys.length; index += 1) {
          cache.set(String(keys[index]), values[index]);
        }
        resolve(keys.length > 0 || cache.size > 0);
      };
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch (error) {
      initError = error;
      resolve(false);
    }
  });
}

export async function initStorage() {
  try {
    db = await withTimeout(openDb(), 4000, null);
    if (!db) throw new Error('IndexedDB open timed out');
    idbOk = true;
    loadedOk = await withTimeout(readAll(), 6000, false);
    if (!loadedOk) {
      // Retry once: a throttled background page can pause the first read.
      loadedOk = await withTimeout(readAll(), 6000, false);
    }
  } catch (error) {
    initError = error;
    idbOk = false;
    db = null;
  }

  // One-time migration of anything saved before IndexedDB was used, and a
  // recovery copy when IndexedDB is unavailable.
  for (const lsKey of readLocalKeys()) {
    const key = lsKey.slice(LS_PREFIX.length);
    const hadCached = cache.has(key);
    if (!hadCached) {
      try {
        const raw = localStorage.getItem(lsKey);
        if (raw !== null) cache.set(key, JSON.parse(raw));
      } catch {
        // Ignore entries that are not valid JSON.
      }
    }
    if (idbOk) {
      const stored = !hadCached && cache.has(key) ? await withTimeout(putKey(key, cache.get(key)), 3000, false) : true;
      if (stored) {
        try { localStorage.removeItem(lsKey); } catch { /* ignore */ }
      }
    }
  }
  if (!idbOk) {
    loadedOk = true;
    for (const [key, value] of cache) writeLocal(key, value);
  }
  initialized = true;
  if (dirty.size > 0) scheduleFlush();
}

export const Storage = {
  get(key, fallback) {
    return cache.has(key) ? cache.get(key) : fallback;
  },
  set(key, value) {
    cache.set(key, value);
    if (idbOk && initialized) {
      dirty.add(key);
      scheduleFlush();
    } else if (!idbOk) {
      writeLocal(key, value);
    } else {
      dirty.add(key);
    }
  },
  remove(key) {
    cache.delete(key);
    if (idbOk && initialized) {
      dirty.add(key);
      scheduleFlush();
    } else if (!idbOk) {
      writeLocal(key, undefined);
    } else {
      dirty.add(key);
    }
  },
  flush: flushStorage
};

function scheduleFlush() {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushStorage();
  }, 200);
}

export function flushStorage() {
  if (!idbOk || dirty.size === 0) return flushChain;
  const keys = [...dirty];
  dirty.clear();
  flushChain = flushChain.then(async () => {
    const ok = await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const key of keys) {
          if (cache.has(key)) store.put(cache.get(key), key);
          else store.delete(key);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
    if (!ok) {
      // Keep a copy in localStorage if the database write failed.
      for (const key of keys) writeLocal(key, cache.get(key));
    }
  });
  return flushChain;
}

export function storageKind() {
  return idbOk ? 'IndexedDB' : 'localStorage';
}

export function storageDebug() {
  return { idbOk, initialized, loadedOk, keys: [...cache.keys()], initError: initError ? String(initError) : null };
}

export function storageLoaded() {
  return loadedOk;
}

export async function storagePersisted() {
  try {
    if (navigator.storage && typeof navigator.storage.persisted === 'function') {
      return await withTimeout(navigator.storage.persisted(), 1500, false);
    }
  } catch {
    // Not supported here.
  }
  return false;
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      return await withTimeout(navigator.storage.persist(), 2500, false);
    }
  } catch {
    // Not supported here.
  }
  return false;
}

export async function storageEstimate() {
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      return await withTimeout(navigator.storage.estimate(), 1500, null);
    }
  } catch {
    // Not supported here.
  }
  return null;
}
