// Orbital and celestial math: SGP4/SDP4 propagation (via satellite.js),
// local sky positions for satellites, stars, the sun, the moon and the five
// naked-eye planets, plus rise/set and twilight crossings.

const S = globalThis.satellite;

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;

export function julianDay(date) {
  return new Date(date).getTime() / 86400000 + 2440587.5;
}

export function gmstDegrees(julianDayValue) {
  const n = julianDayValue - 2451545.0;
  const gmst = 280.46061837 + 360.98564736629 * n;
  return gmst % 360;
}

export function unitECEF(latitude, longitude) {
  const lat = latitude * DEG;
  const lon = longitude * DEG;
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}

export function sunDirection(jd) {
  const n = jd - 2451545.0;
  const meanLongitude = 280.460 + 0.9856474 * n;
  const meanAnomaly = (357.528 + 0.9856003 * n) * DEG;
  const eclipticLongitude = (meanLongitude + 1.915 * Math.sin(meanAnomaly) + 0.020 * Math.sin(2 * meanAnomaly)) * DEG;
  const obliquity = (23.439 - 0.0000004 * n) * DEG;
  const x = Math.cos(eclipticLongitude);
  const y = Math.cos(obliquity) * Math.sin(eclipticLongitude);
  const z = Math.sin(obliquity) * Math.sin(eclipticLongitude);
  const theta = gmstDegrees(jd) * DEG;
  const ex = x * Math.cos(theta) + y * Math.sin(theta);
  const ey = -x * Math.sin(theta) + y * Math.cos(theta);
  const len = Math.hypot(ex, ey, z) || 1;
  return [ex / len, ey / len, z / len];
}

// MARK: - Satellites

const satrecCache = new Map();

export function satrecFor(snapshot) {
  const key = `${snapshot.noradID}|${snapshot.line2}`;
  if (satrecCache.has(key)) return satrecCache.get(key);
  let satrec = null;
  try {
    satrec = S.twoline2satrec(snapshot.line1, snapshot.line2);
    if (satrec && satrec.error) satrec = null;
  } catch {
    satrec = null;
  }
  satrecCache.set(key, satrec);
  if (satrecCache.size > 4000) satrecCache.clear();
  return satrec;
}

export function clearSatrecCache() {
  satrecCache.clear();
}

export function propagateAt(snapshot, date) {
  const satrec = satrecFor(snapshot);
  if (!satrec) return null;
  try {
    const pv = S.propagate(satrec, new Date(date));
    if (!pv || !pv.position) return null;
    return pv;
  } catch {
    return null;
  }
}

export function geoAt(snapshot, date) {
  const pv = propagateAt(snapshot, date);
  if (!pv) return null;
  try {
    const gmst = S.gstime(new Date(date));
    const gd = S.eciToGeodetic(pv.position, gmst);
    return { lat: S.degreesLat(gd.latitude), lon: S.degreesLong(gd.longitude), alt: gd.height };
  } catch {
    return null;
  }
}

export function observerGd(observer) {
  return {
    longitude: S.radiansLong(observer.longitude),
    latitude: S.radiansLat(observer.latitude),
    height: (observer.altitudeMeters || 0) / 1000
  };
}

export function liveState(snapshot, observer, date) {
  const pv = propagateAt(snapshot, date);
  if (!pv) return null;
  try {
    const gmst = S.gstime(new Date(date));
    const ecf = S.eciToEcf(pv.position, gmst);
    const look = S.ecfToLookAngles(observerGd(observer), ecf);
    const gd = S.eciToGeodetic(pv.position, gmst);
    return {
      azimuth: (((look.azimuth * RAD) % 360) + 360) % 360,
      elevation: look.elevation * RAD,
      range: look.rangeSat,
      altitude: gd.height,
      speed: Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z),
      subLatitude: S.degreesLat(gd.latitude),
      subLongitude: S.degreesLong(gd.longitude)
    };
  } catch {
    return null;
  }
}

export function elevationOf(snapshot, observer, date) {
  const state = liveState(snapshot, observer, date);
  return state ? state.elevation : null;
}

// MARK: - Sunlight

const SHADOW_RADIUS_KM = 6378.137;

export function isSunlitPosition(position, sunDir) {
  const along = position[0] * sunDir[0] + position[1] * sunDir[1] + position[2] * sunDir[2];
  if (along >= 0) return true;
  const ox = position[0] - along * sunDir[0];
  const oy = position[1] - along * sunDir[1];
  const oz = position[2] - along * sunDir[2];
  return Math.hypot(ox, oy, oz) > SHADOW_RADIUS_KM;
}

export function isSunlit(latitude, longitude, altitudeKm, jd) {
  const radial = SHADOW_RADIUS_KM + altitudeKm;
  const unit = unitECEF(latitude, longitude);
  return isSunlitPosition([unit[0] * radial, unit[1] * radial, unit[2] * radial], sunDirection(jd));
}

// MARK: - Local sky positions

export function ecefDirection(raDegrees, decDegrees, jd) {
  const ra = raDegrees * DEG;
  const dec = decDegrees * DEG;
  const x = Math.cos(dec) * Math.cos(ra);
  const y = Math.cos(dec) * Math.sin(ra);
  const z = Math.sin(dec);
  const theta = gmstDegrees(jd) * DEG;
  return [x * Math.cos(theta) + y * Math.sin(theta), -x * Math.sin(theta) + y * Math.cos(theta), z];
}

export function horizontalOf(ecef, latitude, longitude) {
  const lat = latitude * DEG;
  const lon = longitude * DEG;
  const east = -Math.sin(lon) * ecef[0] + Math.cos(lon) * ecef[1];
  const north = -Math.sin(lat) * Math.cos(lon) * ecef[0] - Math.sin(lat) * Math.sin(lon) * ecef[1] + Math.cos(lat) * ecef[2];
  const up = Math.cos(lat) * Math.cos(lon) * ecef[0] + Math.cos(lat) * Math.sin(lon) * ecef[1] + Math.sin(lat) * ecef[2];
  let azimuth = Math.atan2(east, north) * RAD;
  if (azimuth < 0) azimuth += 360;
  const elevation = Math.asin(Math.min(1, Math.max(-1, up))) * RAD;
  return { azimuth, elevation };
}

export function sunHorizontal(latitude, longitude, jd) {
  return horizontalOf(sunDirection(jd), latitude, longitude);
}

export function moonDirection(jd) {
  const d = jd - 2451543.5;
  const node = (125.1228 - 0.0529538083 * d) * DEG;
  const inclination = 5.1454 * DEG;
  const perigee = (318.0634 + 0.1643573223 * d) * DEG;
  const axis = 60.2666;
  const eccentricity = 0.054900;
  const meanAnomaly = (115.3654 + 13.0649929509 * d) * DEG;

  let eccentricAnomaly = meanAnomaly;
  for (let i = 0; i < 6; i += 1) {
    eccentricAnomaly -= (eccentricAnomaly - eccentricity * Math.sin(eccentricAnomaly) - meanAnomaly) /
      (1 - eccentricity * Math.cos(eccentricAnomaly));
  }
  const xv = axis * (Math.cos(eccentricAnomaly) - eccentricity);
  const yv = axis * (Math.sqrt(1 - eccentricity * eccentricity) * Math.sin(eccentricAnomaly));
  const trueAnomaly = Math.atan2(yv, xv);
  const distance = Math.hypot(xv, yv);

  const argument = trueAnomaly + perigee;
  const xh = distance * (Math.cos(node) * Math.cos(argument) - Math.sin(node) * Math.sin(argument) * Math.cos(inclination));
  const yh = distance * (Math.sin(node) * Math.cos(argument) + Math.cos(node) * Math.sin(argument) * Math.cos(inclination));
  const zh = distance * Math.sin(argument) * Math.sin(inclination);

  let longitude = Math.atan2(yh, xh);
  let latitude = Math.atan2(zh, Math.hypot(xh, yh));

  const sunMeanLongitude = (280.460 + 0.9856474 * d) * DEG;
  const sunMeanAnomaly = (357.528 + 0.9856003 * d) * DEG;
  const moonMeanLongitude = node + perigee + meanAnomaly;
  const elongation = moonMeanLongitude - sunMeanLongitude;
  const argumentOfLatitude = moonMeanLongitude - node;
  const moonMeanAnomaly = meanAnomaly;

  longitude += (-1.274 * Math.sin(moonMeanAnomaly - 2 * elongation)
    + 0.658 * Math.sin(2 * elongation)
    - 0.186 * Math.sin(sunMeanAnomaly)
    - 0.059 * Math.sin(2 * moonMeanAnomaly - 2 * elongation)
    - 0.057 * Math.sin(moonMeanAnomaly - 2 * elongation + sunMeanAnomaly)
    + 0.053 * Math.sin(moonMeanAnomaly + 2 * elongation)
    + 0.046 * Math.sin(2 * elongation - sunMeanAnomaly)
    + 0.041 * Math.sin(moonMeanAnomaly - sunMeanAnomaly)
    - 0.035 * Math.sin(elongation)
    - 0.031 * Math.sin(moonMeanAnomaly + sunMeanAnomaly)
    - 0.015 * Math.sin(2 * argumentOfLatitude - 2 * elongation)
    + 0.011 * Math.sin(moonMeanAnomaly - 4 * elongation)) * DEG;
  latitude += (-0.173 * Math.sin(argumentOfLatitude - 2 * elongation)
    - 0.055 * Math.sin(moonMeanAnomaly - argumentOfLatitude - 2 * elongation)
    - 0.046 * Math.sin(moonMeanAnomaly + argumentOfLatitude - 2 * elongation)
    + 0.033 * Math.sin(argumentOfLatitude + 2 * elongation)
    + 0.017 * Math.sin(2 * moonMeanAnomaly + argumentOfLatitude)) * DEG;

  const obliquity = 23.4393 * DEG;
  const x = Math.cos(longitude) * Math.cos(latitude);
  const y = Math.sin(longitude) * Math.cos(latitude);
  const z = Math.sin(latitude);
  const xe = x;
  const ye = y * Math.cos(obliquity) - z * Math.sin(obliquity);
  const ze = y * Math.sin(obliquity) + z * Math.cos(obliquity);
  const theta = gmstDegrees(jd) * DEG;
  const ex = xe * Math.cos(theta) + ye * Math.sin(theta);
  const ey = -xe * Math.sin(theta) + ye * Math.cos(theta);
  const len = Math.hypot(ex, ey, ze) || 1;
  return [ex / len, ey / len, ze / len];
}

export function moonHorizontal(latitude, longitude, jd) {
  return horizontalOf(moonDirection(jd), latitude, longitude);
}

export const SUN_HORIZON_DEGREES = -0.833;
export const MOON_HORIZON_DEGREES = 0.125;
export const DARKNESS_DEGREES = -6.0;

export function sunElevation(latitude, longitude, date) {
  return sunHorizontal(latitude, longitude, julianDay(date)).elevation;
}

export function moonElevation(latitude, longitude, date) {
  return moonHorizontal(latitude, longitude, julianDay(date)).elevation;
}

export function crossings(value, threshold, start, end, stepSeconds, rising) {
  const results = [];
  const stepMs = stepSeconds * 1000;
  let previousDate = start;
  let previous = value(start) - threshold;
  for (let date = start + stepMs; date <= end; date += stepMs) {
    const current = value(date) - threshold;
    if (rising && previous <= 0 && current > 0) {
      results.push(bisect(value, threshold, previousDate, date, true));
    } else if (!rising && previous >= 0 && current < 0) {
      results.push(bisect(value, threshold, previousDate, date, false));
    }
    previousDate = date;
    previous = current;
  }
  return results;
}

function bisect(value, threshold, lowInput, highInput, rising) {
  let low = lowInput;
  let high = highInput;
  for (let i = 0; i < 12; i += 1) {
    const middle = low + (high - low) / 2;
    const above = value(middle) > threshold;
    if (above === rising) high = middle;
    else low = middle;
  }
  return high;
}

export function riseSet(elevation, threshold, now) {
  const end = now + 24 * 3600 * 1000;
  const rise = crossings(elevation, threshold, now, end, 300, true)[0] ?? null;
  const set = crossings(elevation, threshold, now, end, 300, false)[0] ?? null;
  return { rise, set };
}

export function sunRiseSet(now, latitude, longitude) {
  return riseSet((date) => sunElevation(latitude, longitude, date), SUN_HORIZON_DEGREES, now);
}

export function moonRiseSet(now, latitude, longitude) {
  return riseSet((date) => moonElevation(latitude, longitude, date), MOON_HORIZON_DEGREES, now);
}

export function twilightTimes(now, latitude, longitude) {
  const end = now + 24 * 3600 * 1000;
  const sun = (date) => sunElevation(latitude, longitude, date);
  const next = (rising, threshold) => crossings(sun, threshold, now, end, 300, rising)[0] ?? null;
  return {
    civilDusk: next(false, -6),
    nauticalDusk: next(false, -12),
    astronomicalDusk: next(false, -18),
    astronomicalDawn: next(true, -18),
    nauticalDawn: next(true, -12),
    civilDawn: next(true, -6),
    sunrise: next(true, SUN_HORIZON_DEGREES),
    sunset: next(false, SUN_HORIZON_DEGREES)
  };
}

export function darknessWindow(now, latitude, longitude) {
  const end = now + 24 * 3600 * 1000;
  const sun = (date) => sunElevation(latitude, longitude, date);
  const dawn = crossings(sun, DARKNESS_DEGREES, now, end, 300, true)[0] ?? null;
  if (sun(now) < DARKNESS_DEGREES) {
    return dawn ? { start: now, end: dawn } : null;
  }
  const dusk = crossings(sun, DARKNESS_DEGREES, now, end, 300, false)[0] ?? null;
  if (!dusk || !dawn || dawn <= dusk) return null;
  return { start: dusk, end: dawn };
}

// MARK: - Stars

const STAR_DATA = `
Sirius|Alpha|Canis Major|-1.44|6.7525|-16.7161
Canopus|Alpha|Carina|-0.62|6.3992|-52.6957
Arcturus|Alpha|Boötes|-0.05|14.2610|19.1824
Rigil Kentaurus|Alpha¹|Centaurus|-0.01|14.6608|-60.8340
Vega|Alpha|Lyra|0.03|18.6156|38.7837
Capella|Alpha|Auriga|0.08|5.2782|45.9980
Rigel|Beta|Orion|0.18|5.2423|-8.2016
Procyon|Alpha|Canis Minor|0.40|7.6550|5.2250
Achernar|Alpha|Eridanus|0.45|1.6286|-57.2368
Betelgeuse|Alpha|Orion|0.45|5.9195|7.4071
Hadar|Beta|Centaurus|0.61|14.0637|-60.3730
Altair|Alpha|Aquila|0.76|19.8464|8.8683
Acrux|Alpha¹|Crux|0.77|12.4433|-63.0991
Aldebaran|Alpha|Taurus|0.87|4.5987|16.5093
Spica|Alpha|Virgo|0.98|13.4199|-11.1613
Antares|Alpha|Scorpius|1.06|16.4901|-26.4320
Pollux|Beta|Gemini|1.16|7.7553|28.0262
Fomalhaut|Alpha|Piscis Austrinus|1.17|22.9608|-29.6222
Mimosa|Beta|Crux|1.25|12.7954|-59.6888
Deneb|Alpha|Cygnus|1.25|20.6905|45.2803
Toliman|Alpha²|Centaurus|1.35|14.6603|-60.8383
Regulus|Alpha|Leo|1.36|10.1395|11.9672
Adhara|Epsilon|Canis Major|1.50|6.9771|-28.9721
Castor|Alpha|Gemini|1.58|7.5766|31.8883
Gacrux|Gamma|Crux|1.59|12.5194|-57.1132
Shaula|Lambda|Scorpius|1.62|17.5601|-37.1038
Bellatrix|Gamma|Orion|1.64|5.4189|6.3497
Elnath|Beta|Taurus|1.65|5.4382|28.6075
Miaplacidus|Beta|Carina|1.67|9.2200|-69.7172
Alnilam|Epsilon|Orion|1.69|5.6036|-1.2019
Alnair|Alpha|Grus|1.73|22.1372|-46.9610
Alnitak|Zeta|Orion|1.74|5.6793|-1.9426
Gamma² Vel|Gamma²|Vela|1.75|8.1589|-47.3366
Alioth|Epsilon|Ursa Major|1.76|12.9005|55.9598
Mirfak|Alpha|Perseus|1.79|3.4054|49.8612
Kaus Australis|Epsilon|Sagittarius|1.79|18.4029|-34.3846
Dubhe|Alpha|Ursa Major|1.81|11.0622|61.7510
Wezen|Delta|Canis Major|1.83|7.1399|-26.3932
Alkaid|Eta|Ursa Major|1.85|13.7924|49.3133
Avior|Epsilon|Carina|1.86|8.3752|-59.5095
Sargas|Theta|Scorpius|1.86|17.6220|-42.9978
Menkalinan|Beta|Auriga|1.90|5.9921|44.9474
Atria|Alpha|Triangulum Australe|1.91|16.8111|-69.0277
Alhena|Gamma|Gemini|1.93|6.6285|16.3993
Alsephina|Delta|Vela|1.93|8.7451|-54.7088
Peacock|Alpha|Pavo|1.94|20.4275|-56.7351
Polaris|Alpha|Ursa Minor|1.97|2.5297|89.2641
Mirzam|Beta|Canis Major|1.98|6.3783|-17.9559
Alphard|Alpha|Hydra|1.99|9.4598|-8.6586
Hamal|Alpha|Aries|2.01|2.1196|23.4624
Algieba|Gamma¹|Leo|2.01|10.3329|19.8415
Diphda|Beta|Cetus|2.04|0.7265|-17.9866
Nunki|Sigma|Sagittarius|2.05|18.9211|-26.2967
Menkent|Theta|Centaurus|2.06|14.1114|-36.3700
Alpheratz|Alpha|Andromeda|2.07|0.1398|29.0904
Mirach|Beta|Andromeda|2.07|1.1622|35.6206
Saiph|Kappa|Orion|2.07|5.7959|-9.6696
Kochab|Beta|Ursa Minor|2.07|14.8451|74.1555
Tiaki|Beta|Grus|2.07|22.7111|-46.8846
Rasalhague|Alpha|Ophiuchus|2.08|17.5822|12.5600
Algol|Beta|Perseus|2.09|3.1361|40.9556
Almach|Gamma¹|Andromeda|2.10|2.0650|42.3297
Denebola|Beta|Leo|2.14|11.8177|14.5721
Cih|Gamma|Cassiopeia|2.15|0.9451|60.7167
Gamma Cen|Gamma|Centaurus|2.20|12.6920|-48.9599
Naos|Zeta|Puppis|2.21|8.0597|-40.0031
Aspidiske|Iota|Carina|2.21|9.2848|-59.2752
Alphecca|Alpha|Corona Borealis|2.22|15.5781|26.7147
Suhail|Lambda|Vela|2.23|9.1333|-43.4326
Mizar|Zeta|Ursa Major|2.23|13.3987|54.9254
Sadr|Gamma|Cygnus|2.23|20.3705|40.2567
Schedar|Alpha|Cassiopeia|2.24|0.6751|56.5373
Eltanin|Gamma|Draco|2.24|17.9434|51.4889
Mintaka|Delta|Orion|2.25|5.5334|-0.2991
Caph|Beta|Cassiopeia|2.28|0.1529|59.1498
Epsilon Cen|Epsilon|Centaurus|2.29|13.6648|-53.4664
Dschubba|Delta|Scorpius|2.29|16.0056|-22.6217
Larawag|Epsilon|Scorpius|2.29|16.8361|-34.2932
Alpha Lup|Alpha|Lupus|2.30|14.6988|-47.3882
Eta Cen|Eta|Centaurus|2.33|14.5918|-42.1578
Merak|Beta|Ursa Major|2.34|11.0307|56.3824
Izar|Epsilon|Boötes|2.35|14.7498|27.0742
Enif|Epsilon|Pegasus|2.38|21.7364|9.8750
Kappa Sco|Kappa|Scorpius|2.39|17.7081|-39.0300
Ankaa|Alpha|Phoenix|2.40|0.4381|-42.3060
Phecda|Gamma|Ursa Major|2.41|11.8972|53.6948
Sabik|Eta|Ophiuchus|2.43|17.1730|-15.7249
Scheat|Beta|Pegasus|2.44|23.0629|28.0828
Aludra|Eta|Canis Major|2.45|7.4016|-29.3031
Alderamin|Alpha|Cepheus|2.45|21.3096|62.5856
Markeb|Kappa|Vela|2.47|9.3686|-55.0107
Aljanah|Epsilon|Cygnus|2.48|20.7702|33.9703
Markab|Alpha|Pegasus|2.49|23.0793|15.2053
Menkar|Alpha|Cetus|2.54|3.0380|4.0897
Zeta Oph|Zeta|Ophiuchus|2.54|16.6193|-10.5671
Zeta Cen|Zeta|Centaurus|2.55|13.9257|-47.2884
Zosma|Delta|Leo|2.56|11.2351|20.5237
Acrab|Beta¹|Scorpius|2.56|16.0906|-19.8055
Arneb|Alpha|Lepus|2.58|5.5455|-17.8223
Delta Cen|Delta|Centaurus|2.58|12.1393|-50.7224
Gienah|Gamma|Corvus|2.58|12.2634|-17.5419
Ascella|Zeta|Sagittarius|2.60|19.0435|-29.8801
Zubeneschamali|Beta|Libra|2.61|15.2834|-9.3829
Unukalhai|Alpha|Serpens|2.63|15.7378|6.4256
Sheratan|Beta|Aries|2.64|1.9107|20.8080
Phact|Alpha|Columba|2.65|5.6608|-34.0741
Mahasim|Theta|Auriga|2.65|5.9954|37.2126
Kraz|Beta|Corvus|2.65|12.5731|-23.3968
Ruchbah|Delta|Cassiopeia|2.66|1.4302|60.2353
Muphrid|Eta|Boötes|2.68|13.9114|18.3977
Beta Lup|Beta|Lupus|2.68|14.9755|-43.1340
Hassaleh|Iota|Auriga|2.69|4.9499|33.1661
Mu Vel|Mu|Vela|2.69|10.7795|-49.4203
Alpha Mus|Alpha|Musca|2.69|12.6197|-69.1356
Lesath|Upsilon|Scorpius|2.70|17.5127|-37.2958
`.trim().split('\n').map((line) => {
  const [name, bayer, constellation, magnitude, raHours, decDegrees] = line.split('|');
  return { name, bayer, constellation, magnitude: Number(magnitude), raHours: Number(raHours), decDegrees: Number(decDegrees) };
});

export const StarCatalog = { stars: STAR_DATA };

export function starHorizontal(star, latitude, longitude, jd) {
  return horizontalOf(ecefDirection(star.raHours * 15, star.decDegrees, jd), latitude, longitude);
}

export function visibleStars(date, latitude, longitude, minimumElevation) {
  const jd = julianDay(date);
  return STAR_DATA.map((star) => {
    const position = starHorizontal(star, latitude, longitude, jd);
    return {
      id: star.name,
      name: star.name,
      bayer: star.bayer,
      constellation: star.constellation,
      magnitude: star.magnitude,
      azimuth: position.azimuth,
      elevation: position.elevation
    };
  }).filter((star) => star.elevation >= minimumElevation).sort((a, b) => a.magnitude - b.magnitude);
}

export function starDirections(jd) {
  return STAR_DATA.map((star) => ecefDirection(star.raHours * 15, star.decDegrees, jd));
}

// MARK: - Planets (Schlyter's low-precision Keplerian elements)

const PLANETS = ['mercury', 'venus', 'mars', 'jupiter', 'saturn'];
const PLANET_NAMES = { mercury: 'Mercury', venus: 'Venus', mars: 'Mars', jupiter: 'Jupiter', saturn: 'Saturn' };

function planetElements(planet, d) {
  switch (planet) {
    case 'mercury':
      return { node: 48.3313 + 3.24587e-5 * d, inclination: 7.0047 + 5.00e-8 * d, perihelion: 29.1241 + 1.01444e-5 * d, axis: 0.387098, eccentricity: 0.205635 + 5.59e-10 * d, meanAnomaly: 168.6562 + 4.0923344368 * d };
    case 'venus':
      return { node: 76.6799 + 2.46590e-5 * d, inclination: 3.3946 + 2.75e-8 * d, perihelion: 54.8910 + 1.38374e-5 * d, axis: 0.723330, eccentricity: 0.006773 - 1.302e-9 * d, meanAnomaly: 48.0052 + 1.6021302244 * d };
    case 'mars':
      return { node: 49.5574 + 2.11081e-5 * d, inclination: 1.8497 - 1.78e-8 * d, perihelion: 286.5016 + 2.92961e-5 * d, axis: 1.523688, eccentricity: 0.093405 + 2.516e-9 * d, meanAnomaly: 18.6021 + 0.5240207766 * d };
    case 'jupiter':
      return { node: 100.4542 + 2.76854e-5 * d, inclination: 1.3030 - 1.557e-7 * d, perihelion: 273.8777 + 1.64505e-5 * d, axis: 5.20256, eccentricity: 0.048498 + 4.469e-9 * d, meanAnomaly: 19.8950 + 0.0830853001 * d };
    default:
      return { node: 113.6634 + 2.38980e-5 * d, inclination: 2.4886 - 1.081e-7 * d, perihelion: 339.3939 + 2.97661e-5 * d, axis: 9.55475, eccentricity: 0.055546 - 9.499e-9 * d, meanAnomaly: 316.9670 + 0.0334442282 * d };
  }
}

function sunEcliptic(d) {
  const perihelion = (282.9404 + 4.70935e-5 * d) * DEG;
  const meanAnomaly = (356.0470 + 0.9856002585 * d) * DEG;
  const eccentricity = 0.016709 - 1.151e-9 * d;
  const eccentricAnomaly = meanAnomaly + eccentricity * Math.sin(meanAnomaly) * (1 + eccentricity * Math.cos(meanAnomaly));
  const xv = Math.cos(eccentricAnomaly) - eccentricity;
  const yv = Math.sqrt(1 - eccentricity * eccentricity) * Math.sin(eccentricAnomaly);
  const trueAnomaly = Math.atan2(yv, xv);
  const distance = Math.hypot(xv, yv);
  const longitude = trueAnomaly + perihelion;
  return { x: distance * Math.cos(longitude), y: distance * Math.sin(longitude), distance };
}

function planetMagnitude(planet, heliocentric, geocentric, phaseAngle) {
  const base = 5 * Math.log10(Math.max(1e-9, heliocentric * geocentric));
  switch (planet) {
    case 'mercury': return -0.42 + base + 0.0380 * phaseAngle - 0.000273 * phaseAngle ** 2 + 0.000002 * phaseAngle ** 3;
    case 'venus': return -4.40 + base + 0.0009 * phaseAngle + 0.000239 * phaseAngle ** 2 - 0.00000065 * phaseAngle ** 3;
    case 'mars': return -1.52 + base + 0.016 * phaseAngle;
    case 'jupiter': return -9.40 + base + 0.0005 * phaseAngle;
    default: return -8.88 + base;
  }
}

function computePlanet(planet, jd) {
  const d = jd - 2451543.5;
  const el = planetElements(planet, d);
  const meanAnomaly = (((el.meanAnomaly % 360) + 360) % 360) * DEG;
  let eccentricAnomaly = meanAnomaly;
  for (let i = 0; i < 8; i += 1) {
    const residual = eccentricAnomaly - el.eccentricity * Math.sin(eccentricAnomaly) - meanAnomaly;
    const slope = 1 - el.eccentricity * Math.cos(eccentricAnomaly);
    eccentricAnomaly -= residual / slope;
  }
  const cosE = Math.cos(eccentricAnomaly);
  const sinE = Math.sin(eccentricAnomaly);
  const xv = el.axis * (cosE - el.eccentricity);
  const yv = el.axis * Math.sqrt(1 - el.eccentricity * el.eccentricity) * sinE;
  const trueAnomaly = Math.atan2(yv, xv);
  const heliocentricDistance = Math.hypot(xv, yv);

  const node = el.node * DEG;
  const inclination = el.inclination * DEG;
  const argument = trueAnomaly + el.perihelion * DEG;
  const xh = heliocentricDistance * (Math.cos(node) * Math.cos(argument) - Math.sin(node) * Math.sin(argument) * Math.cos(inclination));
  const yh = heliocentricDistance * (Math.sin(node) * Math.cos(argument) + Math.cos(node) * Math.sin(argument) * Math.cos(inclination));
  const zh = heliocentricDistance * Math.sin(argument) * Math.sin(inclination);

  const sun = sunEcliptic(d);
  const xg = xh + sun.x;
  const yg = yh + sun.y;
  const zg = zh;

  let longitude = Math.atan2(yg, xg);
  let latitude = Math.atan2(zg, Math.hypot(xg, yg));

  const jupiterAnomaly = (19.8950 + 0.0830853001 * d) * DEG;
  const saturnAnomaly = (316.9670 + 0.0334442282 * d) * DEG;
  const deg = DEG;
  if (planet === 'jupiter') {
    let perturbation = -0.332 * Math.sin(2 * jupiterAnomaly - 5 * saturnAnomaly - 67.6 * deg);
    perturbation -= 0.056 * Math.sin(2 * jupiterAnomaly - 2 * saturnAnomaly + 21 * deg);
    perturbation += 0.042 * Math.sin(3 * jupiterAnomaly - 5 * saturnAnomaly + 21 * deg);
    perturbation -= 0.036 * Math.sin(jupiterAnomaly - 2 * saturnAnomaly);
    perturbation += 0.022 * Math.cos(jupiterAnomaly - saturnAnomaly);
    perturbation += 0.023 * Math.sin(2 * jupiterAnomaly - 3 * saturnAnomaly + 52 * deg);
    perturbation -= 0.016 * Math.sin(jupiterAnomaly - 5 * saturnAnomaly - 69 * deg);
    longitude += perturbation * deg;
  } else if (planet === 'saturn') {
    let perturbation = 0.812 * Math.sin(2 * jupiterAnomaly - 5 * saturnAnomaly - 67.6 * deg);
    perturbation -= 0.229 * Math.cos(2 * jupiterAnomaly - 4 * saturnAnomaly - 2 * deg);
    perturbation += 0.119 * Math.sin(jupiterAnomaly - 2 * saturnAnomaly - 3 * deg);
    perturbation += 0.046 * Math.sin(2 * jupiterAnomaly - 6 * saturnAnomaly - 69 * deg);
    perturbation += 0.014 * Math.sin(jupiterAnomaly - 3 * saturnAnomaly + 32 * deg);
    longitude += perturbation * deg;

    let latitudePerturbation = -0.020 * Math.cos(2 * jupiterAnomaly - 4 * saturnAnomaly - 2 * deg);
    latitudePerturbation += 0.018 * Math.sin(2 * jupiterAnomaly - 6 * saturnAnomaly - 49 * deg);
    latitude += latitudePerturbation * deg;
  }

  const obliquity = (23.4393 - 3.563e-7 * d) * DEG;
  const xe = Math.cos(longitude) * Math.cos(latitude);
  const ye = Math.sin(longitude) * Math.cos(latitude) * Math.cos(obliquity) - Math.sin(latitude) * Math.sin(obliquity);
  const ze = Math.sin(longitude) * Math.cos(latitude) * Math.sin(obliquity) + Math.sin(latitude) * Math.cos(obliquity);
  const theta = gmstDegrees(jd) * DEG;
  const ex = xe * Math.cos(theta) + ye * Math.sin(theta);
  const ey = -xe * Math.sin(theta) + ye * Math.cos(theta);
  const len = Math.hypot(ex, ey, ze) || 1;

  const geocentricDistance = Math.hypot(xg, yg, zg);
  const cosPhase = (heliocentricDistance ** 2 + geocentricDistance ** 2 - sun.distance ** 2) /
    Math.max(1e-9, 2 * heliocentricDistance * geocentricDistance);
  const phaseAngle = Math.acos(Math.min(1, Math.max(-1, cosPhase))) * RAD;
  return {
    direction: [ex / len, ey / len, ze / len],
    magnitude: planetMagnitude(planet, heliocentricDistance, geocentricDistance, phaseAngle)
  };
}

export function visiblePlanets(date, latitude, longitude, minimumElevation) {
  const jd = julianDay(date);
  return PLANETS.map((planet) => {
    const computed = computePlanet(planet, jd);
    const position = horizontalOf(computed.direction, latitude, longitude);
    return { id: PLANET_NAMES[planet], name: PLANET_NAMES[planet], magnitude: computed.magnitude, azimuth: position.azimuth, elevation: position.elevation };
  }).filter((planet) => planet.elevation >= minimumElevation).sort((a, b) => a.magnitude - b.magnitude);
}

export function planetHorizontal(planet, latitude, longitude, jd) {
  return horizontalOf(computePlanet(planet, jd).direction, latitude, longitude);
}

export function planetDirections(jd) {
  return PLANETS.map((planet) => computePlanet(planet, jd).direction);
}

// MARK: - Moonrise / moon set helpers used by the pointing overlay

export function celestialObjectsAt(date, latitude, longitude, minimumElevation) {
  const stars = visibleStars(date, latitude, longitude, minimumElevation);
  const planets = visiblePlanets(date, latitude, longitude, minimumElevation);
  return { stars, planets };
}
