// Pass prediction, cached predictions, Doppler shift, the all-sky chart data
// and the "Tonight's sky" report.

import {
  julianDay, gmstDegrees, satrecFor, observerGd, geoAt, isSunlit,
  sunHorizontal, moonHorizontal, sunElevation,
  SUN_HORIZON_DEGREES, MOON_HORIZON_DEGREES, DARKNESS_DEGREES,
  sunRiseSet, moonRiseSet, twilightTimes, darknessWindow,
  visibleStars, visiblePlanets
} from './astro.js';

const S = globalThis.satellite;

export const Light = {
  darkness: 'in darkness',
  twilight: 'in twilight',
  daylight: 'in daylight',
  category(sunElevationValue) {
    if (sunElevationValue < DARKNESS_DEGREES) return 'darkness';
    if (sunElevationValue < 0) return 'twilight';
    return 'daylight';
  }
};

export function orbitalPeriodMinutes(line2) {
  const trimmed = (line2 || '').trim();
  if (trimmed.length < 63) return 90;
  const field = trimmed.slice(52, 63).trim();
  const revs = parseFloat(field);
  if (!revs || revs <= 0) return 90;
  return 1440 / revs;
}

export function scanStep(periodMinutes) {
  if (periodMinutes > 400) return 120;
  if (periodMinutes > 180) return 60;
  return 30;
}

function lookAt(snapshot, observerGdValue, date) {
  const satrec = satrecFor(snapshot);
  if (!satrec) return null;
  try {
    const when = new Date(date);
    const pv = S.propagate(satrec, when);
    if (!pv || !pv.position) return null;
    const gmst = S.gstime(when);
    const ecf = S.eciToEcf(pv.position, gmst);
    const look = S.ecfToLookAngles(observerGdValue, ecf);
    return {
      azimuth: (((look.azimuth * 180 / Math.PI) % 360) + 360) % 360,
      elevation: look.elevation * 180 / Math.PI,
      range: look.rangeSat
    };
  } catch {
    return null;
  }
}

export function predictPasses(snapshot, observer, from, to, minimumElevation = 0, progress) {
  const start = new Date(from).getTime();
  const end = new Date(to).getTime();
  if (!(end > start)) return [];
  const gd = observerGd(observer);
  const stepMs = scanStep(orbitalPeriodMinutes(snapshot.line2)) * 1000;

  const elevationAt = (time) => {
    const look = lookAt(snapshot, gd, time);
    return look ? look.elevation : null;
  };

  const risingCrossing = (lowInput, highInput) => {
    if ((elevationAt(lowInput) ?? -90) > 0 || (elevationAt(highInput) ?? -90) <= 0) return null;
    let low = lowInput;
    let high = highInput;
    for (let i = 0; i < 14; i += 1) {
      const middle = low + (high - low) / 2;
      if ((elevationAt(middle) ?? -90) > 0) high = middle;
      else low = middle;
    }
    return high;
  };

  const settingCrossing = (lowInput, highInput) => {
    if ((elevationAt(lowInput) ?? -90) <= 0 || (elevationAt(highInput) ?? -90) > 0) return null;
    let low = lowInput;
    let high = highInput;
    for (let i = 0; i < 14; i += 1) {
      const middle = low + (high - low) / 2;
      if ((elevationAt(middle) ?? -90) > 0) low = middle;
      else high = middle;
    }
    return high;
  };

  const culmination = (aos, los) => {
    let low = aos;
    let high = los;
    for (let i = 0; i < 30; i += 1) {
      const third = (high - low) / 3;
      const first = low + third;
      const second = high - third;
      if ((elevationAt(first) ?? -90) < (elevationAt(second) ?? -90)) low = first;
      else high = second;
    }
    const date = low + (high - low) / 2;
    return { date, elevation: elevationAt(date) ?? 0 };
  };

  const makePass = (aos, los) => {
    const duration = los - aos;
    if (!(duration > 0)) return null;
    const aosLook = lookAt(snapshot, gd, aos);
    const losLook = lookAt(snapshot, gd, los);
    if (!aosLook || !losLook) return null;
    const peak = culmination(aos, los);
    if (peak.elevation < minimumElevation) return null;

    const samples = [];
    const sampleCount = 48;
    for (let index = 0; index <= sampleCount; index += 1) {
      const date = aos + duration * index / sampleCount;
      const sample = lookAt(snapshot, gd, date);
      if (sample) samples.push({ time: date, azimuth: sample.azimuth, elevation: sample.elevation, range: sample.range });
    }

    const culminationJd = julianDay(peak.date);
    const geo = geoAt(snapshot, peak.date);
    const sunlit = geo ? isSunlit(geo.lat, geo.lon, geo.alt, culminationJd) : false;
    const sunEl = sunElevation(observer.latitude, observer.longitude, peak.date);

    let pass;
    pass = {
      noradID: snapshot.noradID,
      satelliteName: snapshot.name,
      aos,
      los,
      culmination: peak.date,
      maxElevation: peak.elevation,
      aosAzimuth: aosLook.azimuth,
      culminationAzimuth: lookAt(snapshot, gd, peak.date)?.azimuth ?? 0,
      losAzimuth: losLook.azimuth,
      samples,
      isSunlit: sunlit,
      sunElevation: sunEl,
      get id() { return `${snapshot.noradID}@${Math.round(aos / 1000)}`; },
      get duration() { return (los - aos) / 1000; },
      get isSunlitPass() { return sunlit && sunEl < DARKNESS_DEGREES; },
      contains(date) { const t = new Date(date).getTime(); return t >= aos && t <= los; }
    };
    return pass;
  };

  const result = [];
  let previousDate = start;
  let previousElevation = elevationAt(start);
  let openAOS = null;

  if (previousElevation !== null && previousElevation > 0) {
    openAOS = start;
    let probe = start;
    for (let i = 0; i < 240; i += 1) {
      const earlier = probe - stepMs;
      const earlierElevation = elevationAt(earlier);
      if (earlierElevation === null) break;
      if (earlierElevation <= 0) {
        openAOS = risingCrossing(earlier, probe) ?? start;
        break;
      }
      probe = earlier;
    }
  }

  const totalSteps = Math.max(1, Math.ceil((end - start) / stepMs));
  let index = 0;
  for (let nextDate = start + stepMs; nextDate <= end; nextDate += stepMs) {
    const nextElevation = elevationAt(nextDate);
    if (nextElevation !== null) {
      if (openAOS !== null) {
        if (nextElevation <= 0) {
          const los = settingCrossing(previousDate, nextDate) ?? nextDate;
          const pass = makePass(openAOS, los);
          if (pass) result.push(pass);
          openAOS = null;
        }
      } else if (nextElevation > 0 && previousElevation !== null && previousElevation <= 0) {
        openAOS = risingCrossing(previousDate, nextDate) ?? nextDate;
      }
    }
    index += 1;
    if (progress && index % 400 === 0) progress(index / totalSteps);
    previousDate = nextDate;
    previousElevation = nextElevation;
  }

  if (openAOS !== null && previousElevation !== null && previousElevation > 0) {
    const pass = makePass(openAOS, previousDate);
    if (pass) result.push(pass);
  }
  if (progress) progress(1);
  return result;
}

// MARK: - Pass cache

const PASS_WINDOW_PAST = 24 * 3600 * 1000;
const PASS_WINDOW_FUTURE = 7 * 24 * 3600 * 1000;
const passCache = new Map();
const passOrder = [];
const nextCache = new Map();

function siteKey(observer) {
  return `${observer.latitude},${observer.longitude},${observer.altitudeMeters ?? 0}`;
}

export function passesAround(snapshot, observer, now = Date.now()) {
  const windowStart = Math.floor(now / 600000) * 600000;
  const key = `${snapshot.noradID}|${snapshot.line2}|${siteKey(observer)}|${windowStart}`;
  if (passCache.has(key)) return passCache.get(key);
  const predicted = predictPasses(snapshot, observer, windowStart - PASS_WINDOW_PAST, windowStart + PASS_WINDOW_FUTURE);
  passCache.set(key, predicted);
  passOrder.push(key);
  if (passOrder.length > 40) passCache.delete(passOrder.shift());
  return predicted;
}

export function nextPassStart(snapshot, observer, after = Date.now()) {
  const hourStart = Math.floor(after / 3600000) * 3600000;
  const key = `${snapshot.noradID}|${snapshot.line2}|${siteKey(observer)}|${hourStart}`;
  if (nextCache.has(key)) return nextCache.get(key);
  const horizon = hourStart + PASS_WINDOW_FUTURE;
  let windowStart = hourStart;
  let result = null;
  while (windowStart < horizon) {
    const windowEnd = Math.min(windowStart + 12 * 3600 * 1000, horizon);
    const found = predictPasses(snapshot, observer, windowStart, windowEnd);
    const next = found.find((pass) => pass.los > after);
    if (next) { result = Math.max(next.aos, after); break; }
    windowStart = windowEnd;
  }
  nextCache.set(key, result);
  if (nextCache.size > 400) nextCache.delete(nextCache.keys().next().value);
  return result;
}

// MARK: - Doppler

export const SPEED_OF_LIGHT_KM_S = 299792.458;

export function downlinkShift(frequencyHz, rangeRateKmS) {
  return -frequencyHz * rangeRateKmS / SPEED_OF_LIGHT_KM_S;
}

export function uplinkShift(frequencyHz, rangeRateKmS) {
  return frequencyHz * rangeRateKmS / SPEED_OF_LIGHT_KM_S;
}

export function rangeRate(snapshot, observer, date) {
  const gd = observerGd(observer);
  const before = lookAt(snapshot, gd, new Date(date).getTime() - 1000);
  const after = lookAt(snapshot, gd, new Date(date).getTime() + 1000);
  if (!before || !after) return null;
  return (after.range - before.range) / 2;
}

export function dopplerProfile(snapshot, observer, start, end, stepSeconds = 2) {
  const samples = [];
  for (let date = start; date <= end; date += stepSeconds * 1000) {
    const rate = rangeRate(snapshot, observer, date);
    if (rate !== null) samples.push({ time: date, rangeRate: rate });
  }
  const last = samples[samples.length - 1];
  if ((!last || last.time !== end) && end >= start) {
    const rate = rangeRate(snapshot, observer, end);
    if (rate !== null) samples.push({ time: end, rangeRate: rate });
  }
  return samples;
}

// MARK: - All-sky chart

export const SKY_CHART_SPAN = 6 * 3600 * 1000;

export function skyChartObjects(date, observer, tracked) {
  const latitude = observer.latitude;
  const longitude = observer.longitude;
  const jd = julianDay(date);
  const objects = [];

  for (const star of visibleStars(date, latitude, longitude, 0)) {
    objects.push({ id: `star:${star.id}`, name: star.name, kind: 'star', azimuth: star.azimuth, elevation: star.elevation, magnitude: star.magnitude, detail: `${star.bayer} · ${star.constellation}` });
  }
  for (const planet of visiblePlanets(date, latitude, longitude, 0)) {
    objects.push({ id: `planet:${planet.id}`, name: planet.name, kind: 'planet', azimuth: planet.azimuth, elevation: planet.elevation, magnitude: planet.magnitude, detail: 'Planet' });
  }
  const sun = sunHorizontal(latitude, longitude, jd);
  if (sun.elevation >= 0) {
    objects.push({ id: 'sun', name: 'Sun', kind: 'sun', azimuth: sun.azimuth, elevation: sun.elevation, magnitude: null, detail: 'Sun' });
  }
  const moon = moonHorizontal(latitude, longitude, jd);
  if (moon.elevation >= 0) {
    objects.push({ id: 'moon', name: 'Moon', kind: 'moon', azimuth: moon.azimuth, elevation: moon.elevation, magnitude: null, detail: 'Moon' });
  }
  const gd = observerGd(observer);
  for (const snapshot of tracked) {
    const look = lookAt(snapshot, gd, date);
    if (!look || look.elevation < 0) continue;
    objects.push({ id: `sat:${snapshot.noradID}`, name: snapshot.name, kind: 'satellite', azimuth: look.azimuth, elevation: look.elevation, magnitude: null, detail: `Tracked satellite · ${snapshot.noradID}` });
  }
  return objects;
}

export function skyChartTracks(from, to, observer, tracked) {
  if (!(to > from) || tracked.length === 0) return [];
  const gd = observerGd(observer);
  const stepMs = 120000;
  const result = [];
  for (const snapshot of tracked) {
    const runs = [];
    let current = [];
    for (let date = from; date <= to; date += stepMs) {
      const look = lookAt(snapshot, gd, date);
      if (!look) continue;
      if (look.elevation > 0) {
        current.push({ time: date, azimuth: look.azimuth, elevation: look.elevation, range: look.range });
      } else {
        if (current.length > 1) runs.push(current);
        current = [];
      }
    }
    if (current.length > 1) runs.push(current);
    if (runs.length > 0) result.push({ id: snapshot.noradID, name: snapshot.name, runs });
  }
  return result;
}

// MARK: - Tonight's sky

export function nightReport(now, observer, tracked) {
  const latitude = observer.latitude;
  const longitude = observer.longitude;
  const jd = julianDay(now);
  const sun = sunHorizontal(latitude, longitude, jd);
  const moon = moonHorizontal(latitude, longitude, jd);
  const sunRise = sunRiseSet(now, latitude, longitude);
  const moonRise = moonRiseSet(now, latitude, longitude);
  const twilight = twilightTimes(now, latitude, longitude);
  const darkness = darknessWindow(now, latitude, longitude);

  const starTime = darkness ? darkness.start + (darkness.end - darkness.start) / 2 : now + 3 * 3600 * 1000;
  const stars = visibleStars(starTime, latitude, longitude, 10);
  const planets = visiblePlanets(starTime, latitude, longitude, 10);

  const end = now + 24 * 3600 * 1000;
  const passes = [];
  for (const snapshot of tracked) {
    const found = predictPasses(snapshot, observer, now, end);
    for (const pass of found) {
      passes.push({
        satellite: snapshot.name,
        noradID: snapshot.noradID,
        aos: pass.aos,
        culmination: pass.culmination,
        maxElevation: pass.maxElevation,
        sunElevation: pass.sunElevation,
        isSunlit: pass.isSunlit,
        light: Light.category(pass.sunElevation),
        get isSunlitPass() { return this.isSunlit && this.light === 'darkness'; }
      });
    }
  }
  passes.sort((a, b) => a.aos - b.aos);

  return {
    computedAt: now,
    sun,
    moon,
    sunRiseSet: sunRise,
    moonRiseSet: moonRise,
    twilight,
    darkness,
    starTime,
    stars,
    planets,
    passes,
    trackedCount: tracked.length,
    get nextPass() { return passes[0] ?? null; },
    get passesInDarkness() { return passes.filter((p) => p.light === 'darkness').length; },
    get sunlitPasses() { return passes.filter((p) => p.isSunlitPass).length; }
  };
}

// MARK: - Pointing angles

export const PointingMath = {
  delta(azimuth, aimAzimuth) {
    let difference = (azimuth - aimAzimuth) % 360;
    if (difference > 180) difference -= 360;
    if (difference <= -180) difference += 360;
    return difference;
  },
  separation(azimuth, elevation, aimAzimuth, aimElevation) {
    const az1 = azimuth * Math.PI / 180;
    const el1 = elevation * Math.PI / 180;
    const az2 = aimAzimuth * Math.PI / 180;
    const el2 = aimElevation * Math.PI / 180;
    const dot = Math.sin(el1) * Math.sin(el2) + Math.cos(el1) * Math.cos(el2) * Math.cos(az1 - az2);
    return Math.acos(Math.min(1, Math.max(-1, dot))) * 180 / Math.PI;
  }
};

export { SUN_HORIZON_DEGREES, MOON_HORIZON_DEGREES, DARKNESS_DEGREES };
