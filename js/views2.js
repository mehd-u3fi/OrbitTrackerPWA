// Globe, pointing, sky chart, night sky, pedestal, log, stations, station
// comparison and backup screens.

import { h, esc, Fmt, Icons, toast, openSheet } from './format.js';
import { Store, uuid } from './store.js';
import {
  liveState, geoAt, sunDirection, julianDay, gmstDegrees, unitECEF,
  starDirections, planetDirections, visibleStars, visiblePlanets,
  starHorizontal, horizontalOf, ecefDirection, moonHorizontal, sunHorizontal
} from './astro.js';
import {
  passesAround, predictPasses, orbitalPeriodMinutes, PointingMath, Light,
  nightReport, skyChartObjects, skyChartTracks, SKY_CHART_SPAN,
  skyChartObjects as chartObjects
} from './passes.js';
import {
  fetchForecast, cachedForecast, forecastHour, forecastQuality, skyQuality,
  fetchObservations, currentLocation, rescheduleAlerts,
  makeBackup, decodeBackup, restoreBackup, downloadTextFile,
  frequencySearchMatches, transmitterFrequency
} from './services.js';
import { drawPolarPlot } from './charts.js';
import { GlobeRenderer, PointBatch, M4 } from './globe.js';
import { storageKind, storagePersisted, requestPersistentStorage, storageEstimate, flushStorage } from './storage.js';

const EARTH_RADIUS_KM = 6371;

const Screens = {};

export function registerSkyScreens(target) {
  Object.assign(target, Screens);
}

function scenePoint(lat, lon, altKm) {
  const unit = unitECEF(lat, lon);
  const radial = (EARTH_RADIUS_KM + altKm) / EARTH_RADIUS_KM;
  return [unit[0] * radial, unit[2] * radial, -unit[1] * radial];
}

function sceneDirection(vector) {
  return [vector[0], vector[2], -vector[1]];
}

// MARK: - Globe

Screens.globe = {
  title: 'Globe',
  flush: true,
  stage: true,
  leadingActions: (params, ctx) => [{ icon: Icons.moon, label: "Tonight's sky", handler: () => ctx.push('nightSky') }],
  actions: (params, ctx) => [{ icon: Icons.list, label: 'Select satellite', handler: () => openGlobePicker(ctx, null) }],
  build(content, params, ctx) {
    const stage = h(`<div class="stage">
      <canvas data-globe></canvas>
      <canvas data-labels style="pointer-events:none"></canvas>
      <div class="overlay-top">
        <div class="panel" data-top></div>
      </div>
      <div class="overlay-bottom">
        <div class="panel" data-bottom>
          <div class="row" style="gap:10px">
            <span class="semibold mono" data-time></span>
            <span class="caption muted mono grow" data-offset></span>
            <button class="icon-btn" data-play aria-label="Play">${Icons.play}</button>
            <button class="chip" data-rate>1×</button>
          </div>
          <input type="range" data-slider min="-2700" max="5400" step="1" value="0">
          <div class="row between tiny muted mono"><span>−45 min</span><span>now</span><span>+90 min</span></div>
        </div>
      </div>
    </div>`);
    content.appendChild(stage);

    const globeCanvas = stage.querySelector('[data-globe]');
    const labelCanvas = stage.querySelector('[data-labels]');
    const topPanel = stage.querySelector('[data-top]');
    const timeEl = stage.querySelector('[data-time]');
    const offsetEl = stage.querySelector('[data-offset]');
    const slider = stage.querySelector('[data-slider]');
    const playButton = stage.querySelector('[data-play]');
    const rateButton = stage.querySelector('[data-rate]');

    const renderer = new GlobeRenderer(globeCanvas, labelCanvas);
    const initialStation = Store.defaultStation();
    renderer.yaw = initialStation ? 90 + initialStation.longitude : 90;
    renderer.pitch = 24;
    const satellitePoints = new PointBatch();
    const celestialPoints = new PointBatch();
    const markerPoints = new PointBatch();

    let clock = Date.now();
    let offset = 0;
    let playbackRate = null;
    let rate = 1;
    let selectedID = params.noradID || null;
    let passes = [];
    let lastRefresh = 0;
    let lastOffset = 0;
    let stopped = false;

    // Update the picker action so it opens with the current selection.
    ctx.onCleanup(() => { stopped = true; });

    function station() {
      return Store.defaultStation();
    }

    function selectedRecord() {
      return selectedID ? Store.satellite(selectedID) : null;
    }

    function offsetLabel() {
      if (Math.abs(offset) < 0.5) return 'now';
      const minutes = Math.round(offset / 60);
      return minutes >= 0 ? `+${minutes} min` : `−${Math.abs(minutes)} min`;
    }

    function reloadPasses() {
      passes = [];
      const record = selectedRecord();
      const st = station();
      if (!record || !st) return;
      passes = passesAround(Store.snapshotOf(record), Store.observer(st), Date.now());
    }

    function relevantPass(date) {
      const current = passes.find((pass) => pass.contains(date));
      if (current) return current;
      const next = passes.find((pass) => pass.aos > date);
      if (next) return next;
      const ended = [...passes].reverse().find((pass) => pass.los < date);
      return ended || null;
    }

    function renderTopPanel(date) {
      const record = selectedRecord();
      if (!record) {
        topPanel.innerHTML = `<div class="caption muted">${station() ? 'Select a satellite to follow its orbit and passes' : 'Select a satellite to follow its orbit · set a default ground station for passes'}</div>`;
        return;
      }
      const geo = geoAt(Store.snapshotOf(record), date);
      const pass = relevantPass(date);
      let passText = 'No pass in the forecast window';
      if (pass) {
        if (pass.contains(date)) passText = `In pass · AOS ${Fmt.shortTime(pass.aos)} · LOS ${Fmt.shortTime(pass.los)} · max ${Fmt.wholeDegrees(pass.maxElevation)}`;
        else if (pass.aos > date) passText = `Next pass · AOS ${Fmt.shortTime(pass.aos)} in ${Fmt.duration((pass.aos - date) / 1000)} · max ${Fmt.wholeDegrees(pass.maxElevation)}`;
        else passText = `Last pass · LOS ${Fmt.shortTime(pass.los)} · max ${Fmt.wholeDegrees(pass.maxElevation)}`;
      }
      topPanel.innerHTML = `
        <div class="row between">
          <span class="semibold ellipsis">${esc(record.name)}</span>
          <button class="icon-btn dim" data-clear aria-label="Clear selection">${Icons.x}</button>
        </div>
        ${geo ? `<div class="tiny muted mono" style="margin-top:4px">Sub-satellite point ${esc(Fmt.coordinates(geo.lat, geo.lon))} · ${esc(Fmt.kilometers(geo.alt))}</div>
        <div class="tiny muted mono" style="margin-top:2px">${esc(passText)}</div>` : '<div class="tiny muted">Computing…</div>'}`;
      topPanel.querySelector('[data-clear]')?.addEventListener('click', () => {
        selectedID = null;
        reloadPasses();
        refreshFrame(Date.now() + offset * 1000);
        renderTopPanel(Date.now() + offset * 1000);
      });
    }

    function refreshFrame(date) {
      const jd = julianDay(date);
      const sun = sceneDirection(sunDirection(jd));
      const st = station();
      const stationDir = st ? unitECEF(st.latitude, st.longitude) : null;

      satellitePoints.reset();
      const candidates = [];
      const mvp = renderer.viewProjection();
      const records = Store.satelliteList();
      for (const record of records) {
        const snapshot = Store.snapshotOf(record);
        const geo = geoAt(snapshot, date);
        if (!geo) continue;
        const position = scenePoint(geo.lat, geo.lon, geo.alt);
        const isSelected = record.noradID === selectedID;
        const color = isSelected ? [0.98, 0.75, 0.42, 1] : (record.isTracked ? [0.42, 0.87, 0.79, 0.95] : [0.42, 0.87, 0.79, 0.55]);
        satellitePoints.push(position, color, isSelected ? 9 : (record.isTracked ? 6 : 4));
        if (stationDir) {
          const unit = unitECEF(geo.lat, geo.lon);
          const radial = EARTH_RADIUS_KM + geo.alt;
          const dot = (unit[0] * radial) * stationDir[0] + (unit[1] * radial) * stationDir[1] + (unit[2] * radial) * stationDir[2];
          if (dot > EARTH_RADIUS_KM) {
            const projected = M4.project(mvp, position);
            if (projected && projected.x > -1.15 && projected.x < 1.15 && projected.y > -1.15 && projected.y < 1.15) {
              candidates.push({ score: dot, name: record.name, position });
            }
          }
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      const labels = candidates.slice(0, 10).map((c) => ({ name: c.name, position: c.position }));

      celestialPoints.reset();
      for (const direction of starDirections(jd)) {
        celestialPoints.push([direction[0] * 30, direction[2] * 30, -direction[1] * 30], [1, 1, 1, 0.55], 1.6);
      }
      for (const direction of planetDirections(jd)) {
        celestialPoints.push([direction[0] * 30, direction[2] * 30, -direction[1] * 30], [0.98, 0.75, 0.42, 0.85], 2.6);
      }

      markerPoints.reset();
      const markerLabels = [];
      if (st) {
        const unit = unitECEF(st.latitude, st.longitude);
        markerPoints.push([unit[0] * 1.008, unit[2] * 1.008, -unit[1] * 1.008], [0.98, 0.75, 0.42, 1], 6);
      }

      let orbit = null;
      const record = selectedRecord();
      if (record) {
        const snapshot = Store.snapshotOf(record);
        const periodMinutes = Math.min(orbitalPeriodMinutes(snapshot.line2), 1440);
        const span = periodMinutes * 60000;
        orbit = [];
        for (let step = 0; step <= 96; step += 1) {
          const geo = geoAt(snapshot, date + span * step / 96);
          if (geo) orbit.push(scenePoint(geo.lat, geo.lon, geo.alt));
        }
        const geo = geoAt(snapshot, date);
        if (geo) {
          const unit = unitECEF(geo.lat, geo.lon);
          markerPoints.push([unit[0] * 1.015, unit[2] * 1.015, -unit[1] * 1.015], [0.98, 0.75, 0.42, 0.9], 4);
        }
        const pass = relevantPass(date);
        if (pass) {
          for (const [time, title] of [[pass.aos, 'AOS'], [pass.los, 'LOS']]) {
            const markerGeo = geoAt(snapshot, time);
            if (!markerGeo) continue;
            const unit = unitECEF(markerGeo.lat, markerGeo.lon);
            const position = [unit[0] * 1.012, unit[2] * 1.012, -unit[1] * 1.012];
            markerPoints.push(position, [0.98, 0.75, 0.42, 0.95], 5);
            markerLabels.push({ title, position });
          }
        }
      }

      renderer.setFrame({
        sun,
        satellitePoints,
        celestialPoints,
        markerPoints,
        orbit,
        labels,
        markerLabels
      });
    }

    function tick() {
      if (stopped) return;
      const now = Date.now();
      const date = now + offset * 1000;
      const elapsed = now - lastRefresh;
      const moved = Math.abs(offset - lastOffset) >= 0.5;
      if (elapsed >= 1000 || (moved && elapsed >= 120)) {
        lastRefresh = now;
        lastOffset = offset;
        clock = now;
        timeEl.textContent = Fmt.time(date);
        offsetEl.textContent = offsetLabel();
        refreshFrame(date);
        renderTopPanel(date);
      }
      setTimeout(tick, 100);
    }

    function togglePlayback() {
      if (playbackRate !== null) {
        playbackRate = null;
        playButton.innerHTML = Icons.play;
        return;
      }
      if (offset >= 5400 - 1) offset = -2700;
      playbackRate = rate;
      playButton.innerHTML = Icons.pause;
    }

    function runPlayback() {
      if (playbackRate === null) return;
      const started = Date.now();
      const startOffset = offset;
      const step = () => {
        if (stopped || playbackRate === null) return;
        const elapsed = (Date.now() - started) / 1000;
        offset = Math.min(startOffset + elapsed * playbackRate, 5400);
        slider.value = String(offset);
        offsetEl.textContent = offsetLabel();
        if (offset >= 5400) {
          playbackRate = null;
          playButton.innerHTML = Icons.play;
          return;
        }
        setTimeout(step, 60);
      };
      step();
    }

    playButton.addEventListener('click', () => {
      const wasPlaying = playbackRate !== null;
      togglePlayback();
      if (!wasPlaying) runPlayback();
    });
    rateButton.addEventListener('click', () => {
      const options = [1, 10, 60];
      const next = options[(options.indexOf(rate) + 1) % options.length];
      rate = next;
      rateButton.textContent = `${rate}×`;
      if (playbackRate !== null) {
        playbackRate = rate;
      }
    });
    slider.addEventListener('input', () => {
      offset = Number(slider.value);
      if (playbackRate !== null) {
        playbackRate = null;
        playButton.innerHTML = Icons.play;
      }
      offsetEl.textContent = offsetLabel();
    });

    // Pointer controls: drag to orbit, wheel/pinch to zoom, double tap to reset.
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let pinchDistance = 0;
    const pointers = new Map();
    globeCanvas.addEventListener('pointerdown', (event) => {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 1) {
        dragging = true;
        lastX = event.clientX;
        lastY = event.clientY;
      } else if (pointers.size === 2) {
        const values = [...pointers.values()];
        pinchDistance = Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
      }
      globeCanvas.setPointerCapture?.(event.pointerId);
    });
    globeCanvas.addEventListener('pointermove', (event) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        const values = [...pointers.values()];
        const distance = Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
        if (pinchDistance > 0) renderer.zoom(distance / pinchDistance);
        pinchDistance = distance;
        return;
      }
      if (!dragging) return;
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      renderer.orbit(dx, dy);
    });
    const endPointer = (event) => {
      pointers.delete(event.pointerId);
      if (pointers.size === 0) dragging = false;
      pinchDistance = 0;
    };
    globeCanvas.addEventListener('pointerup', endPointer);
    globeCanvas.addEventListener('pointercancel', endPointer);
    globeCanvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      renderer.zoom(event.deltaY < 0 ? 1.1 : 0.9);
    }, { passive: false });
    globeCanvas.addEventListener('dblclick', () => renderer.reset());

    window.addEventListener('resize', () => renderer.resize());
    ctx.onCleanup(() => window.removeEventListener('resize', () => renderer.resize()));

    reloadPasses();
    timeEl.textContent = Fmt.time(Date.now());
    offsetEl.textContent = 'now';
    renderTopPanel(Date.now());
    refreshFrame(Date.now());
    tick();

    // Selecting a satellite from the picker updates this screen in place.
    globeScreenSelect = (noradID) => {
      selectedID = noradID;
      reloadPasses();
      const date = Date.now() + offset * 1000;
      refreshFrame(date);
      renderTopPanel(date);
    };
    ctx.onCleanup(() => { globeScreenSelect = null; });
  }
};

let globeScreenSelect = null;

function openGlobePicker(ctx, currentID) {
  const body = h(`<div>
    <input placeholder="Search name or NORAD ID" data-search autocomplete="off" autocapitalize="characters" spellcheck="false">
    <div class="list" data-list style="margin-top:10px"></div>
  </div>`);
  const listEl = body.querySelector('[data-list]');
  const searchInput = body.querySelector('[data-search]');
  let close = null;

  function renderList() {
    const needle = searchInput.value.trim().toLowerCase();
    const records = Store.satelliteList().filter((record) => !needle || record.name.toLowerCase().includes(needle) || record.noradID.includes(needle)).slice(0, 300);
    listEl.innerHTML = '';
    const clearRow = h('<button class="list-row"><span class="grow muted">Clear selection</span></button>');
    clearRow.addEventListener('click', () => {
      globeScreenSelect?.(null);
      close?.();
    });
    listEl.appendChild(clearRow);
    for (const record of records) {
      const row = h(`<button class="list-row">
        <div class="grow"><div class="semibold ellipsis" style="font-size:14px">${esc(record.name)}</div><div class="tiny muted mono">${esc(record.noradID)}</div></div>
        ${record.isTracked ? '<span class="accent">🔔</span>' : ''}
      </button>`);
      row.addEventListener('click', () => {
        globeScreenSelect?.(record.noradID);
        close?.();
      });
      listEl.appendChild(row);
    }
  }

  searchInput.addEventListener('input', renderList);
  renderList();
  close = openSheet({ title: 'Satellites', body });
}

// MARK: - Pointing sensors

function requestOrientationSensor() {
  return new Promise((resolve) => {
    if (typeof DeviceOrientationEvent === 'undefined') {
      resolve(false);
      return;
    }
    const start = () => resolve(true);
    try {
      if (typeof DeviceOrientationEvent.requestPermission === 'function') {
        DeviceOrientationEvent.requestPermission().then((result) => resolve(result === 'granted')).catch(() => resolve(false));
      } else {
        start();
      }
    } catch {
      resolve(false);
    }
  });
}

function attachOrientation(handler) {
  const events = ['deviceorientationabsolute', 'deviceorientation'];
  let attached = null;
  for (const name of events) {
    try {
      window.addEventListener(name, handler);
      attached = name;
      break;
    } catch { /* try next */ }
  }
  return () => { if (attached) window.removeEventListener(attached, handler); };
}

function aimFromOrientation(event) {
  let heading = null;
  if (typeof event.webkitCompassHeading === 'number' && event.webkitCompassHeading >= 0) {
    heading = event.webkitCompassHeading;
  } else if (typeof event.alpha === 'number') {
    heading = 360 - event.alpha;
  }
  if (heading === null || typeof event.beta !== 'number') return null;
  heading = ((heading % 360) + 360) % 360;
  let elevation = 90 - event.beta;
  if (elevation > 90) elevation = 180 - elevation;
  if (elevation < -90) elevation = -90 - elevation;
  return { azimuth: heading, elevation: Math.max(-90, Math.min(90, elevation)) };
}

// MARK: - Point screen

Screens.point = {
  title: 'Point',
  flush: true,
  stage: true,
  actions: (params, ctx) => [{ icon: Icons.settings, label: 'Pedestal instruments', handler: () => ctx.push('pedestal') }],
  build(content, params, ctx) {
    const stage = h(`<div class="stage">
      <video data-video autoplay playsinline muted style="display:none"></video>
      <div class="stage-shade" style="display:none" data-shade></div>
      <canvas data-overlay></canvas>
      <div class="overlay-top"><div class="panel" data-top></div></div>
      <div class="overlay-bottom"><div class="panel" data-bottom></div></div>
    </div>`);
    content.appendChild(stage);

    const video = stage.querySelector('[data-video]');
    const shade = stage.querySelector('[data-shade]');
    const overlay = stage.querySelector('[data-overlay]');
    const topPanel = stage.querySelector('[data-top]');
    const bottomPanel = stage.querySelector('[data-bottom]');

    const station = Store.defaultStation();
    const observer = station ? Store.observer(station) : null;

    let selectedID = null;
    let selectedState = null;
    let selectedSnapshot = null;
    let selectedName = '';
    let focusSamples = [];
    let aboveHorizon = [];
    let stars = [];
    let planets = [];
    let motionState = 'idle'; // idle | running | unavailable | needs-permission
    let aim = null;
    let cameraState = 'off';
    let stream = null;
    let stopped = false;
    let detachOrientation = null;

    const sensorsSupported = typeof DeviceOrientationEvent !== 'undefined';
    if (!sensorsSupported) motionState = 'unavailable';

    function degraded() {
      return motionState === 'unavailable' || !station;
    }

    function renderTopPanel() {
      const parts = [];
      parts.push(`<div class="row-top between">
        <div class="grow">${selectedName
          ? `<div class="semibold ellipsis">${esc(selectedName)}</div>${selectedState ? `<div class="caption muted mono">Az ${Fmt.degrees(selectedState.azimuth)} · El ${Fmt.degrees(selectedState.elevation)}</div>` : ''}`
          : '<div class="semibold">Pick a satellite below</div>'}</div>`);
      if (aim && motionState === 'running') {
        parts.push(`<div style="text-align:right"><div class="caption semibold mono">Aim ${Fmt.degrees(aim.azimuth)}</div><div class="tiny muted mono">El ${Fmt.degrees(aim.elevation)}</div></div>`);
      }
      parts.push('</div>');
      if (aim && selectedState) {
        const distance = PointingMath.separation(selectedState.azimuth, selectedState.elevation, aim.azimuth, aim.elevation);
        if (distance <= 2) {
          parts.push(`<div class="caption semibold" style="color:var(--accent);margin-top:6px">${selectedState.elevation > 0 ? 'Aligned — tap to aim' : 'Aligned, but the satellite is below the horizon'}</div>`);
        } else {
          const dAz = PointingMath.delta(selectedState.azimuth, aim.azimuth);
          const dEl = selectedState.elevation - aim.elevation;
          const turn = [];
          if (Math.abs(dAz) > 2) turn.push(dAz > 0 ? 'right' : 'left');
          if (Math.abs(dEl) > 2) turn.push(dEl > 0 ? 'up' : 'down');
          const direction = turn.length ? `Turn ${turn.join(' and ')}` : 'closer';
          parts.push(`<div class="caption semibold muted" style="margin-top:6px">${esc(direction)} · ${Fmt.wholeDegrees(distance)} to go</div>`);
        }
      }
      if (selectedSnapshot) {
        parts.push(`<button class="caption semibold accent" style="margin-top:6px" data-log>✎ Log sighting</button>`);
      }
      if (motionState === 'idle' || motionState === 'needs-permission') {
        parts.push(`<button class="btn small outline" style="margin-top:8px" data-enable-sensors>Enable motion sensors</button>`);
      }
      if (motionState === 'running' && cameraState !== 'running') {
        parts.push(`<button class="btn small" style="margin-top:8px" data-enable-camera>${cameraState === 'denied' ? 'Camera access is off — sky grid only' : 'Use camera'}</button>`);
      }
      topPanel.innerHTML = parts.join('');
      topPanel.querySelector('[data-log]')?.addEventListener('click', () => {
        if (!selectedSnapshot) return;
        ctx.push('logEditor', { prefill: { noradID: selectedSnapshot.noradID, name: selectedSnapshot.name, date: Date.now() } });
      });
      topPanel.querySelector('[data-enable-sensors]')?.addEventListener('click', enableSensors);
      topPanel.querySelector('[data-enable-camera]')?.addEventListener('click', enableCamera);
    }

    function renderBottomPanel() {
      const chips = aboveHorizon.slice(0, 24).map((sat) => `<button class="chip ${sat.id === selectedID ? 'on' : ''}" data-sat="${esc(sat.id)}" style="flex-direction:column;align-items:flex-start;border-radius:12px">
        <span class="semibold" style="font-size:12px">${sat.isTracked ? '🔔 ' : ''}${esc(sat.name)}</span>
        <span class="tiny muted mono">El ${Fmt.wholeDegrees(sat.elevation)}</span>
      </button>`).join('');
      bottomPanel.innerHTML = `
        <div class="row between">
          <span class="tiny muted">${aboveHorizon.length === 0 ? (station ? 'Nothing above the horizon right now' : 'No ground station') : `${aboveHorizon.length} above horizon`}</span>
          ${aboveHorizon.length ? '<button class="caption semibold accent" data-list>List</button>' : ''}
        </div>
        <div class="chips" style="margin-top:8px">${chips}</div>`;
      bottomPanel.querySelectorAll('[data-sat]').forEach((button) => {
        button.addEventListener('click', () => select(button.dataset.sat));
      });
      bottomPanel.querySelector('[data-list]')?.addEventListener('click', () => openAboveSheet());
    }

    function openAboveSheet() {
      const body = h('<div class="list"></div>');
      for (const sat of aboveHorizon) {
        const row = h(`<button class="list-row">
          <div class="grow"><div class="row" style="gap:4px">${sat.isTracked ? '<span class="accent">🔔</span>' : ''}<span class="semibold" style="font-size:14px">${esc(sat.name)}</span></div>
          <div class="tiny muted mono">azimuth ${Fmt.degrees(sat.azimuth)} · ${esc(sat.id)}</div></div>
          <span class="semibold mono">${Fmt.degrees(sat.elevation)}</span>
        </button>`);
        row.addEventListener('click', () => {
          select(sat.id);
          close?.();
        });
        body.appendChild(row);
      }
      const close = openSheet({ title: 'Above the horizon', body });
    }

    function select(id) {
      const record = Store.satellite(id);
      if (!record) return;
      selectedID = id;
      selectedSnapshot = Store.snapshotOf(record);
      selectedName = record.name;
      selectedState = null;
      focusSamples = [];
      if (observer) {
        const passes = passesAround(selectedSnapshot, observer, Date.now());
        const focus = passes.find((pass) => pass.contains(Date.now())) || passes.find((pass) => pass.aos > Date.now());
        focusSamples = focus?.samples || [];
      }
      renderTopPanel();
      renderBottomPanel();
      updateSelected();
    }

    function updateSelected() {
      if (!selectedSnapshot || !observer) {
        selectedState = null;
        return;
      }
      selectedState = liveState(selectedSnapshot, observer, Date.now());
      if (motionState === 'running') renderTopPanel();
    }

    let poleCanvas = null;
    function renderDegraded() {
      const existing = stage.querySelector('[data-degraded]');
      existing?.remove();
      if (!degraded()) return;
      const wrap = h(`<div data-degraded style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:0 24px;z-index:1">
        <canvas data-pole style="max-width:300px;width:70%"></canvas>
        <div class="panel caption muted" style="text-align:center">${motionState === 'unavailable'
          ? 'Motion sensors are unavailable — showing a sky plot instead.'
          : (!station ? 'Set a default ground station to point at satellites.' : (motionState === 'needs-permission' || motionState === 'idle' ? 'Tap “Enable motion sensors” to aim with your phone, or follow the sky plot.' : 'Showing a sky plot.'))}</div>
      </div>`);
      wrap.style.pointerEvents = 'none';
      wrap.querySelector('button')?.style.setProperty('pointer-events', 'auto');
      stage.insertBefore(wrap, stage.querySelector('.overlay-top'));
      poleCanvas = wrap.querySelector('[data-pole]');
      drawPolar();
    }

    function drawPolar() {
      if (poleCanvas && poleCanvas.clientWidth > 0) {
        drawPolarPlot(poleCanvas, focusSamples, selectedState);
      }
    }

    function drawOverlay() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = overlay.clientWidth;
      const height = overlay.clientHeight;
      if (width === 0 || height === 0) return;
      if (overlay.width !== Math.floor(width * dpr) || overlay.height !== Math.floor(height * dpr)) {
        overlay.width = Math.floor(width * dpr);
        overlay.height = Math.floor(height * dpr);
      }
      const c = overlay.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, width, height);
      if (degraded() || motionState !== 'running' || !aim) return;

      const center = { x: width / 2, y: height / 2 };
      const scale = width / 62;
      const aimAzimuth = aim.azimuth;
      const aimElevation = aim.elevation;

      c.lineWidth = 0.8;
      c.strokeStyle = 'rgba(255,255,255,0.13)';
      for (let elevation = 0; elevation <= 90; elevation += 10) {
        const y = center.y - (elevation - aimElevation) * scale;
        if (y < -4 || y > height + 4) continue;
        c.beginPath();
        c.moveTo(0, y);
        c.lineTo(width, y);
        c.stroke();
      }
      for (let azimuth = 0; azimuth < 360; azimuth += 10) {
        const x = center.x + PointingMath.delta(azimuth, aimAzimuth) * scale;
        if (x < -4 || x > width + 4) continue;
        c.beginPath();
        c.moveTo(x, 0);
        c.lineTo(x, height);
        c.stroke();
      }
      c.fillStyle = 'rgba(255,255,255,0.45)';
      c.font = '10px -apple-system, system-ui, sans-serif';
      c.textAlign = 'center';
      for (let elevation = 0; elevation <= 90; elevation += 30) {
        const y = center.y - (elevation - aimElevation) * scale;
        if (y < 40 || y > height - 150) continue;
        c.fillText(`${elevation}°`, 22, y);
      }

      // Stars
      c.fillStyle = 'rgba(255,255,255,0.75)';
      for (const star of stars) {
        const x = center.x + PointingMath.delta(star.azimuth, aimAzimuth) * scale;
        const y = center.y - (star.elevation - aimElevation) * scale;
        if (x < -12 || x > width + 12 || y < -12 || y > height + 12) continue;
        const radius = star.magnitude < 0.5 ? 2.4 : (star.magnitude < 1.5 ? 1.8 : 1.3);
        c.beginPath();
        c.arc(x, y, radius, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = 'rgba(255,255,255,0.65)';
      c.textAlign = 'center';
      for (const star of stars) {
        if (star.magnitude > 1.25) continue;
        const x = center.x + PointingMath.delta(star.azimuth, aimAzimuth) * scale;
        const y = center.y - (star.elevation - aimElevation) * scale;
        if (x < 16 || x > width - 16 || y < 32 || y > height - 170) continue;
        c.fillText(star.name, x, y - 10);
      }

      // Planets
      c.strokeStyle = '#fac06b';
      c.fillStyle = '#fac06b';
      for (const planet of planets) {
        const x = center.x + PointingMath.delta(planet.azimuth, aimAzimuth) * scale;
        const y = center.y - (planet.elevation - aimElevation) * scale;
        if (x < -12 || x > width + 12 || y < -12 || y > height + 12) continue;
        c.lineWidth = 1.4;
        c.beginPath();
        c.arc(x, y, 4.2, 0, Math.PI * 2);
        c.stroke();
        c.beginPath();
        c.arc(x, y, 1.6, 0, Math.PI * 2);
        c.fill();
        if (x > 16 && x < width - 16 && y > 32 && y < height - 170) {
          c.fillStyle = 'rgba(250,191,107,0.9)';
          c.fillText(planet.name, x, y - 13);
          c.fillStyle = '#fac06b';
        }
      }

      // Compass ring
      const radius = Math.min(width, height) * 0.30;
      c.strokeStyle = 'rgba(255,255,255,0.2)';
      c.lineWidth = 1;
      c.beginPath();
      c.arc(center.x, center.y, radius, 0, Math.PI * 2);
      c.stroke();
      c.strokeStyle = 'rgba(255,255,255,0.38)';
      for (let azimuth = 0; azimuth < 360; azimuth += 15) {
        const angle = PointingMath.delta(azimuth, aimAzimuth) * Math.PI / 180;
        const direction = { x: Math.sin(angle), y: -Math.cos(angle) };
        const cardinal = azimuth % 90 === 0;
        const inner = radius - (cardinal ? 9 : 5);
        const outer = radius + (cardinal ? 9 : 5);
        c.beginPath();
        c.moveTo(center.x + direction.x * inner, center.y + direction.y * inner);
        c.lineTo(center.x + direction.x * outer, center.y + direction.y * outer);
        c.stroke();
      }
      for (const [azimuth, label] of [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'W']]) {
        const angle = PointingMath.delta(azimuth, aimAzimuth) * Math.PI / 180;
        const distance = radius + 21;
        c.fillStyle = azimuth === 0 ? '#6bdec9' : 'rgba(255,255,255,0.72)';
        c.font = '600 12px -apple-system, system-ui, sans-serif';
        c.fillText(label, center.x + Math.sin(angle) * distance, center.y - Math.cos(angle) * distance);
      }

      // Crosshair
      const aligned = selectedState && PointingMath.separation(selectedState.azimuth, selectedState.elevation, aimAzimuth, aimElevation) <= 2;
      c.strokeStyle = aligned ? '#6bdec9' : 'rgba(255,255,255,0.85)';
      c.lineWidth = 1.6;
      c.beginPath();
      c.moveTo(center.x - 18, center.y); c.lineTo(center.x - 7, center.y);
      c.moveTo(center.x + 7, center.y); c.lineTo(center.x + 18, center.y);
      c.moveTo(center.x, center.y - 18); c.lineTo(center.x, center.y - 7);
      c.moveTo(center.x, center.y + 7); c.lineTo(center.x, center.y + 18);
      c.stroke();
      c.beginPath();
      c.arc(center.x, center.y, aligned ? 10 : 5, 0, Math.PI * 2);
      c.stroke();
      if (aligned) {
        c.strokeStyle = 'rgba(107,222,201,0.5)';
        c.lineWidth = 2;
        c.beginPath();
        c.arc(center.x, center.y, 24, 0, Math.PI * 2);
        c.stroke();
      }

      // Target marker
      if (selectedState) {
        const offsetAz = PointingMath.delta(selectedState.azimuth, aimAzimuth);
        const offsetEl = selectedState.elevation - aimElevation;
        const rawX = center.x + offsetAz * scale;
        const rawY = center.y - offsetEl * scale;
        const margin = 36;
        const pointX = Math.min(Math.max(rawX, margin), width - margin);
        const pointY = Math.min(Math.max(rawY, margin), Math.max(margin, height - 220));
        const distance = PointingMath.separation(selectedState.azimuth, selectedState.elevation, aimAzimuth, aimElevation);
        let dx = rawX - center.x;
        let dy = rawY - center.y;
        const length = Math.hypot(dx, dy);
        if (length > 0.001) { dx /= length; dy /= length; }
        if (!aligned && distance > 2 && length > 0.001) {
          const startX = center.x + dx * 30, startY = center.y + dy * 30;
          const arm = Math.min(Math.max(length - 30, 22), 74);
          const endX = center.x + dx * (30 + arm), endY = center.y + dy * (30 + arm);
          c.strokeStyle = 'rgba(107,222,201,0.9)';
          c.lineWidth = 2;
          c.beginPath();
          c.moveTo(startX, startY);
          c.lineTo(endX, endY);
          const head = 8;
          const perpX = -dy, perpY = dx;
          c.moveTo(endX - dx * head + perpX * head * 0.6, endY - dy * head + perpY * head * 0.6);
          c.lineTo(endX, endY);
          c.lineTo(endX - dx * head - perpX * head * 0.6, endY - dy * head - perpY * head * 0.6);
          c.stroke();
          c.fillStyle = '#6bdec9';
          c.font = '600 11px -apple-system, system-ui, sans-serif';
          c.fillText(Fmt.wholeDegrees(distance), endX + dx * 14, endY + dy * 14);
        }
        c.strokeStyle = '#6bdec9';
        c.lineWidth = 1.6;
        c.beginPath();
        c.arc(pointX, pointY, 13, 0, Math.PI * 2);
        c.stroke();
        c.fillStyle = '#6bdec9';
        c.beginPath();
        c.arc(pointX, pointY, 4, 0, Math.PI * 2);
        c.fill();
        c.font = '600 11px -apple-system, system-ui, sans-serif';
        c.fillText(selectedName, pointX, pointY - 22);
      }
    }

    async function enableSensors() {
      motionState = 'running';
      renderTopPanel();
      setTimeout(() => {
        if (!aim && !stopped) {
          motionState = 'unavailable';
          renderDegraded();
          renderTopPanel();
        }
      }, 2200);
      const result = await requestOrientationSensor();
      if (!result) {
        motionState = 'unavailable';
        renderDegraded();
        renderTopPanel();
        return;
      }
      if (detachOrientation) detachOrientation();
      detachOrientation = attachOrientation((event) => {
        const next = aimFromOrientation(event);
        if (!next) return;
        aim = next;
        const oldState = motionState;
        motionState = 'running';
        if (oldState !== 'running') {
          renderDegraded();
          renderTopPanel();
        }
      });
    }

    async function enableCamera() {
      if (!navigator.mediaDevices?.getUserMedia) {
        cameraState = 'denied';
        renderTopPanel();
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        video.srcObject = stream;
        video.style.display = '';
        shade.style.display = '';
        await video.play().catch(() => {});
        cameraState = 'running';
      } catch {
        cameraState = 'denied';
      }
      renderTopPanel();
    }

    window.addEventListener('resize', drawOverlay);
    ctx.onCleanup(() => window.removeEventListener('resize', drawOverlay));
    ctx.onCleanup(() => {
      stopped = true;
      detachOrientation?.();
      stream?.getTracks().forEach((track) => track.stop());
    });
    ctx.onCleanup(() => {
      globeScreenSelect = null;
    });

    renderTopPanel();
    renderBottomPanel();
    renderDegraded();
    if (station) renderTopPanel();
    if (motionState === 'running' || motionState === 'idle') {
      // On iOS the permission prompt needs a gesture, so the button starts it.
      if (!sensorsSupported) motionState = 'unavailable';
    }

    window.addEventListener('click', (event) => {
      if (event.target === overlay && selectedState && aim) {
        const distance = PointingMath.separation(selectedState.azimuth, selectedState.elevation, aim.azimuth, aim.elevation);
        if (distance <= 2) toast('Aligned');
      }
    });

    function scanAboveHorizon() {
      if (stopped) return;
      if (observer) {
        const now = Date.now();
        const visible = [];
        for (const record of Store.satelliteList()) {
          const state = liveState(Store.snapshotOf(record), observer, now);
          if (state && state.elevation > 0) {
            visible.push({ id: record.noradID, name: record.name, elevation: state.elevation, azimuth: state.azimuth, isTracked: record.isTracked });
          }
        }
        visible.sort((a, b) => b.elevation - a.elevation);
        aboveHorizon = visible;
        if (!selectedID) {
          const best = aboveHorizon.find((sat) => sat.isTracked) || aboveHorizon[0];
          if (best) select(best.id);
        }
      }
      renderBottomPanel();
      setTimeout(scanAboveHorizon, 10000);
    }

    function refreshStars() {
      if (stopped) return;
      if (station) {
        const now = Date.now();
        stars = visibleStars(now, station.latitude, station.longitude, 0);
        planets = visiblePlanets(now, station.latitude, station.longitude, 0);
      }
      setTimeout(refreshStars, 20000);
    }

    function loop() {
      if (stopped) return;
      updateSelected();
      drawPolar();
      drawOverlay();
      requestAnimationFrame(loop);
    }

    scanAboveHorizon();
    refreshStars();
    loop();
  }
};

// MARK: - Pedestal instruments

Screens.pedestal = {
  title: 'Pedestal instruments',
  build(content, params, ctx) {
    let heading = null;
    let accelerometer = null;
    let gyro = null;
    let reference = null;

    const headingCard = h('<div class="card" data-heading></div>');
    const accelCard = h('<div class="card" data-accel></div>');
    const gyroCard = h('<div class="card" data-gyro></div>');
    const referenceButton = h('<button class="btn block" data-ref>Set reference</button>');
    const footer = h('<div class="caption muted">Rest the phone face up, portrait top pointing along the pedestal. Set a reference at a known angle, then compare changes at rest. Metal and motors distort magnetic north. Reference affects only this screen.</div>');
    content.append(headingCard, accelCard, gyroCard, referenceButton, footer);

    const rows = (title, entries) => `${title ? `<div class="tiny muted semibold" style="margin-bottom:6px">${esc(title)}</div>` : ''}${entries.map(([label, value]) => `<div class="row between" style="padding:5px 0"><span class="caption muted">${esc(label)}</span><span class="caption semibold mono">${esc(value)}</span></div>`).join('')}`;
    const axes = (values) => `<div class="row between mono" style="padding:4px 0"><span class="muted">X</span><span>${values ? values[0].toFixed(4) : '—'}</span></div>
      <div class="row between mono" style="padding:4px 0"><span class="muted">Y</span><span>${values ? values[1].toFixed(4) : '—'}</span></div>
      <div class="row between mono" style="padding:4px 0"><span class="muted">Z</span><span>${values ? values[2].toFixed(4) : '—'}</span></div>`;

    function render() {
      const entries = [];
      if (heading !== null) {
        entries.push(['Magnetic compass', Fmt.degrees(heading)]);
      } else {
        entries.push(['Magnetic compass', 'Unavailable or calibrating']);
      }
      let angles = null;
      if (heading !== null && accelerometer) {
        angles = [heading, Math.atan2(-accelerometer[1], Math.hypot(accelerometer[0], accelerometer[2])) * 180 / Math.PI, Math.atan2(-accelerometer[0], Math.hypot(accelerometer[1], accelerometer[2])) * 180 / Math.PI];
        entries.push(['Top edge elevation', Fmt.degrees(angles[1])]);
        entries.push(['Right edge elevation', Fmt.degrees(angles[2])]);
        if (reference) {
          entries.push(['Δ Azimuth', Fmt.degrees(((angles[0] - reference[0]) % 360))]);
          entries.push(['Δ Top / right', `${Fmt.degrees(angles[1] - reference[1])} / ${Fmt.degrees(angles[2] - reference[2])}`]);
        }
      }
      headingCard.innerHTML = rows('Pedestal alignment', entries);
      accelCard.innerHTML = rows('Raw accelerometer · g', [['Axes', '']]) + axes(accelerometer);
      gyroCard.innerHTML = rows('Raw gyroscope · rad/s', [['Axes', '']]) + axes(gyro);
    }

    const onOrientation = (event) => {
      if (typeof event.webkitCompassHeading === 'number' && event.webkitCompassHeading >= 0) heading = event.webkitCompassHeading;
      else if (typeof event.alpha === 'number') heading = (360 - event.alpha) % 360;
    };
    const onMotion = (event) => {
      const a = event.accelerationIncludingGravity || event.acceleration;
      if (a && a.x != null) accelerometer = [a.x, a.y, a.z];
      const r = event.rotationRate;
      if (r && r.alpha != null) gyro = [r.alpha * Math.PI / 180, r.beta * Math.PI / 180, r.gamma * Math.PI / 180];
    };
    window.addEventListener('deviceorientationabsolute', onOrientation);
    window.addEventListener('deviceorientation', onOrientation);
    window.addEventListener('devicemotion', onMotion);
    ctx.onCleanup(() => {
      window.removeEventListener('deviceorientationabsolute', onOrientation);
      window.removeEventListener('deviceorientation', onOrientation);
      window.removeEventListener('devicemotion', onMotion);
    });

    referenceButton.addEventListener('click', async () => {
      if (reference) {
        reference = null;
        referenceButton.textContent = 'Set reference';
        render();
        return;
      }
      const result = await requestOrientationSensor();
      if (!result) toast('Motion sensors are unavailable');
      if (heading !== null && accelerometer) {
        reference = [heading, Math.atan2(-accelerometer[1], Math.hypot(accelerometer[0], accelerometer[2])) * 180 / Math.PI, Math.atan2(-accelerometer[0], Math.hypot(accelerometer[1], accelerometer[2])) * 180 / Math.PI];
        referenceButton.textContent = 'Clear reference';
      } else {
        toast('Waiting for compass and accelerometer readings');
      }
      render();
    });

    render();
    const timer = setInterval(render, 200);
    ctx.onCleanup(() => clearInterval(timer));
  }
};

// MARK: - Night sky

Screens.nightSky = {
  title: "Tonight's sky",
  actions: (params, ctx) => [{ icon: Icons.globe, label: 'Sky chart', handler: () => ctx.push('skyChart') }],
  build(content, params, ctx) {
    const station = Store.defaultStation();
    if (!station) {
      content.appendChild(h('<div class="empty"><div class="title">No default ground station</div><div>Add a station to see the sky above it.</div></div>'));
      return;
    }
    const loading = h('<div class="caption muted" style="padding-top:24px">Reading the sky…</div>');
    content.appendChild(loading);

    setTimeout(() => {
      const tracked = Store.trackedSnapshots();
      const report = nightReport(Date.now(), Store.observer(station), tracked);
      loading.remove();
      const timeText = (date) => {
        if (!date) return '—';
        const a = new Date(date);
        const b = new Date();
        return a.toDateString() === b.toDateString() ? Fmt.shortTime(date) : `${Fmt.day(date)} ${Fmt.shortTime(date)}`;
      };

      let passSummary;
      if (report.trackedCount === 0) {
        passSummary = '<div class="caption muted">Mark satellites as tracked to see whether their passes happen in darkness.</div>';
      } else if (report.nextPass) {
        const next = report.nextPass;
        passSummary = `<div class="semibold" style="font-size:13px">Next pass · ${esc(next.satellite)} · ${esc(Fmt.day(next.aos))} ${Fmt.shortTime(next.aos)}</div>
          <div class="tiny ${next.light === 'darkness' ? 'accent' : 'muted'} mono" style="margin-top:4px">${Light[next.light]} · sun ${Fmt.degrees(next.sunElevation)} at culmination · max ${Fmt.wholeDegrees(next.maxElevation)}</div>
          <div class="tiny muted mono" style="margin-top:4px">${report.passesInDarkness} of ${report.passes.length} tracked passes in the next 24 hours happen in darkness, ${report.sunlitPasses} of them sunlit.</div>`;
      } else {
        passSummary = '<div class="caption muted">No passes of tracked satellites in the next 24 hours.</div>';
      }

      const summaryCard = h(`<div class="card">
        <div class="row" style="gap:6px"><span class="accent">${Icons.moon}</span><span class="semibold">🌙 Tonight over ${esc(station.name)}</span></div>
        <div class="caption muted mono" style="margin-top:8px">${report.darkness
          ? `Dark sky from ${Fmt.shortTime(report.darkness.start)} to ${Fmt.shortTime(report.darkness.end)} — the sun stays below −6°.`
          : 'No dark sky in the next 24 hours — the sun stays above −6°.'}</div>
        <div class="hr" style="margin:10px 0"></div>
        ${passSummary}
      </div>`);

      const bodyRow = (name, position, rise, set) => `<div style="padding:8px 0">
        <div class="row between"><span class="semibold">${name}</span><span class="tiny ${position.elevation >= 0 ? 'accent' : 'muted'}">${position.elevation >= 0 ? 'above horizon' : 'below horizon'}</span></div>
        <div class="caption muted mono">Altitude ${Fmt.degrees(position.elevation)} · azimuth ${Fmt.degrees(position.azimuth)}</div>
        <div class="row" style="gap:16px;margin-top:4px"><span class="caption muted mono">↑ Rise ${timeText(rise)}</span><span class="caption muted mono">↓ Set ${timeText(set)}</span></div>
      </div>`;
      const bodiesCard = h(`<div class="card"><div class="semibold" style="font-size:15px;margin-bottom:4px">Sun and moon</div>
        ${bodyRow('☀ Sun', report.sun, report.sunRiseSet.rise, report.sunRiseSet.set)}
        <div class="hr"></div>
        ${bodyRow('🌙 Moon', report.moon, report.moonRiseSet.rise, report.moonRiseSet.set)}
      </div>`);

      const twilight = report.twilight;
      const twilightRows = [
        ['Sunset', twilight.sunset], ['Civil dusk (−6°)', twilight.civilDusk], ['Nautical dusk (−12°)', twilight.nauticalDusk],
        ['Astronomical dusk (−18°)', twilight.astronomicalDusk], ['Astronomical dawn', twilight.astronomicalDawn],
        ['Nautical dawn', twilight.nauticalDawn], ['Civil dawn', twilight.civilDawn], ['Sunrise', twilight.sunrise]
      ];
      const twilightCard = h(`<div class="card"><div class="semibold" style="font-size:15px;margin-bottom:4px">Twilight</div>
        ${twilightRows.map(([title, date], index) => `${index ? '<div class="hr"></div>' : ''}<div class="row between" style="padding:7px 0"><span class="caption muted">${esc(title)}</span><span class="caption semibold mono">${timeText(date)}</span></div>`).join('')}
      </div>`);

      const skyRows = [
        ...report.stars.map((star) => ({ name: star.name, subtitle: `${star.bayer} · ${star.constellation}`, magnitude: star.magnitude, elevation: star.elevation, planet: false })),
        ...report.planets.map((planet) => ({ name: planet.name, subtitle: 'Planet', magnitude: planet.magnitude, elevation: planet.elevation, planet: true }))
      ].sort((a, b) => a.magnitude - b.magnitude);
      const starsCard = h(`<div class="card">
        <div class="row between"><span class="semibold" style="font-size:15px">Stars and planets</span><span class="tiny muted mono">around ${esc(Fmt.day(report.starTime))} ${Fmt.shortTime(report.starTime)}</span></div>
        <div style="margin-top:8px">${skyRows.length === 0
          ? '<div class="caption muted">No catalog stars or planets are above 10° at that hour.</div>'
          : skyRows.slice(0, 40).map((row) => `<div class="row between" style="padding:5px 0">
              <div><div class="semibold" style="font-size:14px">${esc(row.name)}</div><div class="tiny ${row.planet ? 'warm' : 'muted'}">${esc(row.subtitle)}</div></div>
              <div style="text-align:right"><div class="caption semibold mono">${Fmt.degrees(row.elevation)}</div><div class="tiny muted mono">mag ${row.magnitude.toFixed(2)}</div></div>
            </div>`).join('')}${skyRows.length > 40 ? `<div class="tiny muted" style="margin-top:4px">+ ${skyRows.length - 40} more</div>` : ''}</div>
      </div>`);

      content.append(summaryCard, bodiesCard, twilightCard, starsCard);
    }, 0);
  }
};

// MARK: - Sky chart

Screens.skyChart = {
  title: 'Sky chart',
  flush: true,
  build(content, params, ctx) {
    const station = Store.defaultStation();
    if (!station) {
      content.appendChild(h('<div class="empty"><div class="title">No default ground station</div><div>Add a station to see the whole sky above it.</div></div>'));
      return;
    }
    const observer = Store.observer(station);
    const tracked = Store.trackedSnapshots();
    let anchor = Date.now();
    let offsetMinutes = 0;
    let playing = false;
    let objects = [];
    let tracks = [];
    let selectedID = null;

    const stage = h(`<div class="stage" style="background:var(--bg)">
      <canvas data-chart></canvas>
      <div class="overlay-top" style="display:flex;justify-content:space-between;align-items:flex-start;pointer-events:none">
        <div class="panel" style="pointer-events:auto"><div class="semibold mono" data-time></div><div class="tiny muted mono" data-offset></div></div>
      </div>
      <div class="overlay-bottom" style="pointer-events:none"><div data-selection style="pointer-events:auto"></div></div>
    </div>`);
    const controls = h(`<div style="padding:10px 16px calc(env(safe-area-inset-bottom) + 8px);background:var(--bg)">
      <div class="row" style="gap:12px">
        <button class="btn small" data-play style="width:36px;height:36px;border-radius:50%;padding:0">${Icons.play}</button>
        <input type="range" data-slider min="0" max="360" step="1" value="0">
      </div>
      <div class="row between tiny muted mono" style="margin-top:2px"><span>Now</span><span>+6 h</span></div>
    </div>`);
    content.append(stage, controls);

    const canvas = stage.querySelector('[data-chart]');
    const timeEl = stage.querySelector('[data-time]');
    const offsetEl = stage.querySelector('[data-offset]');
    const selectionEl = stage.querySelector('[data-selection]');
    const slider = controls.querySelector('[data-slider]');
    const playButton = controls.querySelector('[data-play]');

    // Tracks for the whole 6 hour window are computed once.
    setTimeout(() => {
      tracks = skyChartTracks(anchor, anchor + SKY_CHART_SPAN, observer, tracked);
      draw();
    }, 0);

    function shownDate() {
      return anchor + offsetMinutes * 60000;
    }

    function offsetLabel() {
      const minutes = Math.round(offsetMinutes);
      if (minutes <= 0) return 'now';
      const hours = Math.floor(minutes / 60);
      const rest = minutes % 60;
      if (hours > 0) return rest > 0 ? `+${hours}h ${rest}m` : `+${hours} h`;
      return `+${rest} min`;
    }

    function pointFor(azimuth, elevation, center, radius) {
      const clamped = Math.min(90, Math.max(0, elevation));
      const rho = radius * (1 - clamped / 90);
      const angle = azimuth * Math.PI / 180;
      return { x: center.x + rho * Math.sin(angle), y: center.y - rho * Math.cos(angle) };
    }

    function draw() {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width === 0 || height === 0) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }
      const c = canvas.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, width, height);
      const center = { x: width / 2, y: height / 2 };
      const radius = Math.max(40, Math.min(width, height) / 2 - 22);

      // Backdrop
      c.fillStyle = '#13161e';
      c.beginPath();
      c.arc(center.x, center.y, radius, 0, Math.PI * 2);
      c.fill();
      c.strokeStyle = 'rgba(232,236,245,0.35)';
      c.lineWidth = 1;
      c.stroke();
      for (const elevation of [30, 60]) {
        c.beginPath();
        c.arc(center.x, center.y, radius * (1 - elevation / 90), 0, Math.PI * 2);
        c.strokeStyle = 'rgba(255,255,255,0.07)';
        c.stroke();
      }
      c.beginPath();
      c.moveTo(center.x - radius, center.y); c.lineTo(center.x + radius, center.y);
      c.moveTo(center.x, center.y - radius); c.lineTo(center.x, center.y + radius);
      c.strokeStyle = 'rgba(255,255,255,0.07)';
      c.stroke();
      c.font = '600 12px -apple-system, system-ui, sans-serif';
      c.textAlign = 'center';
      for (const [azimuth, label] of [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'W']]) {
        const angle = azimuth * Math.PI / 180;
        c.fillStyle = azimuth === 0 ? '#6bdec9' : 'rgba(232,236,245,0.56)';
        c.fillText(label, center.x + (radius + 12) * Math.sin(angle), center.y - (radius + 12) * Math.cos(angle) + 4);
      }

      // Tracks
      c.setLineDash([4, 4]);
      c.strokeStyle = 'rgba(107,222,201,0.45)';
      c.lineWidth = 1;
      for (const track of tracks) {
        for (const run of track.runs) {
          if (run.length < 2) continue;
          c.beginPath();
          run.forEach((sample, index) => {
            const p = pointFor(sample.azimuth, sample.elevation, center, radius);
            if (index === 0) c.moveTo(p.x, p.y);
            else c.lineTo(p.x, p.y);
          });
          c.stroke();
        }
      }
      c.setLineDash([]);

      // Objects
      c.font = '600 10px -apple-system, system-ui, sans-serif';
      for (const object of objects) {
        const p = pointFor(object.azimuth, object.elevation, center, radius);
        if (object.kind === 'star') {
          const magnitude = object.magnitude ?? 2;
          const dot = Math.max(1, 3 - magnitude * 0.55);
          c.fillStyle = `rgba(255,255,255,${magnitude > 2 ? 0.6 : 0.88})`;
          c.beginPath();
          c.arc(p.x, p.y, dot, 0, Math.PI * 2);
          c.fill();
        } else if (object.kind === 'planet') {
          c.strokeStyle = '#fabf6b';
          c.fillStyle = '#fabf6b';
          c.lineWidth = 1.4;
          c.beginPath();
          c.arc(p.x, p.y, 4.2, 0, Math.PI * 2);
          c.stroke();
          c.beginPath();
          c.arc(p.x, p.y, 1.6, 0, Math.PI * 2);
          c.fill();
          c.fillStyle = 'rgba(250,191,107,0.9)';
          c.fillText(object.name, p.x, p.y - 14);
        } else if (object.kind === 'sun' || object.kind === 'moon') {
          if (object.kind === 'sun') {
            c.strokeStyle = 'rgba(250,191,107,0.4)';
            c.lineWidth = 1.5;
            c.beginPath();
            c.arc(p.x, p.y, 11, 0, Math.PI * 2);
            c.stroke();
            c.fillStyle = '#fabf6b';
            c.beginPath();
            c.arc(p.x, p.y, 7, 0, Math.PI * 2);
            c.fill();
          } else {
            c.fillStyle = '#dce1ea';
            c.beginPath();
            c.arc(p.x, p.y, 6.5, 0, Math.PI * 2);
            c.fill();
          }
          c.fillStyle = 'rgba(250,191,107,0.85)';
          c.fillText(object.name, p.x, p.y - 17);
        } else {
          c.strokeStyle = 'rgba(107,222,201,0.5)';
          c.lineWidth = 1;
          c.beginPath();
          c.arc(p.x, p.y, 5.5, 0, Math.PI * 2);
          c.stroke();
          c.fillStyle = '#6bdec9';
          c.beginPath();
          c.arc(p.x, p.y, 2.6, 0, Math.PI * 2);
          c.fill();
        }
      }

      const selected = objects.find((object) => object.id === selectedID);
      if (selected) {
        const p = pointFor(selected.azimuth, selected.elevation, center, radius);
        const ringRadius = selected.kind === 'star' ? 9 : (selected.kind === 'satellite' ? 10 : 15);
        c.strokeStyle = '#6bdec9';
        c.lineWidth = 1.6;
        c.beginPath();
        c.arc(p.x, p.y, ringRadius, 0, Math.PI * 2);
        c.stroke();
        c.fillStyle = '#6bdec9';
        c.fillText(selected.name, p.x, p.y - ringRadius - 8);
      }
    }

    function renderSelection() {
      const selected = objects.find((object) => object.id === selectedID);
      if (!selected) {
        selectionEl.innerHTML = '';
        return;
      }
      selectionEl.innerHTML = `<div class="panel">
        <div class="row between">
          <div class="grow"><div class="semibold ellipsis">${esc(selected.name)}</div><div class="tiny ${selected.kind === 'planet' || selected.kind === 'sun' || selected.kind === 'moon' ? 'warm' : 'muted'} ellipsis">${esc(selected.detail)}</div></div>
          <button class="icon-btn dim" data-clear>${Icons.x}</button>
        </div>
        <div class="row" style="gap:18px;margin-top:8px">
          <div><div class="tiny muted">Azimuth</div><div class="caption semibold mono">${Fmt.degrees(selected.azimuth)}</div></div>
          <div><div class="tiny muted">Elevation</div><div class="caption semibold mono">${Fmt.degrees(selected.elevation)}</div></div>
          ${selected.magnitude != null ? `<div><div class="tiny muted">Magnitude</div><div class="caption semibold mono">${selected.magnitude.toFixed(2)}</div></div>` : ''}
        </div>
      </div>`;
      selectionEl.querySelector('[data-clear]').addEventListener('click', () => {
        selectedID = null;
        renderSelection();
        draw();
      });
    }

    function refreshObjects() {
      const date = shownDate();
      objects = skyChartObjects(date, observer, tracked);
      timeEl.textContent = Fmt.shortTime(date);
      offsetEl.textContent = `${Fmt.day(date)} · ${offsetLabel()}`;
      if (selectedID && !objects.some((object) => object.id === selectedID)) selectedID = null;
      renderSelection();
      draw();
    }

    canvas.addEventListener('click', (event) => {
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const center = { x: rect.width / 2, y: rect.height / 2 };
      const radius = Math.max(40, Math.min(rect.width, rect.height) / 2 - 22);
      let bestID = null;
      let bestScore = Infinity;
      for (const object of objects) {
        const p = pointFor(object.azimuth, object.elevation, center, radius);
        const distance = Math.hypot(x - p.x, y - p.y);
        const threshold = object.kind === 'star' ? 14 : (object.kind === 'sun' || object.kind === 'moon' ? 28 : 22);
        const score = distance / threshold;
        if (score <= 1 && score < bestScore) {
          bestScore = score;
          bestID = object.id;
        }
      }
      selectedID = bestID;
      renderSelection();
      draw();
    });

    slider.addEventListener('input', () => {
      offsetMinutes = Number(slider.value);
      if (playing) {
        playing = false;
        playButton.innerHTML = Icons.play;
      }
      refreshObjects();
    });

    let playbackTimer = null;
    playButton.addEventListener('click', () => {
      playing = !playing;
      playButton.innerHTML = playing ? Icons.pause : Icons.play;
      if (!playing) { clearTimeout(playbackTimer); return; }
      if (offsetMinutes >= 360) offsetMinutes = 0;
      const step = () => {
        if (!playing) return;
        offsetMinutes = Math.min(360, Math.min(360, offsetMinutes) + 3);
        slider.value = String(offsetMinutes);
        refreshObjects();
        if (offsetMinutes >= 360) {
          playing = false;
          playButton.innerHTML = Icons.play;
          return;
        }
        playbackTimer = setTimeout(step, 180);
      };
      playbackTimer = setTimeout(step, 180);
    });

    window.addEventListener('resize', draw);
    ctx.onCleanup(() => {
      playing = false;
      clearTimeout(playbackTimer);
      window.removeEventListener('resize', draw);
    });

    refreshObjects();
  }
};

// MARK: - Log

const METHODS = [
  ['nakedEye', 'Naked eye', '👁'],
  ['binoculars', 'Binoculars', '🔭'],
  ['telescope', 'Telescope', '🔬'],
  ['radio', 'Radio', '📡']
];

function methodTitle(value) {
  return METHODS.find(([id]) => id === value)?.[1] || 'Naked eye';
}

function methodIcon(value) {
  return METHODS.find(([id]) => id === value)?.[2] || '👁';
}

Screens.log = {
  title: 'Log',
  actions: (params, ctx) => [{ icon: Icons.plus, label: 'Log a sighting', handler: () => ctx.push('logEditor', {}) }],
  build(content, params, ctx) {
    let filter = 'all';
    const segmented = h(`<div class="segmented">
      ${[['all', 'All'], ['sightings', 'Sightings'], ['radio', 'Radio']].map(([id, title]) => `<button data-filter="${id}" class="${id === 'all' ? 'on' : ''}">${title}</button>`).join('')}
    </div>`);
    const listWrap = h('<div data-list></div>');
    content.append(segmented, listWrap);

    function render() {
      const entries = [...Store.log].sort((a, b) => b.date - a.date).filter((entry) => {
        if (filter === 'sightings') return entry.method !== 'radio';
        if (filter === 'radio') return entry.method === 'radio';
        return true;
      });
      listWrap.innerHTML = '';
      if (Store.log.length === 0) {
        listWrap.appendChild(h(`<div class="empty"><div class="title">No sightings yet</div><div>Record what you see or hear from a pass, and it will be kept here.</div><button class="btn primary" style="margin-top:14px" data-new>Log a sighting</button></div>`));
        listWrap.querySelector('[data-new]').addEventListener('click', () => ctx.push('logEditor', {}));
        return;
      }
      if (entries.length === 0) {
        listWrap.appendChild(h(`<div class="empty"><div class="title">${filter === 'radio' ? 'No radio contacts' : 'No sightings'}</div><div>${filter === 'radio' ? 'Radio contacts you log will be listed here.' : 'Visual sightings you log will be listed here.'}</div></div>`));
        return;
      }
      const list = h('<div class="list"></div>');
      for (const entry of entries) {
        const row = h(`<div class="list-row" style="align-items:flex-start">
          <button class="grow" data-open style="display:flex;gap:12px;align-items:flex-start;text-align:left">
            <span style="width:34px;height:34px;border-radius:50%;background:rgba(107,222,201,0.14);display:flex;align-items:center;justify-content:center;flex:none">${methodIcon(entry.method)}</span>
            <span class="grow" style="min-width:0">
              <span class="semibold ellipsis" style="display:block;font-size:14px">${esc(entry.satelliteName)}</span>
              <span class="tiny muted mono" style="display:block">${esc(Fmt.day(entry.date))} · ${Fmt.shortTime(entry.date)}</span>
              ${entry.note ? `<span class="tiny muted ellipsis" style="display:block">${esc(entry.note)}</span>` : (entry.report ? `<span class="tiny muted ellipsis" style="display:block">${esc(entry.report)}</span>` : '')}
            </span>
          </button>
          <div class="row" style="gap:4px;flex:none">
            <button class="btn small" data-edit>Edit</button>
            <button class="btn small danger" data-delete>Delete</button>
          </div>
        </div>`);
        row.querySelector('[data-open]').addEventListener('click', () => ctx.push('satelliteDetail', { noradID: entry.noradID }));
        row.querySelector('[data-edit]').addEventListener('click', () => ctx.push('logEditor', { entryId: entry.id }));
        row.querySelector('[data-delete]').addEventListener('click', () => {
          if (!confirm('Delete this log entry?')) return;
          Store.log = Store.log.filter((item) => item.id !== entry.id);
          render();
        });
        list.appendChild(row);
      }
      listWrap.appendChild(list);
    }

    segmented.querySelectorAll('[data-filter]').forEach((button) => {
      button.addEventListener('click', () => {
        filter = button.dataset.filter;
        segmented.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('on', b === button));
        render();
      });
    });
    render();
  }
};

Screens.logEditor = {
  title: (params) => (params.entryId ? 'Edit entry' : 'Log sighting'),
  build(content, params, ctx) {
    const existing = params.entryId ? Store.log.find((entry) => entry.id === params.entryId) : null;
    const prefill = params.prefill || null;
    const stations = Store.stations;

    let noradID = existing?.noradID || prefill?.noradID || '';
    let satelliteName = existing?.satelliteName || prefill?.name || '';
    let dateValue = existing?.date || prefill?.date || Date.now();
    let stationName = existing?.stationName || (Store.defaultStation()?.name || '');
    let method = existing?.method || 'nakedEye';

    const satelliteButton = h('<button class="list-row" style="width:100%;padding:10px 0;border:0"><span class="grow muted" data-sat-name></span><span class="chev">›</span></button>');
    const satelliteRow = h('<div class="field-row"><label>Satellite</label><span data-sat-slot style="max-width:60%;text-align:right"></span></div>');
    const satCard = h('<div class="card"><div class="row between"><span class="caption muted">Satellite</span><button class="caption semibold accent" data-pick>Choose</button></div><div class="semibold ellipsis" data-sat-label style="margin-top:4px;text-align:right"></div></div>');

    const toLocalInput = (ms) => {
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const dateInput = h(`<input type="datetime-local" data-date value="${toLocalInput(dateValue)}" max="${toLocalInput(Date.now())}">`);
    const stationSelect = h(`<select data-station><option value="">None</option>${stations.map((station) => `<option value="${esc(station.name)}" ${station.name === stationName ? 'selected' : ''}>${esc(station.name)}</option>`).join('')}</select>`);
    const methodSelect = h(`<select data-method>${METHODS.map(([id, title]) => `<option value="${id}" ${method === id ? 'selected' : ''}>${title}</option>`).join('')}</select>`);
    const reportInput = h('<input data-report placeholder="" autocomplete="off">');
    const reportLabel = h('<label>Brightness</label>');
    reportInput.value = existing?.report || '';
    reportInput.placeholder = method === 'radio' ? 'e.g. 59, S5' : 'e.g. magnitude 2, steady';
    reportLabel.textContent = method === 'radio' ? 'Signal report' : 'Brightness';
    const noteInput = h('<textarea data-note rows="3" placeholder="What you saw or heard"></textarea>');
    noteInput.value = existing?.note || '';

    const whenCard = h('<div class="card"><div class="tiny muted semibold">WHEN AND WHERE</div><div class="field-row"><label>Time</label><span data-date-slot></span></div><div class="field-row"><label>Ground station</label><span data-station-slot></span></div></div>');
    whenCard.querySelector('[data-date-slot]').appendChild(dateInput);
    whenCard.querySelector('[data-station-slot]').appendChild(stationSelect);
    const methodCard = h('<div class="card"><div class="field-row"><label>Method</label><span data-method-slot></span></div></div>');
    methodCard.querySelector('[data-method-slot]').appendChild(methodSelect);
    const reportCard = h('<div class="card"></div>');
    reportCard.append(reportLabel, reportInput);
    const noteCard = h('<div class="card"><label class="caption muted">Note</label><div style="margin-top:6px"></div></div>');
    noteCard.querySelector('div').appendChild(noteInput);
    const saveButton = h('<button class="btn primary block" data-save>Save</button>');

    content.append(satCard, whenCard, methodCard, reportCard, noteCard, saveButton);
    void satelliteButton;
    void satelliteRow;
    void satCard;

    function updateSatLabel() {
      satCard.querySelector('[data-sat-label]').textContent = satelliteName || 'Choose';
      satCard.querySelector('[data-sat-label]').style.color = satelliteName ? '' : 'var(--muted)';
    }
    updateSatLabel();

    function openPicker() {
      const body = h('<div><input placeholder="Name or NORAD ID" data-search autocomplete="off" autocapitalize="none"><div class="list" data-list style="margin-top:10px"></div></div>');
      const searchInput = body.querySelector('[data-search]');
      const listEl = body.querySelector('[data-list]');
      let close = null;
      const render = () => {
        const needle = searchInput.value.trim().toLowerCase();
        listEl.innerHTML = '';
        if (!needle) {
          listEl.appendChild(h('<div class="caption muted" style="padding:10px">Search the catalog by name or NORAD ID.</div>'));
          return;
        }
        const matches = Store.satelliteList().filter((s) => s.name.toLowerCase().includes(needle) || s.noradID.includes(needle)).slice(0, 200);
        if (matches.length === 0) {
          listEl.appendChild(h(`<div class="caption muted" style="padding:10px">Nothing matches “${esc(searchInput.value)}”.</div>`));
          return;
        }
        for (const record of matches) {
          const row = h(`<button class="list-row"><div class="grow"><div class="semibold ellipsis" style="font-size:14px">${esc(record.name)}</div><div class="tiny muted mono">${esc(record.noradID)}</div></div></button>`);
          row.addEventListener('click', () => {
            noradID = record.noradID;
            satelliteName = record.name;
            updateSatLabel();
            close?.();
          });
          listEl.appendChild(row);
        }
      };
      searchInput.addEventListener('input', render);
      render();
      close = openSheet({ title: 'Satellite', body });
    }
    satCard.querySelector('[data-pick]').addEventListener('click', openPicker);

    methodSelect.addEventListener('change', () => {
      method = methodSelect.value;
      reportLabel.textContent = method === 'radio' ? 'Signal report' : 'Brightness';
      reportInput.placeholder = method === 'radio' ? 'e.g. 59, S5' : 'e.g. magnitude 2, steady';
    });

    saveButton.addEventListener('click', () => {
      if (!satelliteName) {
        toast('Choose a satellite first');
        return;
      }
      const parsed = new Date(dateInput.value).getTime();
      dateValue = Number.isNaN(parsed) ? Date.now() : Math.min(parsed, Date.now());
      stationName = stationSelect.value;
      const entry = {
        id: existing?.id || uuid(),
        noradID,
        satelliteName,
        date: dateValue,
        stationName,
        method,
        report: reportInput.value,
        note: noteInput.value,
        createdAt: existing?.createdAt || Date.now()
      };
      const log = existing ? Store.log.map((item) => (item.id === existing.id ? entry : item)) : [...Store.log, entry];
      Store.log = log;
      ctx.back();
    });
  }
};

// MARK: - Stations

Screens.stations = {
  title: 'Stations',
  leadingActions: (params, ctx) => [
    { icon: Icons.map, label: 'Compare stations', handler: () => ctx.push('stationCompare') },
    { icon: Icons.save, label: 'Your data', handler: () => ctx.push('backup') }
  ],
  actions: (params, ctx) => [
    { icon: Icons.plus, label: 'Add station', handler: () => openStationMenu(ctx) }
  ],
  build(content, params, ctx) {
    const stations = [...Store.stations].sort((a, b) => a.name.localeCompare(b.name));

    function render() {
      content.innerHTML = '';
      if (stations.length === 0) {
        const empty = h(`<div class="empty"><div class="title">No ground station</div><div>Add one by hand, or use your current location.</div><button class="btn primary" style="margin-top:14px" data-locate>Use my current location</button></div>`);
        empty.querySelector('[data-locate]').addEventListener('click', () => useCurrentLocation(ctx));
        content.appendChild(empty);
        return;
      }
      const list = h('<div class="list"></div>');
      for (const station of stations) {
        const row = h(`<div class="list-row" style="align-items:flex-start">
          <button class="grow" data-open style="display:flex;gap:12px;text-align:left;align-items:center">
            <span style="color:${station.isDefault ? 'var(--accent)' : 'var(--muted)'}">${Icons.location}</span>
            <span class="grow">
              <span class="row" style="gap:6px"><span class="semibold" style="font-size:14px">${esc(station.name)}</span>${station.isDefault ? '<span class="badge accent">Default</span>' : ''}</span>
              <span class="tiny muted mono" style="display:block">${esc(Fmt.coordinates(station.latitude, station.longitude))} · ${esc(Fmt.meters(station.altitudeMeters ?? 0))}</span>
            </span>
          </button>
          <div class="row" style="gap:4px;flex:none">
            ${station.isDefault ? '' : '<button class="btn small" data-default>Default</button>'}
            <button class="btn small danger" data-delete>Delete</button>
          </div>
        </div>`);
        row.querySelector('[data-open]').addEventListener('click', () => ctx.push('stationEditor', { stationId: station.id }));
        row.querySelector('[data-default]')?.addEventListener('click', () => {
          const all = Store.stations.map((s) => ({ ...s, isDefault: s.id === station.id }));
          Store.stations = all;
          rescheduleAlerts();
          ctx.refresh();
        });
        row.querySelector('[data-delete]').addEventListener('click', () => {
          if (!confirm(`Delete ${station.name}?`)) return;
          const wasDefault = station.isDefault;
          let remaining = Store.stations.filter((s) => s.id !== station.id);
          if (wasDefault && remaining.length > 0) {
            remaining = remaining.map((s, index) => ({ ...s, isDefault: index === 0 }));
          }
          Store.stations = remaining;
          rescheduleAlerts();
          ctx.refresh();
        });
        list.appendChild(row);
      }
      content.append(list, h('<div class="caption muted">Live positions, passes and notifications are computed for the default station.</div>'));
    }

    render();
    ctx.onCleanup(() => {});
  }
};

function openStationMenu(ctx) {
  const items = [
    { title: 'Add station', handler: () => ctx.push('stationEditor', {}) },
    { title: 'Use my current location', handler: () => useCurrentLocation(ctx) }
  ];
  const body = h(`<div class="list">${items.map((item, index) => `<button class="list-row" data-i="${index}"><span class="grow">${esc(item.title)}</span></button>`).join('')}</div>`);
  openSheet({
    title: 'Add station',
    body,
    onMount: (bodyEl, close) => {
      bodyEl.querySelectorAll('[data-i]').forEach((button) => {
        button.addEventListener('click', () => { close(); items[Number(button.dataset.i)].handler(); });
      });
    }
  });
}

async function useCurrentLocation(ctx) {
  try {
    const position = await currentLocation();
    const stations = [...Store.stations];
    const isFirst = !stations.some((station) => station.isDefault);
    stations.push({
      id: uuid(),
      name: 'Current location',
      latitude: position.latitude,
      longitude: position.longitude,
      altitudeMeters: Math.max(0, position.altitude || 0),
      isDefault: isFirst,
      createdAt: Date.now()
    });
    Store.stations = stations;
    rescheduleAlerts();
    toast('Station added from your location');
    ctx.refresh();
  } catch (error) {
    toast(error.message || 'Your location could not be determined right now.');
  }
}

Screens.stationEditor = {
  title: (params) => (params.stationId ? 'Edit station' : 'New station'),
  build(content, params, ctx) {
    const existing = params.stationId ? Store.stations.find((station) => station.id === params.stationId) : null;

    const nameInput = h(`<input placeholder="Station name" value="${esc(existing?.name || '')}" autocomplete="off">`);
    const latInput = h(`<input placeholder="48.13510" inputmode="decimal" value="${existing ? existing.latitude.toFixed(5) : ''}">`);
    const lonInput = h(`<input placeholder="11.58200" inputmode="decimal" value="${existing ? existing.longitude.toFixed(5) : ''}">`);
    const altInput = h(`<input placeholder="520" inputmode="numeric" value="${existing ? Math.round(existing.altitudeMeters ?? 0) : '0'}">`);
    const defaultInput = h(`<input type="checkbox" ${existing?.isDefault ? 'checked' : ''}>`);
    const errorEl = h('<div class="caption danger none"></div>');

    const nameCard = h('<div class="card"><div class="tiny muted semibold">NAME</div><div style="margin-top:8px"></div></div>');
    nameCard.querySelector('div:last-child').appendChild(nameInput);
    const positionCard = h(`<div class="card">
      <div class="tiny muted semibold">POSITION</div>
      <div class="field-row"><label>Latitude</label><span data-lat></span></div>
      <div class="field-row"><label>Longitude</label><span data-lon></span></div>
      <div class="field-row"><label>Altitude</label><span data-alt></span></div>
      <div class="caption muted" style="margin-top:6px">Latitude −90 to 90, longitude −180 to 180, altitude in metres.</div>
    </div>`);
    positionCard.querySelector('[data-lat]').appendChild(latInput);
    positionCard.querySelector('[data-lon]').appendChild(lonInput);
    positionCard.querySelector('[data-alt]').appendChild(altInput);
    const defaultCard = h('<div class="card"><div class="field-row"><label>Default station</label><span data-default></span></div></div>');
    defaultCard.querySelector('[data-default]').appendChild(defaultInput);
    const locateButton = h('<button class="btn block">Use my current location</button>');
    const mapButton = h(`<button class="btn block">${Icons.map}<span>Choose on map</span></button>`);
    const saveButton = h('<button class="btn primary block">Save</button>');
    const deleteButton = existing ? h('<button class="btn danger block">Delete station</button>') : null;

    content.append(nameCard, positionCard, mapButton, locateButton, defaultCard, errorEl, saveButton);
    if (deleteButton) content.appendChild(deleteButton);

    mapButton.addEventListener('click', () => {
      const startLat = parse(latInput.value);
      const startLon = parse(lonInput.value);
      const fallbackStation = Store.defaultStation();
      const initial = Number.isFinite(startLat) && Number.isFinite(startLon)
        ? { latitude: startLat, longitude: startLon }
        : (fallbackStation ? { latitude: fallbackStation.latitude, longitude: fallbackStation.longitude } : null);
      openMapPicker(initial, (point) => {
        latInput.value = point.latitude.toFixed(5);
        lonInput.value = point.longitude.toFixed(5);
        if (!nameInput.value.trim()) nameInput.value = 'Picked on map';
      });
    });

    locateButton.addEventListener('click', async () => {
      try {
        const position = await currentLocation();
        latInput.value = position.latitude.toFixed(5);
        lonInput.value = position.longitude.toFixed(5);
        altInput.value = String(Math.round(Math.max(0, position.altitude || 0)));
        if (!nameInput.value.trim()) nameInput.value = 'Current location';
      } catch (error) {
        errorEl.textContent = error.message || 'Your location could not be determined right now.';
        errorEl.classList.remove('none');
      }
    });

    const parse = (text) => {
      const value = parseFloat(String(text).replace(',', '.').trim());
      return Number.isFinite(value) ? value : null;
    };

    saveButton.addEventListener('click', () => {
      const latitude = parse(latInput.value);
      const longitude = parse(lonInput.value);
      if (latitude === null || Math.abs(latitude) > 90) {
        errorEl.textContent = 'Latitude must be a number between −90 and 90.';
        errorEl.classList.remove('none');
        return;
      }
      if (longitude === null || Math.abs(longitude) > 180) {
        errorEl.textContent = 'Longitude must be a number between −180 and 180.';
        errorEl.classList.remove('none');
        return;
      }
      const altitude = parse(altInput.value) ?? 0;
      const name = nameInput.value.trim() || 'Station';
      const stations = [...Store.stations];
      let target = existing ? stations.find((s) => s.id === existing.id) : null;
      if (!target) {
        target = { id: uuid(), name, latitude, longitude, altitudeMeters: altitude, isDefault: false, createdAt: Date.now() };
        stations.push(target);
      }
      target.name = name;
      target.latitude = latitude;
      target.longitude = longitude;
      target.altitudeMeters = altitude;
      const anotherIsDefault = stations.some((s) => s.isDefault && s.id !== target.id);
      if (defaultInput.checked || !anotherIsDefault) {
        for (const station of stations) station.isDefault = station.id === target.id;
      }
      Store.stations = stations;
      rescheduleAlerts();
      ctx.back();
    });

    deleteButton?.addEventListener('click', () => {
      if (!confirm('Delete this station?')) return;
      const wasDefault = existing.isDefault;
      let remaining = Store.stations.filter((s) => s.id !== existing.id);
      if (wasDefault && remaining.length > 0) {
        remaining = remaining.map((station, index) => ({ ...station, isDefault: index === 0 }));
      }
      Store.stations = remaining;
      rescheduleAlerts();
      ctx.back();
    });
  }
};

// MARK: - Compare stations

Screens.stationCompare = {
  title: 'Compare stations',
  build(content, params, ctx) {
    const stations = Store.stations;
    let selected = null;
    let selectedName = '';
    let columns = [];
    let forecasts = {};
    let sort = 'stationOrder';
    let search = '';

    const searchInput = h('<input placeholder="Search a satellite" autocomplete="off" autocapitalize="characters" spellcheck="false">');
    const resultsEl = h('<div></div>');
    const comparisonEl = h('<div></div>');
    content.append(searchInput, resultsEl, comparisonEl);

    function renderSearch() {
      resultsEl.innerHTML = '';
      const needle = search.trim().toLowerCase();
      if (!needle) return;
      const matches = Store.satelliteList().filter((s) => s.name.toLowerCase().includes(needle) || s.noradID.includes(needle)).slice(0, 40);
      if (matches.length === 0) {
        resultsEl.appendChild(h(`<div class="caption muted" style="padding:10px 0">Nothing matches “${esc(search)}”.</div>`));
        return;
      }
      const list = h('<div class="list"></div>');
      for (const record of matches) {
        const row = h(`<button class="list-row"><div class="grow"><div class="semibold ellipsis" style="font-size:14px">${esc(record.name)}</div><div class="tiny muted mono">${esc(record.noradID)}</div></div>${record.noradID === selected?.noradID ? '<span class="accent">✓</span>' : ''}</button>`);
        row.addEventListener('click', () => {
          selected = Store.snapshotOf(record);
          selectedName = record.name;
          search = '';
          searchInput.value = '';
          renderSearch();
          computeColumns();
        });
        list.appendChild(row);
      }
      resultsEl.appendChild(list);
    }

    function renderComparison() {
      comparisonEl.innerHTML = '';
      if (!selected) {
        comparisonEl.appendChild(h('<div style="padding-top:20px"><div class="semibold">Pick a satellite</div><div class="caption muted" style="margin-top:4px">Search for a satellite to compare its next passes across your ground stations.</div></div>'));
        return;
      }
      const header = h(`<div class="row between" style="margin-bottom:10px">
        <div class="grow"><div class="semibold ellipsis">${esc(selectedName)}</div><div class="caption muted">Next 3 passes over each station</div></div>
        <button class="chip" data-sort>${sort === 'bestPass' ? 'Highest pass first' : 'Station order'} ⇅</button>
      </div>`);
      header.querySelector('[data-sort]').addEventListener('click', () => {
        sort = sort === 'stationOrder' ? 'bestPass' : 'stationOrder';
        renderComparison();
      });
      comparisonEl.appendChild(header);

      if (stations.length === 0) {
        comparisonEl.appendChild(h('<div class="caption muted">No ground stations yet. Add one in Stations to compare passes.</div>'));
        return;
      }
      if (columns.length === 0) {
        comparisonEl.appendChild(h(`<div class="caption muted">Predicting passes for ${stations.length} stations…</div>`));
        return;
      }
      const ordered = [...columns].sort((a, b) => {
        if (sort === 'bestPass') return b.best - a.best;
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const bestElevation = Math.max(...columns.map((column) => column.best));
      const scroller = h('<div class="chips" style="align-items:flex-start;gap:12px;overflow-x:auto;padding-bottom:6px"></div>');
      for (const column of ordered) {
        const isBest = column.best >= bestElevation - 1e-6 && column.passes.length > 0;
        const card = h(`<div class="card" style="width:200px;flex:none;padding:12px">
          <div class="row" style="gap:6px">${column.isDefault ? `<span class="accent">${Icons.location}</span>` : ''}<span class="semibold ellipsis" style="font-size:14px">${esc(column.name)}</span></div>
          <div class="tiny muted mono" style="margin-top:2px">${esc(Fmt.coordinates(column.latitude, column.longitude))}</div>
          ${column.passes.length > 0 ? (isBest ? '<span class="badge accent" style="margin-top:6px">Best</span>' : `<div class="tiny muted mono" style="margin-top:4px">−${Fmt.degrees(bestElevation - column.best)} vs best</div>`) : ''}
          <div data-passes style="margin-top:8px"></div>
        </div>`);
        const passWrap = card.querySelector('[data-passes]');
        if (column.passes.length === 0) {
          passWrap.appendChild(h('<div class="caption muted" style="padding:8px 0">No pass in the next 7 days</div>'));
        }
        for (const pass of column.passes) {
          const quality = forecastQuality(forecasts[column.id], pass.culmination);
          const passButton = h(`<button style="display:block;width:100%;text-align:left;padding:10px;border-radius:12px;background:var(--raised);margin-bottom:8px">
            <div class="tiny muted">${esc(Fmt.day(pass.aos))}</div>
            <div class="caption semibold mono">${Fmt.shortTime(pass.aos)}–${Fmt.shortTime(pass.los)}</div>
            <div class="row" style="gap:6px;margin-top:2px"><span class="semibold mono ${pass.maxElevation >= bestElevation - 1e-6 ? 'accent' : ''}">${Fmt.degrees(pass.maxElevation)}</span>${quality ? `<span class="tiny muted">${quality}</span>` : ''}</div>
          </button>`);
          passButton.addEventListener('click', () => ctx.push('passDetail', { noradID: pass.noradID, aos: pass.aos, stationId: column.id }));
          passWrap.appendChild(passButton);
        }
        scroller.appendChild(card);
      }
      comparisonEl.appendChild(scroller);
    }

    async function computeColumns() {
      columns = [];
      forecasts = {};
      renderComparison();
      if (!selected) return;
      const now = Date.now();
      const result = [];
      for (const station of stations) {
        const all = passesAround(selected, Store.observer(station), now);
        const next = all.filter((pass) => pass.aos > now).slice(0, 3);
        result.push({
          id: station.id,
          name: station.name,
          latitude: station.latitude,
          longitude: station.longitude,
          altitudeMeters: station.altitudeMeters ?? 0,
          isDefault: station.isDefault,
          passes: next,
          best: Math.max(-90, ...next.map((pass) => pass.maxElevation))
        });
      }
      columns = result;
      renderComparison();
      for (const column of result) {
        const forecast = await fetchForecast({ latitude: column.latitude, longitude: column.longitude, altitudeMeters: column.altitudeMeters }, false);
        if (forecast) {
          forecasts[column.id] = forecast;
          renderComparison();
        }
      }
    }

    searchInput.addEventListener('input', () => {
      search = searchInput.value;
      renderSearch();
    });
    renderComparison();
  }
};

// MARK: - Map picker

function openMapPicker(initial, onPick) {
  const TILE = 256;
  const MAX_LAT = 85.05112878;
  const clampLat = (lat) => Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const normalizeLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
  const clampZoom = (z) => Math.max(2, Math.min(19, z));

  const hasInitial = initial && Number.isFinite(initial.latitude) && Number.isFinite(initial.longitude);
  let center = hasInitial
    ? { latitude: clampLat(initial.latitude), longitude: normalizeLon(initial.longitude) }
    : { latitude: 25, longitude: 0 };
  let zoom = hasInitial ? 13 : 2;

  const latLonToWorld = (lat, lon, z) => {
    const scale = TILE * 2 ** z;
    const clamped = clampLat(lat);
    const x = ((lon + 180) / 360) * scale;
    const sin = Math.sin(clamped * Math.PI / 180);
    const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
    return { x, y };
  };
  const worldToLatLon = (x, y, z) => {
    const scale = TILE * 2 ** z;
    const lon = (x / scale) * 360 - 180;
    const n = Math.PI - 2 * Math.PI * (y / scale);
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat, lon };
  };

  const body = h(`<div>
    <div class="map-wrap" data-map>
      <div class="map-tiles" data-tiles></div>
      <div class="map-crosshair"></div>
      <div class="map-controls">
        <button class="btn small" data-zoom-in aria-label="Zoom in" style="width:36px;height:36px;padding:0">+</button>
        <button class="btn small" data-zoom-out aria-label="Zoom out" style="width:36px;height:36px;padding:0">−</button>
      </div>
      <div class="map-attrib">© OpenStreetMap contributors</div>
    </div>
    <div class="card" style="margin-top:10px;padding:10px 12px">
      <div class="row between">
        <div>
          <div class="tiny muted">Picked point</div>
          <div class="caption semibold mono" data-coords></div>
        </div>
        <button class="btn small" data-locate>My location</button>
      </div>
    </div>
    <button class="btn primary block" data-use style="margin-top:10px">Use this point</button>
    <div class="caption muted" style="margin-top:8px">Drag the map to move the pin, pinch or use + / − to zoom, then tap “Use this point”.</div>
  </div>`);

  const mapEl = body.querySelector('[data-map]');
  const tilesEl = body.querySelector('[data-tiles]');
  const coordsEl = body.querySelector('[data-coords]');
  const locateButton = body.querySelector('[data-locate]');

  function render() {
    const width = mapEl.clientWidth || 330;
    const height = mapEl.clientHeight || 340;
    const world = latLonToWorld(center.latitude, center.longitude, zoom);
    const left = world.x - width / 2;
    const top = world.y - height / 2;
    const minTileX = Math.floor(left / TILE);
    const maxTileX = Math.floor((left + width) / TILE);
    const minTileY = Math.floor(top / TILE);
    const maxTileY = Math.floor((top + height) / TILE);
    const tileCount = 2 ** zoom;
    const fragment = document.createDocumentFragment();
    for (let ty = minTileY; ty <= maxTileY; ty += 1) {
      if (ty < 0 || ty >= tileCount) continue;
      for (let tx = minTileX; tx <= maxTileX; tx += 1) {
        const wrappedX = ((tx % tileCount) + tileCount) % tileCount;
        const image = document.createElement('img');
        image.className = 'map-tile';
        image.alt = '';
        image.draggable = false;
        image.src = `https://tile.openstreetmap.org/${zoom}/${wrappedX}/${ty}.png`;
        image.style.left = `${Math.round(tx * TILE - left)}px`;
        image.style.top = `${Math.round(ty * TILE - top)}px`;
        fragment.appendChild(image);
      }
    }
    tilesEl.replaceChildren(fragment);
    coordsEl.textContent = Fmt.coordinates(center.latitude, center.longitude);
  }

  const pointers = new Map();
  let lastPinch = 0;

  mapEl.addEventListener('pointerdown', (event) => {
    mapEl.setPointerCapture?.(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      lastPinch = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });
  mapEl.addEventListener('pointermove', (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const current = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, current);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (lastPinch > 0) {
        const steps = Math.log2(distance / lastPinch);
        if (Math.abs(steps) >= 0.2) {
          zoom = clampZoom(zoom + Math.round(steps));
          lastPinch = distance;
          render();
        }
      }
      return;
    }
    const dx = current.x - previous.x;
    const dy = current.y - previous.y;
    if (dx === 0 && dy === 0) return;
    const world = latLonToWorld(center.latitude, center.longitude, zoom);
    const moved = worldToLatLon(world.x - dx, world.y - dy, zoom);
    center = { latitude: clampLat(moved.lat), longitude: normalizeLon(moved.lon) };
    render();
  });
  const endPointer = (event) => {
    pointers.delete(event.pointerId);
    lastPinch = 0;
  };
  mapEl.addEventListener('pointerup', endPointer);
  mapEl.addEventListener('pointercancel', endPointer);
  mapEl.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoom = clampZoom(zoom + (event.deltaY < 0 ? 1 : -1));
    render();
  }, { passive: false });

  body.querySelector('[data-zoom-in]').addEventListener('click', () => {
    zoom = clampZoom(zoom + 1);
    render();
  });
  body.querySelector('[data-zoom-out]').addEventListener('click', () => {
    zoom = clampZoom(zoom - 1);
    render();
  });

  locateButton.addEventListener('click', async () => {
    locateButton.disabled = true;
    locateButton.textContent = 'Locating…';
    try {
      const position = await currentLocation();
      center = { latitude: clampLat(position.latitude), longitude: normalizeLon(position.longitude) };
      zoom = Math.max(zoom, 13);
      render();
    } catch (error) {
      toast(error.message || 'Your location could not be determined right now.');
    } finally {
      locateButton.disabled = false;
      locateButton.textContent = 'My location';
    }
  });

  let close = null;
  body.querySelector('[data-use]').addEventListener('click', () => {
    close?.();
    onPick({ latitude: center.latitude, longitude: center.longitude });
  });

  close = openSheet({ title: 'Choose on map', body });
  render();
  requestAnimationFrame(render);
}

// MARK: - Backup

Screens.backup = {
  title: 'Your data',
  build(content, params, ctx) {
    const stations = Store.stations.length;
    const entries = Store.log.length;
    const saved = Store.favorites.length;
    const tracked = Store.satelliteList().filter((s) => s.isTracked).length;

    const storageCard = h(`<div class="card">
      <div class="row" style="gap:8px"><span class="accent">${Icons.save}</span><span class="semibold">Storage on this device</span></div>
      <div class="caption muted" data-storage-status style="margin-top:6px">Checking…</div>
      <div class="tiny muted mono" data-storage-usage style="margin-top:4px"></div>
      <button class="btn outline block" data-persist style="margin-top:12px">Keep data on this device</button>
    </div>`);

    const backupCard = h(`<div class="card">
      <div class="row" style="gap:8px"><span class="accent">${Icons.share}</span><span class="semibold">Back up</span></div>
      <div class="caption muted" style="margin-top:6px">Ground stations, My list, the sighting log, tracked satellites, alert settings, the export calendar and Doppler frequency choices, in one JSON file. Element sets are left out — they resync from CelesTrak and SatNOGS.</div>
      <button class="btn primary block" style="margin-top:12px" data-backup>Create backup</button>
    </div>`);
    const fileInput = h('<input type="file" accept="application/json,.json" style="display:none">');
    const restoreCard = h(`<div class="card">
      <div class="row" style="gap:8px"><span class="accent">${Icons.refresh}</span><span class="semibold">Restore</span></div>
      <div class="caption muted" style="margin-top:6px">Choose a backup file to merge with what is on this device or replace it. Element sets are never replaced.</div>
      <button class="btn outline block" style="margin-top:12px" data-restore>Choose file…</button>
    </div>`);
    const footer = h(`<div class="caption muted mono">Backup format version 1<br>${stations} ${stations === 1 ? 'station' : 'stations'} · ${entries} log ${entries === 1 ? 'entry' : 'entries'} · ${saved} in My list · ${tracked} tracked ${tracked === 1 ? 'satellite' : 'satellites'}</div>`);
    content.append(storageCard, backupCard, restoreCard, fileInput, footer);

    const storageStatus = storageCard.querySelector('[data-storage-status]');
    const storageUsage = storageCard.querySelector('[data-storage-usage]');
    const persistButton = storageCard.querySelector('[data-persist]');

    async function refreshStorageCard() {
      const persisted = await storagePersisted();
      const kind = storageKind();
      storageStatus.innerHTML = persisted
        ? `✓ Persistent storage is on. Changes you save are kept by the browser in ${esc(kind)} and won't be cleared to make room for other data.`
        : `Changes you save are stored in ${esc(kind)} on this device. Storage is best-effort until it is made persistent — the browser may clear it if space runs low.`;
      persistButton.style.display = persisted ? 'none' : '';
      const estimate = await storageEstimate();
      if (estimate && estimate.usage != null) {
        storageUsage.textContent = `${(estimate.usage / 1048576).toFixed(1)} MB used on this device`;
      }
    }

    persistButton.addEventListener('click', async () => {
      persistButton.disabled = true;
      const granted = await requestPersistentStorage();
      flushStorage();
      persistButton.disabled = false;
      await refreshStorageCard();
      toast(granted
        ? 'Persistent storage is on'
        : 'The browser kept storage best-effort. Adding the app to your Home Screen helps protect it.');
    });
    flushStorage();
    refreshStorageCard();

    backupCard.querySelector('[data-backup]').addEventListener('click', () => {
      const backup = makeBackup();
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
      downloadTextFile(`OrbitTracker-Backup-${stamp}.json`, JSON.stringify(backup, null, 2), 'application/json');
      toast('Backup downloaded');
    });

    restoreCard.querySelector('[data-restore]').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const backup = decodeBackup(text);
        const body = h(`<div>
          <div class="caption muted">Made ${esc(Fmt.dayAndTime(backup.exportedAt))} with ${(backup.stations || []).length} stations, ${(backup.logEntries || []).length} log entries and ${(backup.tracked || []).length} tracked satellites.</div>
          <button class="btn block" style="margin-top:12px" data-merge>Merge with this device</button>
          <button class="btn danger block" style="margin-top:8px" data-replace>Replace everything</button>
        </div>`);
        const close = openSheet({ title: 'Restore this backup?', body });
        body.querySelector('[data-merge]').addEventListener('click', () => {
          close();
          const summary = restoreBackup(backup, 'merge');
          rescheduleAlerts();
          toast(`Restored ${summary.stations} stations, ${summary.logEntries} log entries and ${summary.tracked} tracked satellites.`);
          ctx.refresh();
        });
        body.querySelector('[data-replace]').addEventListener('click', () => {
          close();
          const summary = restoreBackup(backup, 'replace');
          rescheduleAlerts();
          toast(`Restored ${summary.stations} stations, ${summary.logEntries} log entries and ${summary.tracked} tracked satellites.`);
          ctx.refresh();
        });
      } catch (error) {
        toast(error.message || 'The file could not be opened.');
      } finally {
        fileInput.value = '';
      }
    });
  }
};
