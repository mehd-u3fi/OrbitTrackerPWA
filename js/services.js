// Network services and imports: CelesTrak and SatNOGS element sets and
// metadata, Open-Meteo forecasts, SatNOGS transmitters and observations,
// the bundled seed catalog, location, notifications and backup files.

import { Store, Scheduler, uuid } from './store.js';
import { predictPasses, Light } from './passes.js';

// MARK: - TLE parsing

export function noradIDFromLine1(line1) {
  if (line1.length < 8) return '';
  const field = line1.slice(2, 7).trim();
  if (!field) return '';
  if (/^\d+$/.test(field)) return String(parseInt(field, 10));
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const first = field[0];
  const position = letters.indexOf(first);
  const digits = parseInt(field.slice(1), 10);
  if (position >= 0 && !Number.isNaN(digits)) {
    const prefix = 10 + position;
    return String(prefix * 10000 + digits);
  }
  return field;
}

export function epochFromLine1(line1) {
  if (line1.length < 32) return null;
  const field = line1.slice(18, 32).trim();
  if (field.length < 4) return null;
  const twoDigitYear = parseInt(field.slice(0, 2), 10);
  const day = parseFloat(field.slice(2));
  if (Number.isNaN(twoDigitYear) || Number.isNaN(day)) return null;
  const year = twoDigitYear >= 57 ? 1900 + twoDigitYear : 2000 + twoDigitYear;
  const firstOfYear = Date.UTC(year, 0, 1);
  return firstOfYear + (day - 1) * 86400000;
}

export function parseTLE(text) {
  const entries = [];
  let pendingName = '';
  let pendingLine1 = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/\u00a0/g, ' ').trim();
    if (!line) continue;
    if (line.startsWith('1 ')) {
      pendingLine1 = line;
      continue;
    }
    if (line.startsWith('2 ')) {
      if (pendingLine1) {
        const noradID = noradIDFromLine1(pendingLine1);
        const name = pendingName || `NORAD ${noradID}`;
        entries.push({ name, line1: pendingLine1, line2: line, noradID, epoch: epochFromLine1(pendingLine1) });
      }
      pendingLine1 = null;
      pendingName = '';
      continue;
    }
    if (!pendingLine1) {
      pendingName = line.startsWith('0 ') ? line.slice(2) : line;
    }
  }
  return entries;
}

// MARK: - Seed catalog

const SEED_FILES = [
  ['stations', null],
  ['weather', null],
  ['gps-ops', null],
  ['amateur', null],
  ['hubble', null],
  ['starlink', 40]
];

export async function seedCatalogIfNeeded() {
  if (Object.keys(Store.satellites).length > 0) return;
  const all = [];
  const seen = new Set();
  for (const [name, limit] of SEED_FILES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`assets/seed/${name}.tle`, { signal: controller.signal });
      if (!response.ok) continue;
      let entries = parseTLE(await response.text());
      if (limit) entries = entries.slice(0, limit);
      for (const entry of entries) {
        if (!entry.noradID || seen.has(entry.noradID)) continue;
        seen.add(entry.noradID);
        all.push(entry);
      }
    } catch {
      // A missing seed file just leaves the catalog smaller; resync fills it.
    } finally {
      clearTimeout(timer);
    }
  }
  if (all.length > 0) Store.upsertEntries(all, 'Bundled');
}

// MARK: - CelesTrak

export const CELESTRAK_GROUPS = [
  { id: 'active', title: 'All active objects' },
  { id: 'stations', title: 'Space stations' },
  { id: 'weather', title: 'Weather' },
  { id: 'gps-ops', title: 'GPS' },
  { id: 'amateur', title: 'Amateur radio' },
  { id: 'science', title: 'Science' },
  { id: 'geo', title: 'Geostationary' },
  { id: 'starlink', title: 'Starlink' }
];

export async function fetchCelestrak(group) {
  const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${encodeURIComponent(group)}&FORMAT=tle`;
  let response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('CelesTrak could not be reached. Check your connection and try again.');
  }
  if (!response.ok) throw new Error(`CelesTrak answered with status ${response.status}. Try again in a moment.`);
  const text = await response.text();
  if (text.includes('GP data has not updated')) {
    throw new Error('CelesTrak has not published new element sets for this group in the last two hours. Try again later.');
  }
  const entries = parseTLE(text);
  if (entries.length === 0) throw new Error('CelesTrak returned no element sets for that group.');
  return entries;
}

// MARK: - SatNOGS

// SatNOGS API responses carry no CORS headers, so the browser reads them
// through the app's own /api/satnogs proxy and falls back to a direct request
// when the files are hosted without the server.
let satnogsProxyMissing = false;
let satnogsDirectBlocked = false;

async function satnogsFetch(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    return await fetch(url, {
      headers: { Accept: 'application/json, text/plain, */*' },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function satnogsText(source, path, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const host = source === 'network' ? 'network.satnogs.org' : 'db.satnogs.org';
  const candidates = [
    `api/satnogs/${source}/${path}${suffix}`,
    `https://${host}/api/${path}${suffix}`
  ];
  if (satnogsProxyMissing && satnogsDirectBlocked) {
    throw new Error('SatNOGS could not be reached — this copy may be running without its server.');
  }
  let failure = null;
  for (const url of candidates) {
    const viaProxy = url.startsWith('api/');
    if (viaProxy && satnogsProxyMissing) continue;
    if (!viaProxy && satnogsDirectBlocked) continue;
    let response = null;
    try {
      response = await satnogsFetch(url);
    } catch (error) {
      failure = error;
      if (!viaProxy) satnogsDirectBlocked = true;
      continue;
    }
    if (!response.ok) {
      failure = new Error(`SatNOGS answered with status ${response.status}. Try again later.`);
      if (viaProxy && (response.status === 404 || response.status === 405)) {
        satnogsProxyMissing = true;
        continue;
      }
      throw failure;
    }
    const text = await response.text();
    const type = response.headers.get('content-type') || '';
    if (viaProxy && (type.includes('text/html') || text.trim().startsWith('<'))) {
      satnogsProxyMissing = true;
      continue;
    }
    return text;
  }
  if (satnogsProxyMissing && satnogsDirectBlocked) {
    throw new Error('SatNOGS could not be reached — this copy may be running without its server.');
  }
  throw failure || new Error('SatNOGS could not be reached. Try again later.');
}

async function satnogsJson(source, path, params = {}) {
  const text = await satnogsText(source, path, params);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('SatNOGS returned a response that could not be read.');
  }
}

export async function fetchSatNOGSOrbital() {
  const text = await satnogsText('db', 'orbital/', { format: '3le' });
  const entries = parseTLE(text);
  if (entries.length === 0) throw new Error('SatNOGS returned no orbital records.');
  return entries;
}

export async function fetchSatNOGSSatellites() {
  const list = await satnogsJson('db', 'satellites/', { in_orbit: 'true', format: 'json' });
  if (!Array.isArray(list) || list.length === 0) throw new Error('SatNOGS returned no orbital records.');
  return list;
}

function metadataFromDto(dto) {
  if (!dto || !dto.norad_cat_id) return null;
  return {
    noradID: String(dto.norad_cat_id),
    satelliteID: dto.sat_id || '',
    aliases: dto.names || '',
    imagePath: dto.image || '',
    status: dto.status || 'Unknown',
    website: dto.website || '',
    operatorName: dto.operator || '',
    countries: dto.countries || '',
    launched: dto.launched || null,
    lastFetched: Date.now()
  };
}

export async function fetchSatelliteMetadata(noradID) {
  const list = await satnogsJson('db', 'satellites/', { norad_cat_id: noradID, format: 'json' });
  if (!Array.isArray(list) || list.length === 0) return null;
  return metadataFromDto(list[0]);
}

export function cacheMetadata(metadata) {
  if (!metadata) return;
  const all = Store.metadata;
  all[metadata.noradID] = metadata;
  Store.metadata = all;
}

export async function fetchOrbitalByNorad(noradID) {
  try {
    const text = await satnogsText('db', 'orbital/', { norad_cat_id: noradID, format: '3le' });
    const entries = parseTLE(text);
    if (entries.length > 0) return entries[0];
  } catch {
    // Fall back to CelesTrak below.
  }
  const response = await fetch(`https://celestrak.org/NORAD/elements/gp.php?CATNR=${encodeURIComponent(noradID)}&FORMAT=tle`);
  const text = await response.text();
  const entry = parseTLE(text)[0];
  if (!entry) throw new Error(`No orbital data was found for NORAD ${noradID}. Check the number and try again.`);
  return entry;
}

export async function syncCompleteCatalog(progress) {
  let added = 0;
  let updated = 0;
  let sourcesSucceeded = 0;

  progress?.('Fetching the CelesTrak object list…');
  try {
    const celestrak = await fetchCelestrak('active');
    sourcesSucceeded += 1;
    progress?.(`Storing ${celestrak.length} objects…`);
    const summary = Store.upsertEntries(celestrak, 'CelesTrak · active');
    added += summary.added;
    updated += summary.updated;
  } catch {
    // Keep going with SatNOGS below; a single source can fail.
  }

  progress?.('Fetching SatNOGS orbital data…');
  if (sourcesSucceeded === 0) {
    try {
      const satnogs = await fetchSatNOGSOrbital();
      sourcesSucceeded += 1;
      progress?.('Storing SatNOGS objects…');
      const satnogsSummary = Store.upsertEntries(satnogs, 'SatNOGS');
      added += satnogsSummary.added;
      updated += satnogsSummary.updated;
    } catch {
      // Reported below when no source answered.
    }
  }

  if (sourcesSucceeded === 0) throw new Error('The catalog could not be synced from CelesTrak or SatNOGS.');

  progress?.('Fetching SatNOGS catalogue records…');
  try {
    const satellites = await fetchSatNOGSSatellites();
    let count = 0;
    for (const dto of satellites) {
      const record = metadataFromDto(dto);
      if (!record) continue;
      cacheMetadata(record);
      count += 1;
    }
    progress?.(`Stored ${count} catalogue records`);
  } catch {
    // The catalog records are optional; element sets already synced.
  }

  Store.lastSync = Date.now();
  progress?.('Finished');
  return { added, updated };
}

// MARK: - Transmitters

function mapTransmitter(dto) {
  if (!dto || !dto.norad_cat_id) return null;
  if (dto.downlink_low == null && dto.uplink_low == null) return null;
  return {
    uuid: dto.uuid,
    noradID: String(dto.norad_cat_id),
    description: dto.description || '',
    mode: dto.mode || '',
    baud: dto.baud ?? null,
    downlinkLow: dto.downlink_low ?? null,
    downlinkHigh: dto.downlink_high ?? null,
    uplinkLow: dto.uplink_low ?? null,
    uplinkHigh: dto.uplink_high ?? null,
    type: dto.type || '',
    status: dto.status || 'active',
    unconfirmed: dto.unconfirmed ?? false
  };
}

export function transmitterFrequency(t) {
  return t.downlinkLow ?? t.uplinkLow ?? null;
}

export function transmittersFor(noradID) {
  return Store.transmitters.bySatellite[noradID] || [];
}

export async function refreshTransmittersFor(noradID) {
  const list = await satnogsJson('db', 'transmitters/', { satellite__norad_cat_id: noradID, status: 'active', format: 'json' });
  const mapped = (Array.isArray(list) ? list : []).map(mapTransmitter).filter(Boolean);
  mapped.sort((a, b) => (transmitterFrequency(a) ?? 0) - (transmitterFrequency(b) ?? 0));
  const current = Store.transmitters;
  current.bySatellite[noradID] = mapped;
  current.savedAt = Date.now();
  Store.transmitters = current;
  return mapped;
}

export async function refreshAllTransmitters() {
  const cached = Store.transmitters;
  if (cached.savedAt && Date.now() - cached.savedAt < 7 * 86400000 && Object.keys(cached.bySatellite).length > 0) return;
  const list = await satnogsJson('db', 'transmitters/', { status: 'active', format: 'json' });
  const bySatellite = {};
  for (const dto of Array.isArray(list) ? list : []) {
    const t = mapTransmitter(dto);
    if (!t) continue;
    (bySatellite[t.noradID] ||= []).push(t);
  }
  for (const key of Object.keys(bySatellite)) {
    bySatellite[key].sort((a, b) => (transmitterFrequency(a) ?? 0) - (transmitterFrequency(b) ?? 0));
  }
  Store.transmitters = { savedAt: Date.now(), bySatellite };
}

export function frequencySearchMatches(frequencyHz, toleranceHz = 5000) {
  const result = {};
  const best = {};
  for (const [noradID, list] of Object.entries(Store.transmitters.bySatellite)) {
    for (const t of list) {
      for (const frequency of [t.downlinkLow, t.uplinkLow].filter((f) => f != null)) {
        const delta = Math.abs(frequency - frequencyHz);
        if (delta > toleranceHz) continue;
        if (delta < (best[noradID] ?? Infinity)) {
          best[noradID] = delta;
          result[noradID] = t;
        }
      }
    }
  }
  return result;
}

export function frequencyFromSearchText(text) {
  let cleaned = String(text).trim();
  if (cleaned.toLowerCase().endsWith('mhz')) cleaned = cleaned.slice(0, -3).trim();
  if (!cleaned.includes('.')) return null;
  const mhz = parseFloat(cleaned);
  if (!Number.isFinite(mhz) || mhz <= 0 || mhz >= 100000) return null;
  return mhz * 1000000;
}

// MARK: - Observations

export async function fetchObservations(noradID, limit = 25) {
  const list = await satnogsJson('network', 'observations/', { norad_cat_id: noradID, status: 'good', format: 'json' });
  if (!Array.isArray(list)) return [];
  return list.slice(0, limit).map((raw) => ({
    id: raw.id,
    start: new Date(raw.start).getTime(),
    end: new Date(raw.end).getTime(),
    stationName: raw.station_name || 'Unknown station',
    latitude: raw.station_lat ?? 0,
    longitude: raw.station_lng ?? 0,
    status: raw.status || 'unknown',
    maxElevation: raw.max_altitude ?? 0,
    riseAzimuth: raw.rise_azimuth ?? 0,
    setAzimuth: raw.set_azimuth ?? 0,
    transmitter: raw.transmitter_description || '',
    frequency: raw.observation_frequency ?? null,
    waterfallURL: raw.waterfall || null,
    audioURL: raw.payload || null,
    decodedCount: Array.isArray(raw.demoddata) ? raw.demoddata.length : 0
  }));
}

// MARK: - Weather

export function skyQuality(cloudCover, precipitationProbability) {
  if (precipitationProbability >= 40) return 'precipitation';
  if (cloudCover < 25) return 'clear';
  if (cloudCover < 70) return 'partlyCloudy';
  return 'overcast';
}

export const SKY_QUALITY_TITLES = {
  clear: 'Clear',
  partlyCloudy: 'Partly cloudy',
  overcast: 'Overcast',
  precipitation: 'Precipitation'
};

function weatherKey(latitude, longitude) {
  return `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
}

export function cachedForecast(latitude, longitude) {
  return Store.forecasts[weatherKey(latitude, longitude)] || null;
}

export function forecastHour(forecast, date) {
  if (!forecast || !forecast.hours || forecast.hours.length === 0) return null;
  const target = new Date(date).getTime();
  let best = null;
  let bestDelta = Infinity;
  for (const hour of forecast.hours) {
    const delta = Math.abs(hour.time + 1800000 - target);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = hour;
    }
  }
  return bestDelta <= 3600000 ? best : null;
}

export function forecastQuality(forecast, date) {
  const hour = forecastHour(forecast, date);
  if (!hour) return null;
  return skyQuality(hour.cloudCover, hour.precipitationProbability);
}

export async function fetchForecast(observer, force = false) {
  const { latitude, longitude } = observer;
  const existing = cachedForecast(latitude, longitude);
  if (!force && existing && Date.now() - existing.fetchedAt < 3 * 3600 * 1000) return existing;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude.toFixed(4)}&longitude=${longitude.toFixed(4)}` +
      '&hourly=cloud_cover,precipitation_probability,visibility,wind_speed_10m&forecast_days=7&timezone=UTC';
    const response = await fetch(url);
    if (!response.ok) throw new Error('bad status');
    const data = await response.json();
    const hourly = data.hourly;
    const hours = [];
    if (hourly && Array.isArray(hourly.time)) {
      for (let index = 0; index < hourly.time.length; index += 1) {
        const cloud = hourly.cloud_cover?.[index];
        const precipitation = hourly.precipitation_probability?.[index];
        const visibility = hourly.visibility?.[index];
        const wind = hourly.wind_speed_10m?.[index];
        if (cloud == null || precipitation == null || visibility == null || wind == null) continue;
        const time = Date.parse(hourly.time[index] + 'Z');
        if (Number.isNaN(time)) continue;
        hours.push({ time, cloudCover: cloud, precipitationProbability: precipitation, visibility, windSpeed: wind });
      }
    }
    if (hours.length === 0) return existing;
    const forecast = { latitude, longitude, fetchedAt: Date.now(), hours };
    const all = Store.forecasts;
    all[weatherKey(latitude, longitude)] = forecast;
    Store.forecasts = all;
    return forecast;
  } catch {
    return existing;
  }
}

// MARK: - Location

export function currentLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Your location could not be determined right now.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ latitude: position.coords.latitude, longitude: position.coords.longitude, altitude: position.coords.altitude ?? 0 }),
      (error) => reject(new Error(error.code === 1
        ? 'Location access is denied. Turn it on for OrbitTracker to use your position as a ground station.'
        : 'Your location could not be determined right now.')),
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 }
    );
  });
}

// MARK: - Pass alerts

export function notificationsSupported() {
  return 'Notification' in window;
}

export function notificationPermission() {
  return notificationsSupported() ? Notification.permission : 'unsupported';
}

export async function requestNotificationPermission() {
  if (!notificationsSupported()) return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function quietHoursContains(settings, date) {
  if (!settings.quietHoursEnabled || settings.quietStartMinutes === settings.quietEndMinutes) return false;
  const d = new Date(date);
  const minutes = d.getHours() * 60 + d.getMinutes();
  const start = settings.quietStartMinutes;
  const end = settings.quietEndMinutes;
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end;
}

let openPassHandler = null;
export function onOpenPass(handler) {
  openPassHandler = handler;
}

export function rescheduleAlerts() {
  Scheduler.clear();
  const station = Store.defaultStation();
  if (!station) return;
  const settings = Store.alerts;
  let sources;
  if (settings.alertGroupID === '__mine__') {
    const favorites = new Set(Store.favorites);
    sources = Store.satelliteList().filter((s) => favorites.has(s.noradID));
  } else if (settings.alertGroupID) {
    const group = Store.groups.find((g) => g.id === settings.alertGroupID);
    const members = new Set(group?.memberIDs || []);
    sources = Store.satelliteList().filter((s) => members.has(s.noradID));
  } else {
    sources = Store.satelliteList().filter((s) => s.isTracked);
  }
  if (sources.length === 0) return;
  if (notificationPermission() !== 'granted') return;

  const observer = Store.observer(station);
  const now = Date.now();
  const end = now + 24 * 3600 * 1000;
  const lead = settings.leadMinutes * 60 * 1000;
  const alerts = [];
  for (const record of sources) {
    const snapshot = Store.snapshotOf(record);
    const passes = predictPasses(snapshot, observer, now, end);
    for (const pass of passes) {
      if (pass.maxElevation < settings.minimumElevation) continue;
      const fire = pass.aos - lead;
      if (fire <= now || quietHoursContains(settings, fire)) continue;
      alerts.push({ pass, fire });
    }
  }
  alerts.sort((a, b) => a.fire - b.fire);
  for (const alert of alerts.slice(0, 32)) {
    const delay = alert.fire - now;
    if (delay > 2147483647) continue;
    const timer = setTimeout(() => {
      try {
        const title = settings.leadMinutes > 0 ? `Pass in ${settings.leadMinutes} min` : 'Pass starting now';
        const pass = alert.pass;
        const body = `${pass.satelliteName} · max ${Math.round(pass.maxElevation)}° · AOS ${new Date(pass.aos).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${Math.round(pass.duration)} s`;
        const notification = new Notification(title, {
          body,
          tag: pass.id,
          data: { noradID: pass.noradID, aos: pass.aos, url: `./index.html#pass-${pass.noradID}-${Math.round(pass.aos / 1000)}` }
        });
        notification.onclick = () => {
          window.focus();
          openPassHandler?.(pass.noradID, pass.aos);
          notification.close();
        };
      } catch {
        // Notifications can fail silently if the browser blocks them.
      }
    }, delay);
    Scheduler.timers.push(timer);
  }
}

// MARK: - Calendar export (.ics files)

function icsStamp(date) {
  return new Date(date).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function icsEscape(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

export function calendarNotes(pass, stationName) {
  return [
    `Satellite: ${pass.satelliteName} (NORAD ${pass.noradID})`,
    `Station: ${stationName || 'Default station'}`,
    `AOS ${new Date(pass.aos).toLocaleTimeString()} at azimuth ${pass.aosAzimuth.toFixed(1)}°`,
    `Culmination ${new Date(pass.culmination).toLocaleTimeString()} · max elevation ${pass.maxElevation.toFixed(1)}° at azimuth ${pass.culminationAzimuth.toFixed(1)}°`,
    `LOS ${new Date(pass.los).toLocaleTimeString()} at azimuth ${pass.losAzimuth.toFixed(1)}°`,
    `Duration ${Math.round(pass.duration)} s`
  ].join('\n');
}

export function passesToICS(passes, stationName, alarmMinutes) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//OrbitTracker//PWA//EN', 'CALSCALE:GREGORIAN'];
  for (const pass of passes) {
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${pass.id}@orbittracker`);
    lines.push(`DTSTAMP:${icsStamp(Date.now())}`);
    lines.push(`DTSTART:${icsStamp(pass.aos)}`);
    lines.push(`DTEND:${icsStamp(pass.los)}`);
    lines.push(`SUMMARY:${icsEscape(`${pass.satelliteName} pass`)}`);
    lines.push(`DESCRIPTION:${icsEscape(calendarNotes(pass, stationName))}`);
    lines.push('END:VEVENT');
    if (alarmMinutes) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(`${pass.satelliteName} pass`)}`, `TRIGGER:-PT${alarmMinutes}M`, 'END:VALARM');
    }
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

export function downloadTextFile(name, content, type = 'text/plain') {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// MARK: - Backup

export function makeBackup() {
  const satellites = Store.satelliteList();
  const tracked = satellites.filter((s) => s.isTracked).map((s) => ({ noradID: s.noradID, name: s.name }));
  return {
    app: 'OrbitTracker',
    version: 1,
    exportedAt: new Date().toISOString(),
    stations: Store.stations,
    logEntries: Store.log,
    tracked,
    saved: Store.favorites,
    groups: Store.groups,
    alerts: Store.alerts,
    calendar: { calendarIdentifier: Store.calendarPrefs.calendarIdentifier, alarmEnabled: Store.calendarPrefs.alarmEnabled, alarmLeadMinutes: Store.calendarPrefs.alarmLeadMinutes },
    doppler: Store.doppler
  };
}

export function decodeBackup(text) {
  let backup;
  try {
    backup = JSON.parse(text);
  } catch {
    throw new Error("That file isn't an OrbitTracker backup.");
  }
  if (!backup || backup.app !== 'OrbitTracker' || typeof backup.version !== 'number' || backup.version < 1) {
    throw new Error("That file isn't an OrbitTracker backup.");
  }
  if (backup.version > 1) {
    throw new Error(`That backup was made by a newer version of OrbitTracker (format ${backup.version}). Update the app and try again.`);
  }
  return backup;
}

export function restoreBackup(backup, mode) {
  // Stations
  const existingStations = Store.stations;
  const byId = new Map();
  if (mode === 'merge') for (const station of existingStations) byId.set(station.id, station);
  for (const item of backup.stations || []) {
    const id = item.id || item.identifier || uuid();
    if (byId.has(id)) {
      const existing = byId.get(id);
      existing.name = item.name;
      existing.latitude = item.latitude;
      existing.longitude = item.longitude;
      existing.altitudeMeters = item.altitudeMeters ?? 0;
    } else {
      const station = { id, name: item.name, latitude: item.latitude, longitude: item.longitude, altitudeMeters: item.altitudeMeters ?? 0, isDefault: false, createdAt: item.createdAt ? new Date(item.createdAt).getTime() : Date.now() };
      byId.set(id, station);
    }
  }
  const stations = Array.from(byId.values());
  const backupDefault = (backup.stations || []).find((s) => s.isDefault);
  const defaultId = backupDefault && stations.some((s) => s.id === (backupDefault.id || backupDefault.identifier))
    ? (backupDefault.id || backupDefault.identifier)
    : (stations.find((s) => s.isDefault)?.id ?? stations[0]?.id);
  for (const station of stations) station.isDefault = station.id === defaultId;
  Store.stations = stations;

  // Log
  const existingLog = mode === 'replace' ? [] : Store.log;
  const known = new Set(existingLog.map((entry) => entry.id));
  let logAdded = 0;
  const log = [...existingLog];
  for (const item of backup.logEntries || []) {
    const id = item.id || item.identifier || uuid();
    if (mode === 'merge' && known.has(id)) continue;
    log.push({
      id,
      noradID: item.noradID,
      satelliteName: item.satelliteName,
      date: new Date(item.date).getTime(),
      stationName: item.stationName || '',
      method: item.method || 'nakedEye',
      report: item.report || '',
      note: item.note || '',
      createdAt: item.createdAt ? new Date(item.createdAt).getTime() : Date.now()
    });
    known.add(id);
    logAdded += 1;
  }
  Store.log = log;

  // Tracked flags
  const satellites = Store.satellites;
  if (mode === 'replace') for (const record of Object.values(satellites)) record.isTracked = false;
  let trackedApplied = 0;
  for (const item of backup.tracked || []) {
    if (satellites[item.noradID]) {
      satellites[item.noradID].isTracked = true;
      trackedApplied += 1;
    }
  }
  Store.satellites = satellites;

  // Groups
  const groups = mode === 'replace' ? [] : [...Store.groups];
  const groupById = new Map(groups.map((g) => [g.id, g]));
  for (const item of backup.groups || []) {
    const id = item.id || item.identifier || uuid();
    if (groupById.has(id)) {
      const existing = groupById.get(id);
      existing.name = item.name;
      existing.colorName = item.colorName || 'teal';
      existing.memberIDs = item.memberIDs || [];
    } else {
      const group = { id, name: item.name, colorName: item.colorName || 'teal', memberIDs: item.memberIDs || [], createdAt: item.createdAt ? new Date(item.createdAt).getTime() : Date.now() };
      groupById.set(id, group);
    }
  }
  Store.groups = Array.from(groupById.values());

  // My list (saved favorites)
  if (Array.isArray(backup.saved)) {
    if (mode === 'replace') {
      Store.favorites = backup.saved.filter((id) => typeof id === 'string');
    } else {
      Store.favorites = [...new Set([...Store.favorites, ...backup.saved.filter((id) => typeof id === 'string')])];
    }
  }

  if (backup.alerts) {
    Store.alerts = {
      leadMinutes: Math.min(60, Math.max(1, backup.alerts.leadMinutes ?? 10)),
      minimumElevation: Math.min(90, Math.max(0, backup.alerts.minimumElevation ?? 10)),
      quietHoursEnabled: backup.alerts.quietHoursEnabled ?? true,
      quietStartMinutes: Math.min(1439, Math.max(0, backup.alerts.quietStartMinutes ?? 22 * 60)),
      quietEndMinutes: Math.min(1439, Math.max(0, backup.alerts.quietEndMinutes ?? 7 * 60)),
      alertGroupID: backup.alerts.alertGroupID ?? null
    };
  }
  if (backup.calendar) {
    const prefs = Store.calendarPrefs;
    prefs.calendarIdentifier = backup.calendar.calendarIdentifier ?? null;
    prefs.alarmEnabled = backup.calendar.alarmEnabled ?? true;
    prefs.alarmLeadMinutes = Math.min(120, Math.max(1, backup.calendar.alarmLeadMinutes ?? 10));
    Store.calendarPrefs = prefs;
  }
  if (backup.doppler) Store.doppler = { transmitterID: backup.doppler.transmitterID ?? null, customText: backup.doppler.customText ?? '' };

  return { stations: (backup.stations || []).length, logEntries: logAdded, tracked: trackedApplied };
}

export { Light };
