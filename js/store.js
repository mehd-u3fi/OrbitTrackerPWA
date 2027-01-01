// Local persistence for everything the app owns: catalog, stations, log,
// groups, favorites, alert/Doppler/calendar preferences, forecasts and cached
// metadata. Values live in memory and are written to IndexedDB (see
// storage.js), which is durable and large enough for a full catalog.

import { Storage } from './storage.js';

function read(key, fallback) {
  return Storage.get(key, fallback);
}

function write(key, value) {
  Storage.set(key, value);
}

function remove(key) {
  Storage.remove(key);
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export const Store = {
  get satellites() { return read('satellites', {}); },
  set satellites(value) { write('satellites', value); },
  get stations() { return read('stations', []); },
  set stations(value) { write('stations', value); },
  get log() { return read('log', []); },
  set log(value) { write('log', value); },
  get groups() { return read('groups', []); },
  set groups(value) { write('groups', value); },
  get favorites() { return read('favorites', []); },
  set favorites(value) { write('favorites', value); },
  get metadata() { return read('metadata', {}); },
  set metadata(value) { write('metadata', value); },
  get forecasts() { return read('forecasts', {}); },
  set forecasts(value) { write('forecasts', value); },
  get transmitters() { return read('transmitters', { savedAt: 0, bySatellite: {} }); },
  set transmitters(value) { write('transmitters', value); },
  get alerts() {
    return read('alerts', {
      leadMinutes: 10,
      minimumElevation: 10,
      quietHoursEnabled: true,
      quietStartMinutes: 22 * 60,
      quietEndMinutes: 7 * 60,
      alertGroupID: null
    });
  },
  set alerts(value) { write('alerts', value); },
  get doppler() { return read('doppler', { transmitterID: null, customText: '' }); },
  set doppler(value) { write('doppler', value); },
  get calendarPrefs() {
    return read('calendar', { alarmEnabled: true, alarmLeadMinutes: 10, calendarIdentifier: null, exportedIDs: [] });
  },
  set calendarPrefs(value) { write('calendar', value); },
  get lastSync() { return read('lastSync', null); },
  set lastSync(value) { write('lastSync', value); },

  satelliteList() {
    return Object.values(Store.satellites).sort((a, b) => a.name.localeCompare(b.name));
  },
  satellite(noradID) {
    return Store.satellites[noradID] || null;
  },
  trackedSnapshots() {
    return Store.satelliteList().filter((s) => s.isTracked).map((s) => Store.snapshotOf(s));
  },
  snapshotOf(record) {
    return { noradID: record.noradID, name: record.name, line1: record.line1, line2: record.line2 };
  },
  defaultStation() {
    const stations = Store.stations;
    return stations.find((s) => s.isDefault) || null;
  },
  stationObserver(station) {
    return {
      id: station.id,
      name: station.name,
      latitude: station.latitude,
      longitude: station.longitude,
      altitudeMeters: station.altitudeMeters
    };
  },
  observer(station) {
    return {
      latitude: station.latitude,
      longitude: station.longitude,
      altitudeMeters: station.altitudeMeters ?? 0
    };
  },
  saveSatellite(noradID, patch) {
    const all = Store.satellites;
    if (!all[noradID]) return null;
    all[noradID] = { ...all[noradID], ...patch };
    Store.satellites = all;
    return all[noradID];
  },
  isFavorite(noradID) {
    return Store.favorites.includes(noradID);
  },
  toggleFavorite(noradID) {
    const favorites = new Set(Store.favorites);
    if (favorites.has(noradID)) favorites.delete(noradID);
    else favorites.add(noradID);
    Store.favorites = [...favorites];
    return favorites.has(noradID);
  },

  // Catalog upsert, matching the iOS catalog store: insert new objects,
  // refresh known ones only when their elements or name changed.
  upsertEntries(entries, source) {
    const all = Store.satellites;
    let added = 0, updated = 0;
    const now = Date.now();
    for (const entry of entries) {
      const noradID = entry.noradID;
      if (!noradID || entry.line1.length < 60 || entry.line2.length < 60) continue;
      const existing = all[noradID];
      if (existing) {
        if (existing.line1 === entry.line1 && existing.line2 === entry.line2 && existing.name === entry.name) continue;
        existing.name = entry.name;
        existing.line1 = entry.line1;
        existing.line2 = entry.line2;
        existing.source = source;
        existing.epoch = entry.epoch ?? null;
        existing.updatedAt = now;
        updated += 1;
      } else {
        all[noradID] = {
          noradID,
          name: entry.name,
          line1: entry.line1,
          line2: entry.line2,
          source,
          epoch: entry.epoch ?? null,
          updatedAt: now,
          isTracked: false
        };
        added += 1;
      }
    }
    if (added + updated > 0) Store.satellites = all;
    return { added, updated };
  }
};

// Requests notification permission can only happen from a gesture; the alert
// scheduler stores its timers here so a re-schedule replaces them cleanly.
export const Scheduler = {
  timers: [],
  clear() {
    for (const timer of Scheduler.timers) clearTimeout(timer);
    Scheduler.timers = [];
  }
};

export function resetMemoryCache() {
  // The storage cache is owned by storage.js; nothing to reset here.
}

export { read, write, remove };
