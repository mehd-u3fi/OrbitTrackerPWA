// Catalog, satellite detail, pass detail, Doppler, groups, week plan,
// calendar export and pass alert screens.

import { h, esc, Fmt, Icons, toast, openSheet } from './format.js';
import { Store, uuid } from './store.js';
import { liveState, visibleStars, visiblePlanets, starHorizontal } from './astro.js';
import {
  predictPasses, passesAround, nextPassStart, orbitalPeriodMinutes,
  dopplerProfile, rangeRate, downlinkShift, uplinkShift,
  SKY_CHART_SPAN
} from './passes.js';
import {
  parseTLE, noradIDFromLine1, epochFromLine1, fetchCelestrak, CELESTRAK_GROUPS,
  syncCompleteCatalog, fetchOrbitalByNorad, fetchSatelliteMetadata, cacheMetadata,
  fetchObservations, fetchForecast, forecastHour, forecastQuality, skyQuality,
  transmittersFor, refreshTransmittersFor, transmitterFrequency, refreshAllTransmitters,
  frequencyFromSearchText, frequencySearchMatches, passesToICS, downloadTextFile,
  calendarNotes, rescheduleAlerts, notificationPermission, requestNotificationPermission
} from './services.js';
import { drawPolarPlot, drawElevationChart, drawDopplerChart } from './charts.js';

const QUALITY_ICON = { clear: '☀', partlyCloudy: '⛅', overcast: '☁', precipitation: '🌧' };

const Screens = {};

function stationOrNull() {
  return Store.defaultStation();
}

function menuSheet(title, items) {
  const body = h(`<div class="list">${items.map((item, index) => `
    <button class="list-row" data-i="${index}">
      <span class="grow">${esc(item.title)}</span>
      ${item.detail ? `<span class="caption muted">${esc(item.detail)}</span>` : ''}
      ${item.checked ? `<span class="accent">✓</span>` : ''}
    </button>`).join('')}</div>`);
  openSheet({
    title,
    body,
    onMount: (bodyEl, close) => {
      bodyEl.querySelectorAll('[data-i]').forEach((button) => {
        button.addEventListener('click', () => {
          close();
          items[Number(button.dataset.i)].handler();
        });
      });
    }
  });
}

function sunlitBadge(pass) {
  return pass.isSunlitPass ? '<span class="badge plain warm">☀ Sunlit</span>' : '';
}

function qualityBadge(quality) {
  if (!quality) return '';
  return `<span class="badge plain muted">${QUALITY_ICON[quality] || ''} ${esc({ clear: 'Clear', partlyCloudy: 'Partly cloudy', overcast: 'Overcast', precipitation: 'Precipitation' }[quality])}</span>`;
}

function stationLine(station) {
  if (!station) {
    return `<div class="row-top">
      <span class="warm">⚠</span>
      <div><div class="semibold" style="font-size:14px">No default ground station</div>
      <div class="caption muted">Add one in Stations to see live positions and passes.</div></div>
    </div>`;
  }
  return `<div class="row between">
      <div class="row" style="gap:6px"><span class="accent">${Icons.location}</span><span class="semibold">${esc(station.name)}</span></div>
      <span class="caption muted mono" data-above-count></span>
    </div>
    <div class="caption muted mono" style="margin-top:4px">${esc(Fmt.coordinates(station.latitude, station.longitude))}</div>`;
}

function polarCard(title, caption, canvasHtml) {
  return `<div class="row between"><h3 style="margin:0;font-size:15px" class="semibold">${esc(title)}</h3><span class="caption muted mono" data-focus-caption>${esc(caption)}</span></div>${canvasHtml}`;
}

// MARK: - Satellites list

const catalogState = {
  search: '',
  filterSaved: false,
  filterTracked: false,
  filterAbove: false,
  filterWithTransmitters: false,
  groupIDs: new Set(),
  sort: 'name'
};

const SORT_TITLES = {
  name: ['Name', 'Name'],
  elevation: ['Highest elevation now', 'Elevation'],
  nextPass: ['Soonest next pass', 'Next pass'],
  norad: ['NORAD ID', 'NORAD ID']
};

Screens.satellites = {
  title: 'Satellites',
  leadingActions: (params, ctx) => [
    { icon: Icons.refresh, label: 'Resync', handler: () => openResyncSheet(ctx) },
    { icon: Icons.bell, label: 'Pass alerts', handler: () => ctx.push('alerts') }
  ],
  actions: (params, ctx) => [
    { icon: Icons.calendar, label: 'This week', handler: () => ctx.push('weekPlan') },
    { icon: Icons.plus, label: 'Add element set', handler: () => ctx.push('addSatellite') }
  ],
  build(content, params, ctx) {
    const station = stationOrNull();
    const header = h(`<div class="card">${stationLine(station)}<div data-sync-status style="margin-top:8px"></div></div>`);
    const chips = h('<div class="chips"></div>');
    const searchWrap = h(`<div class="row" style="gap:8px">
      <input data-search placeholder="Search name, NORAD ID or 145.800" value="${esc(catalogState.search)}" autocomplete="off" autocapitalize="characters" spellcheck="false">
    </div>`);
    const meta = h('<div class="section-head"><span class="caption muted" data-count></span><button class="chip" data-sort></button></div>');
    const list = h('<div class="list"></div>');
    const empty = h('<div class="empty none"></div>');
    content.append(header, chips, searchWrap, meta, list, empty);

    const rowRefs = new Map();
    const nextPassStarts = new Map();
    let liveStates = new Map();
    let nextPassToken = 0;

    function selectedGroupMembers() {
      if (catalogState.groupIDs.size === 0) return null;
      const groups = Store.groups.filter((g) => catalogState.groupIDs.has(g.id));
      if (groups.length === 0) return null;
      return new Set(groups.flatMap((g) => g.memberIDs));
    }

    function frequencyQuery() {
      return frequencyFromSearchText(catalogState.search);
    }

    function filteredRecords() {
      let records = Store.satelliteList();
      const freq = frequencyQuery();
      const matches = freq ? frequencySearchMatches(freq) : null;
      if (freq) {
        records = records.filter((record) => matches[record.noradID]);
      } else if (catalogState.search.trim()) {
        const needle = catalogState.search.trim().toLowerCase();
        records = records.filter((record) => record.name.toLowerCase().includes(needle) || record.noradID.toLowerCase().includes(needle));
      }
      if (catalogState.filterSaved) {
        const favorites = new Set(Store.favorites);
        records = records.filter((record) => favorites.has(record.noradID));
      }
      if (catalogState.filterTracked) records = records.filter((record) => record.isTracked);
      if (catalogState.filterAbove) records = records.filter((record) => (liveStates.get(record.noradID)?.elevation ?? -90) > 0);
      if (catalogState.filterWithTransmitters) records = records.filter((record) => transmittersFor(record.noradID).length > 0);
      const members = selectedGroupMembers();
      if (members) records = records.filter((record) => members.has(record.noradID));
      return records;
    }

    function sortedRecords(records) {
      const sort = catalogState.sort;
      if (sort === 'norad') {
        return [...records].sort((a, b) => (parseInt(a.noradID, 10) || Number.MAX_SAFE_INTEGER) - (parseInt(b.noradID, 10) || Number.MAX_SAFE_INTEGER) || a.noradID.localeCompare(b.noradID));
      }
      if (sort === 'elevation') {
        return [...records].sort((a, b) => (liveStates.get(b.noradID)?.elevation ?? -90) - (liveStates.get(a.noradID)?.elevation ?? -90) || a.name.localeCompare(b.name));
      }
      if (sort === 'nextPass') {
        const rank = (record) => {
          const value = nextPassStarts.get(record.noradID);
          if (value === undefined) return { rank: 1, date: Infinity };
          if (value === null) return { rank: 2, date: Infinity };
          return { rank: 0, date: value };
        };
        return [...records].sort((a, b) => {
          const ra = rank(a);
          const rb = rank(b);
          if (ra.rank !== rb.rank) return ra.rank - rb.rank;
          if (ra.date !== rb.date) return ra.date - rb.date;
          return a.name.localeCompare(b.name);
        });
      }
      return records;
    }

    function updateHeaderCount() {
      const above = [...liveStates.values()].filter((state) => state.elevation > 0).length;
      const countEl = header.querySelector('[data-above-count]');
      if (countEl) countEl.textContent = `${above} above horizon`;
    }

    function renderChips() {
      chips.innerHTML = '';
      const makeChip = (title, isOn, handler, extra = '') => {
        const chip = h(`<button class="chip ${isOn ? 'on' : ''}">${extra}${esc(title)}</button>`);
        chip.addEventListener('click', handler);
        chips.appendChild(chip);
      };
      const savedCount = Store.favorites.length;
      makeChip(`My list${savedCount ? ` (${savedCount})` : ''}`, catalogState.filterSaved, () => {
        catalogState.filterSaved = !catalogState.filterSaved;
        renderChips();
        renderList();
      }, '★ ');
      makeChip('Alerts', catalogState.filterTracked, () => { catalogState.filterTracked = !catalogState.filterTracked; renderChips(); renderList(); }, '🔔 ');
      makeChip('Above horizon', catalogState.filterAbove, () => { catalogState.filterAbove = !catalogState.filterAbove; renderChips(); renderList(); });
      makeChip('Has transmitters', catalogState.filterWithTransmitters, () => {
        catalogState.filterWithTransmitters = !catalogState.filterWithTransmitters;
        renderChips();
        renderList();
        if (catalogState.filterWithTransmitters && Object.keys(Store.transmitters.bySatellite).length === 0) {
          refreshAllTransmitters().then(() => renderList()).catch(() => {});
        }
      });
      for (const group of Store.groups) {
        const isOn = catalogState.groupIDs.has(group.id);
        const color = groupColor(group);
        const chip = h(`<button class="chip ${isOn ? 'on' : ''}" style="${isOn ? `color:${color};border-color:${color};background:${color}22` : ''}"><span class="dot"></span>${esc(group.name)}</button>`);
        chip.addEventListener('click', () => {
          if (catalogState.groupIDs.has(group.id)) catalogState.groupIDs.delete(group.id);
          else catalogState.groupIDs.add(group.id);
          renderChips();
          renderList();
        });
        chips.appendChild(chip);
      }
      const groupsChip = h(`<button class="chip">${Icons.folder} Groups</button>`);
      groupsChip.addEventListener('click', () => ctx.push('groups'));
      chips.appendChild(groupsChip);
    }

    function renderRow(record) {
      const freq = frequencyQuery();
      const match = freq ? frequencySearchMatches(freq)[record.noradID] : null;
      const isFavorite = Store.isFavorite(record.noradID);
      const subtitle = match && transmitterFrequency(match)
        ? `${Fmt.megahertz(transmitterFrequency(match))} · ${match.mode || match.type.toLowerCase()}`
        : `${record.noradID} · ${record.source}`;
      const row = h(`<div class="list-row row-split" data-row="${esc(record.noradID)}">
        <button class="row-main" data-norad="${esc(record.noradID)}">
          <span class="grow" style="min-width:0">
            <span class="row" style="gap:5px"><span class="semibold ellipsis" style="font-size:14px">${esc(record.name)}</span>${record.isTracked ? '<span class="accent" style="font-size:11px">🔔</span>' : ''}</span>
            <span class="tiny muted ellipsis mono" data-subtitle style="display:block;${match ? 'color:var(--accent)' : ''}">${esc(subtitle)}</span>
          </span>
          <span style="text-align:right">
            <span class="mono" data-elev style="display:block;font-size:14px">—</span>
            <span class="tiny muted mono" data-horizon style="display:block"></span>
          </span>
        </button>
        <button class="row-star ${isFavorite ? 'on' : ''}" data-star aria-label="${isFavorite ? 'Remove from My list' : 'Save to My list'}">${isFavorite ? '★' : '☆'}</button>
      </div>`);
      row.querySelector('[data-norad]').addEventListener('click', () => ctx.push('satelliteDetail', { noradID: record.noradID }));
      row.querySelector('[data-star]').addEventListener('click', (event) => {
        event.stopPropagation();
        const nowFavorite = Store.toggleFavorite(record.noradID);
        const button = event.currentTarget;
        button.classList.toggle('on', nowFavorite);
        button.textContent = nowFavorite ? '★' : '☆';
        button.setAttribute('aria-label', nowFavorite ? 'Remove from My list' : 'Save to My list');
        renderChips();
        if (catalogState.filterSaved) renderList();
        toast(nowFavorite ? `${record.name} saved to My list` : `${record.name} removed from My list`);
      });
      return row;
    }

    function renderList() {
      const items = sortedRecords(filteredRecords());
      list.innerHTML = '';
      rowRefs.clear();
      for (const record of items) {
        const row = renderRow(record);
        rowRefs.set(record.noradID, row);
        list.appendChild(row);
      }
      const freq = frequencyQuery();
      const countText = freq ? `${items.length} objects near ${Fmt.megahertz(freq)}` : `${items.length} objects`;
      const filtered = catalogState.filterSaved || catalogState.filterTracked || catalogState.filterAbove || catalogState.filterWithTransmitters || selectedGroupMembers() !== null;
      const lastSync = Store.lastSync;
      meta.querySelector('[data-count]').textContent = `${countText}${filtered ? ' · filtered' : ''}${lastSync ? ` · synced ${Fmt.shortTime(lastSync)}` : ''}`;
      meta.querySelector('[data-sort]').textContent = `⇅ ${SORT_TITLES[catalogState.sort][1]}`;

      if (items.length === 0) {
        empty.classList.remove('none');
        if (freq && Object.keys(Store.transmitters.bySatellite).length === 0) {
          empty.textContent = 'Loading transmitter data…';
        } else if (freq) {
          empty.textContent = `No object carries an active transmitter near ${Fmt.megahertz(freq)}.`;
        } else if (Store.satelliteList().length === 0) {
          empty.textContent = 'The catalog is empty. Resync from CelesTrak or add element data by hand.';
        } else if (catalogState.filterSaved && Store.favorites.length === 0 && !catalogState.search) {
          empty.textContent = 'Your list is empty — tap ☆ on any satellite to save it here.';
        } else if (filtered) {
          empty.textContent = catalogState.search ? `Nothing matches “${catalogState.search}” with the active filters.` : 'No objects match the active filters.';
        } else {
          empty.textContent = `Nothing matches “${catalogState.search}”.`;
        }
      } else {
        empty.classList.add('none');
      }

      updateLive();
      if (catalogState.sort === 'nextPass' && station) scheduleNextPasses(items);
    }

    let nextPassTimer = null;
    function scheduleNextPasses(items) {
      const token = ++nextPassToken;
      clearTimeout(nextPassTimer);
      const observer = Store.observer(station);
      const queue = items.filter((record) => !nextPassStarts.has(record.noradID));
      const step = () => {
        if (token !== nextPassToken) return;
        const record = queue.shift();
        if (!record) return;
        const value = nextPassStart(Store.snapshotOf(record), observer, Date.now());
        nextPassStarts.set(record.noradID, value);
        updateRow(record);
        if (queue.length % 4 === 0) renderListOrderOnly();
        nextPassTimer = setTimeout(step, 0);
      };
      nextPassTimer = setTimeout(step, 0);
    }

    function renderListOrderOnly() {
      const items = sortedRecords(filteredRecords());
      items.forEach((record) => {
        const row = rowRefs.get(record.noradID);
        if (row && row.parentElement === list) list.appendChild(row);
      });
    }

    function updateRow(record) {
      const row = rowRefs.get(record.noradID);
      if (!row) return;
      const state = liveStates.get(record.noradID);
      const elevEl = row.querySelector('[data-elev]');
      const horizonEl = row.querySelector('[data-horizon]');
      if (state) {
        elevEl.textContent = Fmt.degrees(state.elevation);
        horizonEl.textContent = state.elevation > 0 ? '● above horizon' : '○ below';
        horizonEl.style.color = state.elevation > 0 ? 'var(--accent)' : 'var(--muted)';
      } else {
        elevEl.textContent = '—';
        horizonEl.textContent = '';
      }
      const subtitle = row.querySelector('[data-subtitle]');
      if (catalogState.sort === 'nextPass' && nextPassStarts.has(record.noradID)) {
        const value = nextPassStarts.get(record.noradID);
        subtitle.textContent = value ? `next pass ${Fmt.day(value)} ${Fmt.shortTime(value)}` : 'no pass in 7 days';
      }
    }

    function updateLive() {
      if (!station) return;
      const observer = Store.observer(station);
      const now = Date.now();
      const records = [...rowRefs.keys()].map((noradID) => Store.satellite(noradID)).filter(Boolean);
      for (const record of records) {
        const state = liveState(Store.snapshotOf(record), observer, now);
        if (state) liveStates.set(record.noradID, state);
      }
      for (const record of records) updateRow(record);
      updateHeaderCount();
      if (catalogState.sort === 'elevation' && catalogState.sort === 'elevation') renderListOrderOnlyIfElevation();
      if (catalogState.filterAbove) renderList();
    }

    function renderListOrderOnlyIfElevation() {
      const items = sortedRecords(filteredRecords());
      items.forEach((record) => {
        const row = rowRefs.get(record.noradID);
        if (row) list.appendChild(row);
      });
    }

    searchWrap.querySelector('[data-search]').addEventListener('input', (event) => {
      catalogState.search = event.target.value;
      renderList();
      const freq = frequencyQuery();
      if (freq && Object.keys(Store.transmitters.bySatellite).length === 0) {
        refreshAllTransmitters().then(() => renderList()).catch(() => {});
      }
    });

    meta.querySelector('[data-sort]').addEventListener('click', () => {
      menuSheet('Sort catalog', Object.entries(SORT_TITLES).map(([id, [title]]) => ({
        title,
        checked: catalogState.sort === id,
        handler: () => {
          catalogState.sort = id;
          nextPassStarts.clear();
          renderList();
        }
      })));
    });

    renderChips();
    renderList();
    if (meta.querySelector('[data-sync-status]')) meta; // header sync status stays empty until a sync runs

    const timer = setInterval(updateLive, 2000);
    ctx.onCleanup(() => clearInterval(timer));
    ctx.onCleanup(() => clearTimeout(nextPassTimer));
  }
};

function groupColor(group) {
  const colors = {
    teal: '#6bdec9', blue: '#6badea', purple: '#ad8cfa', amber: '#fabf6b', pink: '#fa85b8', green: '#8ce085'
  };
  return colors[group.colorName] || colors.teal;
}

function openResyncSheet(ctx) {
  const status = h('<div class="caption muted"></div>');
  const body = h('<div></div>');
  const list = h('<div class="list"></div>');
  const makeRow = (title, handler) => {
    const row = h(`<button class="list-row"><span class="grow">${esc(title)}</span><span class="chev">›</span></button>`);
    row.addEventListener('click', handler);
    return row;
  };
  list.appendChild(makeRow('Sync complete catalog', () => {
    close();
    runSync(ctx, 'complete');
  }));
  for (const group of CELESTRAK_GROUPS) {
    list.appendChild(makeRow(group.title, () => {
      close();
      runSync(ctx, group.id);
    }));
  }
  body.append(status, list);
  const close = openSheet({ title: 'Resync from CelesTrak', body });

  function runSync(ctx, groupId) {
    const content = document.querySelector('.content');
    const banner = h(`<div class="card" data-sync-banner><div class="caption muted">${groupId === 'complete' ? 'Fetching the complete catalog…' : 'Resyncing from CelesTrak…'}</div></div>`);
    content?.prepend(banner);
    const finish = (message) => {
      banner.remove();
      toast(message);
      ctx.refresh();
    };
    if (groupId === 'complete') {
      syncCompleteCatalog((stage) => { banner.querySelector('div').textContent = stage; })
        .then((summary) => {
          rescheduleAlerts();
          finish(`Catalog synced · ${summary.added} added, ${summary.updated} updated`);
        })
        .catch((error) => finish(error.message || 'The catalog could not be synced.'));
    } else {
      const group = CELESTRAK_GROUPS.find((entry) => entry.id === groupId);
      fetchCelestrak(groupId)
        .then((entries) => {
          const summary = Store.upsertEntries(entries, `CelesTrak · ${group?.title || groupId}`);
          Store.lastSync = Date.now();
          rescheduleAlerts();
          finish(`${group?.title || groupId} · ${summary.added} added, ${summary.updated} updated`);
        })
        .catch((error) => finish(error.message || 'CelesTrak could not be reached.'));
    }
  }
}

// MARK: - Satellite detail

Screens.satelliteDetail = {
  title: (params) => Store.satellite(params.noradID)?.name || 'Satellite',
  actions: (params, ctx) => {
    const station = stationOrNull();
    if (!station || !Store.satellite(params.noradID)) return [];
    return [{ icon: Icons.wave, label: 'Doppler', handler: () => ctx.push('doppler', { noradID: params.noradID }) }];
  },
  build(content, params, ctx) {
    const record = Store.satellite(params.noradID);
    if (!record) {
      content.appendChild(h('<div class="empty"><div class="title">Satellite not in the catalog</div></div>'));
      return;
    }
    const snapshot = Store.snapshotOf(record);
    const station = stationOrNull();
    const observer = station ? Store.observer(station) : null;

    const liveCard = h(`<div class="card">
      <div class="row between"><span class="caption muted">${station ? `From ${esc(station.name)}` : 'No default station'}</span><span data-live-badge></span></div>
      <div class="row" style="align-items:baseline;gap:8px;margin-top:6px">
        <span class="big medium mono" data-live-elev>—</span>
        <span class="caption muted">elevation</span>
      </div>
      <div class="stat-grid" style="margin-top:10px">
        <div><div class="stat-label">Azimuth</div><div class="stat-value" data-live-az>—</div></div>
        <div><div class="stat-label">Range</div><div class="stat-value" data-live-range>—</div></div>
        <div><div class="stat-label">Altitude</div><div class="stat-value" data-live-alt>—</div></div>
        <div><div class="stat-label">Speed</div><div class="stat-value" data-live-speed>—</div></div>
      </div>
      <div class="caption muted mono" style="margin-top:8px" data-live-subpoint>${station ? '' : 'Choose a default ground station to see azimuth and elevation.'}</div>
    </div>`);

    const saveButton = h(`<button class="list-row row-split" style="border-radius:var(--radius);border:1px solid var(--stroke);background:var(--surface);padding:0">
      <span class="row-main" style="padding:12px 14px">
        <span class="row-star" data-save-star style="padding:0;font-size:20px"></span>
        <span class="grow semibold" data-save-label style="font-size:14px"></span>
      </span>
    </button>`);

    function renderSaveButton() {
      const saved = Store.isFavorite(record.noradID);
      saveButton.querySelector('[data-save-star]').textContent = saved ? '★' : '☆';
      saveButton.querySelector('[data-save-star]').style.color = saved ? 'var(--warm)' : 'var(--muted)';
      saveButton.querySelector('[data-save-label]').textContent = saved ? 'Saved in My list — tap to remove' : 'Save to My list';
      saveButton.querySelector('[data-save-label]').style.color = saved ? 'var(--accent)' : '';
    }
    saveButton.addEventListener('click', () => {
      const saved = Store.toggleFavorite(record.noradID);
      renderSaveButton();
      toast(saved ? `${record.name} saved to My list` : `${record.name} removed from My list`);
    });
    renderSaveButton();

    const skyCanvas = h('<canvas></canvas>');
    const legend = h('<div class="row" style="gap:16px"></div>');
    const skyCaption = h('<span class="caption muted mono"></span>');
    const skyCard = h(`<div class="card">
      <div class="row between"><span class="semibold" style="font-size:15px">Sky plot</span>${skyCaption.outerHTML}</div>
      <div data-sky-canvas></div>
      <div data-sky-legend></div>
      <div class="caption muted" data-sky-empty style="display:none"></div>
    </div>`);
    const skyCaptionEl = skyCard.querySelector('[data-focus-caption]') || skyCard.querySelector('.caption.muted.mono');
    skyCard.querySelector('[data-sky-canvas]').appendChild(skyCanvas);
    const skyLegendEl = skyCard.querySelector('[data-sky-legend]');
    const skyEmptyEl = skyCard.querySelector('[data-sky-empty]');

    const infoCard = h('<div class="card"><div class="row between"><span class="semibold" style="font-size:15px">Satellite information</span><button class="btn small" data-meta-resync>Resync</button></div><div data-info-body style="margin-top:8px"></div></div>');

    const transmitterCard = h('<div class="card"><div class="row between"><span class="semibold" style="font-size:15px">Transmitters</span><button class="btn small" data-tx-refresh>Refresh</button></div><div data-tx-body style="margin-top:8px"></div></div>');

    const observationCard = h('<div class="card"><div class="row between"><span class="semibold" style="font-size:15px">SatNOGS observations</span><button class="btn small" data-obs-all>View</button></div><div data-obs-body style="margin-top:8px"></div></div>');

    const passesCard = h(`<div class="card">
      <div class="row between"><span class="semibold" style="font-size:15px">Upcoming</span><button class="btn small" data-calendar ${station ? '' : 'disabled'}>Add to calendar</button></div>
      <div class="field-row" style="margin-top:8px">
        <label class="row" style="gap:8px"><span>${record.isTracked ? '🔔' : '🔕'}</span><span>Notify me before passes</span></label>
        <input type="checkbox" data-tracked ${record.isTracked ? 'checked' : ''}>
      </div>
      <div class="caption muted" data-weather-line style="margin-top:6px"></div>
      <div data-passes-body></div>
    </div>`);

    content.append(liveCard, saveButton, skyCard, infoCard, transmitterCard, observationCard, passesCard);

    let live = null;
    let passes = [];
    let focusPass = null;
    let forecast = null;
    let intervalId = null;
    let loadingMetadata = false;
    let loadingObservations = true;
    let metadataFailed = false;
    let transmittersFailed = false;
    let observationsFailed = false;
    const SATNOGS_UNREACHABLE = "SatNOGS could not be reached — this copy may be running without its server.";

    function updateLive() {
      if (!observer) return;
      const state = liveState(snapshot, observer, Date.now());
      live = state;
      if (!state) return;
      liveCard.querySelector('[data-live-elev]').textContent = Fmt.degrees(state.elevation);
      liveCard.querySelector('[data-live-az]').textContent = Fmt.degrees(state.azimuth);
      liveCard.querySelector('[data-live-range]').textContent = Fmt.kilometers(state.range);
      liveCard.querySelector('[data-live-alt]').textContent = Fmt.kilometers(state.altitude);
      liveCard.querySelector('[data-live-speed]').textContent = Fmt.speed(state.speed);
      liveCard.querySelector('[data-live-subpoint]').textContent = `Sub-satellite point ${Fmt.coordinates(state.subLatitude, state.subLongitude)}`;
      const badge = liveCard.querySelector('[data-live-badge]');
      badge.innerHTML = state.elevation > 0 ? '<span class="badge accent">Above horizon</span>' : '<span class="badge">Below horizon</span>';
      drawPolarPlot(skyCanvas, focusPass?.samples || [], live);
    }

    function renderSky() {
      if (!station) {
        skyEmptyEl.style.display = '';
        skyEmptyEl.textContent = 'Passes need a default ground station.';
        skyCaptionEl.textContent = '';
        drawPolarPlot(skyCanvas, [], null);
        return;
      }
      skyEmptyEl.style.display = 'none';
      focusPass = passes.find((pass) => pass.contains(Date.now())) || passes.find((pass) => pass.aos > Date.now()) || null;
      skyCaptionEl.textContent = focusPass ? (focusPass.contains(Date.now()) ? 'pass under way' : `next pass ${Fmt.day(focusPass.aos)}`) : '';
      drawPolarPlot(skyCanvas, focusPass?.samples || [], live);
      skyLegendEl.innerHTML = focusPass
        ? `<div class="row" style="gap:16px;margin-top:6px"><span class="tiny muted">AOS <span class="accent">${Fmt.shortTime(focusPass.aos)}</span></span><span class="tiny muted">MAX <span class="accent">${Fmt.degrees(focusPass.maxElevation)}</span></span><span class="tiny muted">LOS <span class="accent">${Fmt.shortTime(focusPass.los)}</span></span></div>`
        : '<div class="caption muted" style="margin-top:6px">No pass above the horizon in the next 7 days.</div>';
    }

    function passRow(pass) {
      const quality = pass.aos > Date.now() && forecast ? forecastQuality(forecast, pass.culmination) : null;
      const row = h(`<button class="list-row" style="padding:9px 0;border-bottom:1px solid var(--stroke);width:100%">
        <div class="grow">
          <div class="tiny muted">${esc(Fmt.day(pass.aos))}</div>
          <div class="mono semibold" style="font-size:14px">${Fmt.shortTime(pass.aos)} – ${Fmt.shortTime(pass.los)}</div>
          <div class="row" style="gap:10px;margin-top:3px">${qualityBadge(quality)}${sunlitBadge(pass)}</div>
        </div>
        <div style="text-align:right">
          <div class="semibold mono">${Fmt.degrees(pass.maxElevation)}</div>
          <div class="tiny muted mono">${Fmt.duration(pass.duration)}</div>
        </div>
        <span class="chev">›</span>
      </button>`);
      row.addEventListener('click', () => ctx.push('passDetail', { noradID: pass.noradID, aos: pass.aos }));
      return row;
    }

    function renderPasses() {
      const body = passesCard.querySelector('[data-passes-body]');
      body.innerHTML = '';
      if (!station) {
        body.appendChild(h('<div class="caption muted" style="padding:10px 0">Set a default station to predict passes.</div>'));
        return;
      }
      const now = Date.now();
      const upcoming = passes.filter((pass) => pass.aos > now).slice(0, 12);
      const past = passes.filter((pass) => pass.los <= now).sort((a, b) => b.aos - a.aos).slice(0, 6);
      if (upcoming.length === 0) {
        body.appendChild(h('<div class="caption muted" style="padding:10px 0">Nothing rises above this station in the next 7 days.</div>'));
      } else {
        for (const pass of upcoming) body.appendChild(passRow(pass));
      }
      body.appendChild(h('<div class="row between" style="margin-top:14px"><span class="semibold" style="font-size:15px">Last 24 hours</span><span class="caption muted">most recent first</span></div>'));
      if (past.length === 0) {
        body.appendChild(h('<div class="caption muted" style="padding:10px 0">No pass in the last 24 hours.</div>'));
      } else {
        for (const pass of past) body.appendChild(passRow(pass));
      }
    }

    passesCard.querySelector('[data-tracked]').addEventListener('change', (event) => {
      Store.saveSatellite(record.noradID, { isTracked: event.target.checked });
      rescheduleAlerts();
    });
    passesCard.querySelector('[data-calendar]').addEventListener('click', () => ctx.push('calendarExport', { noradID: record.noradID }));

    passesCard.querySelector('[data-weather-line]').textContent = station ? 'No sky forecast' : '';
    async function loadWeather(force = false) {
      if (!station) return;
      forecast = await fetchForecast(observer, force);
      passesCard.querySelector('[data-weather-line]').textContent = forecast
        ? `Sky forecast ${Fmt.age(forecast.fetchedAt)} · Open-Meteo`
        : 'No sky forecast';
      renderPasses();
    }

    // Info, transmitters and observations load independently.
    function renderInfo() {
      const body = infoCard.querySelector('[data-info-body]');
      const metadata = Store.metadata[record.noradID];
      if (metadata) {
        const aliasList = (metadata.aliases || '').split(',').map((s) => s.trim()).filter(Boolean);
        body.innerHTML = `
          ${aliasList.length ? `<div class="row between"><span class="caption muted">Also known as</span><span class="caption semibold">${esc(aliasList.join(' · '))}</span></div>` : ''}
          <div class="row between"><span class="caption muted">Status</span><span class="caption semibold">${esc((metadata.status || '').replace(/^./, (c) => c.toUpperCase()))}</span></div>
          ${metadata.operatorName && metadata.operatorName !== 'None' ? `<div class="row between"><span class="caption muted">Operator</span><span class="caption semibold">${esc(metadata.operatorName)}</span></div>` : ''}
          ${metadata.countries ? `<div class="row between"><span class="caption muted">Countries</span><span class="caption semibold">${esc(metadata.countries)}</span></div>` : ''}
          ${metadata.launched ? `<div class="row between"><span class="caption muted">Launched</span><span class="caption semibold">${esc(Fmt.dayAndTime(metadata.launched))}</span></div>` : ''}
          ${metadata.website ? `<a class="caption semibold" href="${esc(metadata.website)}" target="_blank" rel="noopener">Open mission website ↗</a>` : ''}
          <div class="tiny muted" style="margin-top:6px">SatNOGS ID ${esc(metadata.satelliteID || '—')} · updated ${esc(Fmt.age(metadata.lastFetched))}</div>`;
      } else {
        body.innerHTML = `<div class="caption muted">${loadingMetadata ? 'Loading SatNOGS data…' : (metadataFailed ? SATNOGS_UNREACHABLE : 'No SatNOGS catalogue entry is available for this object.')}</div>`;
      }
    }
    async function loadMetadata(force = false) {
      if (!force && Store.metadata[record.noradID]) { renderInfo(); return; }
      loadingMetadata = true;
      renderInfo();
      try {
        const metadata = await fetchSatelliteMetadata(record.noradID);
        if (metadata) cacheMetadata(metadata);
        metadataFailed = false;
      } catch {
        metadataFailed = true;
      }
      loadingMetadata = false;
      renderInfo();
    }
    infoCard.querySelector('[data-meta-resync]').addEventListener('click', () => loadMetadata(true));

    function renderTransmitters(list) {
      const body = transmitterCard.querySelector('[data-tx-body]');
      if (!list || list.length === 0) {
        body.innerHTML = `<div class="caption muted">${transmittersFailed ? SATNOGS_UNREACHABLE : 'No active transmitters are listed for this object in the SatNOGS database.'}</div>`;
        return;
      }
      body.innerHTML = '';
      for (const t of list) {
        const frequency = transmitterFrequency(t);
        const row = h(`<div class="row-top" style="gap:10px;padding:6px 0;border-bottom:1px solid var(--stroke)">
          <div class="grow">
            <div class="row" style="gap:6px"><span class="semibold mono">${frequency ? Fmt.megahertz(frequency) : '—'}</span>${t.uplinkLow != null && t.downlinkLow == null ? '<span class="badge">Uplink</span>' : ''}</div>
            <div class="caption muted">${esc([t.mode, t.baud ? `${Math.round(t.baud)} baud` : '', t.type.toLowerCase()].filter(Boolean).join(' · '))}</div>
            ${t.description ? `<div class="tiny muted">${esc(t.description)}</div>` : ''}
            <div class="tiny ${t.unconfirmed ? 'warm' : 'accent'}">${esc(t.status.replace(/^./, (c) => c.toUpperCase()))}${t.unconfirmed ? ' · unconfirmed' : ''}</div>
          </div>
          ${frequency ? `<button class="btn small" data-copy>${Icons.copy}</button>` : ''}
        </div>`);
        const copyButton = row.querySelector('[data-copy]');
        copyButton?.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(Fmt.tuningFrequency(frequency)); } catch { /* clipboard blocked */ }
          toast(`Copied ${Fmt.tuningFrequency(frequency)}`);
        });
        body.appendChild(row);
      }
      const savedAt = Store.transmitters.savedAt;
      body.appendChild(h(`<div class="tiny muted" style="margin-top:8px">From the SatNOGS database · cached ${savedAt ? esc(Fmt.age(savedAt)) : 'on this device'}</div>`));
    }
    async function loadTransmitters(force = false) {
      let list = transmittersFor(record.noradID);
      renderTransmitters(list);
      if (list.length === 0 || force) {
        try {
          list = await refreshTransmittersFor(record.noradID);
          transmittersFailed = false;
          renderTransmitters(list);
        } catch {
          transmittersFailed = true;
          renderTransmitters([]);
        }
      }
    }
    transmitterCard.querySelector('[data-tx-refresh]').addEventListener('click', () => loadTransmitters(true));

    renderObservations([]);
    function renderObservations(list) {
      const body = observationCard.querySelector('[data-obs-body]');
      const button = observationCard.querySelector('[data-obs-all]');
      button.textContent = list.length ? `All ${list.length}` : 'View';
      if (list.length === 0) {
        body.innerHTML = `<div class="caption muted">${loadingObservations ? 'Loading observations…' : (observationsFailed ? SATNOGS_UNREACHABLE : 'No good observations recorded for this object yet.')}</div>`;
        return;
      }
      const first = list[0];
      body.innerHTML = `<button class="list-row" style="padding:0;border:0;width:100%">
        <div style="width:112px;height:70px;border-radius:8px;overflow:hidden;background:var(--raised);flex:none">${first.waterfallURL ? `<img src="${esc(first.waterfallURL)}" style="width:100%;height:100%;object-fit:cover" alt="">` : ''}</div>
        <div class="grow">
          <div class="caption semibold ellipsis">${esc(first.stationName)}</div>
          <div class="tiny muted mono">${esc(Fmt.day(first.start))} · ${Fmt.shortTime(first.start)}</div>
          <div class="tiny muted">${list.length} good observations · latest waterfall shown</div>
        </div>
      </button>`;
      body.querySelector('.list-row').addEventListener('click', () => openObservations(list));
    }
    async function loadObservations() {
      loadingObservations = true;
      try {
        const list = await fetchObservations(record.noradID, 25);
        loadingObservations = false;
        observationsFailed = false;
        renderObservations(list);
        observationCard.querySelector('[data-obs-all]').onclick = () => openObservations(list);
      } catch {
        loadingObservations = false;
        observationsFailed = true;
        renderObservations([]);
        observationCard.querySelector('[data-obs-all]').onclick = () => openObservations([]);
      }
    }
    observationCard.querySelector('[data-obs-all]').onclick = () => openObservations([]);

    function openObservations(list) {
      const body = h('<div></div>');
      if (list.length === 0) body.appendChild(h('<div class="caption muted">No good observations have been recorded for this object yet.</div>'));
      const wrapper = h('<div class="list"></div>');
      for (const observation of list) {
        const row = h(`<button class="list-row">
          <div style="width:96px;height:60px;border-radius:8px;overflow:hidden;background:var(--raised);flex:none">${observation.waterfallURL ? `<img src="${esc(observation.waterfallURL)}" style="width:100%;height:100%;object-fit:cover" alt="">` : ''}</div>
          <div class="grow">
            <div class="semibold ellipsis" style="font-size:14px">${esc(observation.stationName)}</div>
            <div class="tiny muted mono">${esc(Fmt.day(observation.start))} · ${Fmt.shortTime(observation.start)}</div>
            <div class="tiny muted mono">max ${Fmt.degrees(observation.maxElevation)}${observation.decodedCount ? ` · ${observation.decodedCount} files` : ''}</div>
          </div>
          <span class="chev">›</span>
        </button>`);
        row.addEventListener('click', () => openObservationDetail(observation));
        wrapper.appendChild(row);
      }
      body.appendChild(wrapper);
      openSheet({ title: 'Observations', body });
    }

    function openObservationDetail(observation) {
      const body = h(`<div>
        <div class="card">
          <div class="row between"><span class="semibold">Waterfall</span><span class="tiny accent semibold">${esc(observation.status)}</span></div>
          ${observation.waterfallURL ? `<img src="${esc(observation.waterfallURL)}" style="width:100%;border-radius:10px;margin-top:8px" alt="">` : '<div class="caption muted" style="margin-top:8px">This observation has no waterfall file.</div>'}
          <div class="tiny muted" style="margin-top:8px">${esc(record.name)} · received by ${esc(observation.stationName)}</div>
        </div>
        <div class="card">
          ${[
            ['Start', Fmt.dayAndTime(observation.start)],
            ['End', Fmt.dayAndTime(observation.end)],
            ['Duration', Fmt.duration((observation.end - observation.start) / 1000)],
            ['Max elevation', Fmt.degrees(observation.maxElevation)],
            ['Azimuth', `${Fmt.degrees(observation.riseAzimuth)} → ${Fmt.degrees(observation.setAzimuth)}`],
            ['Station', Fmt.coordinates(observation.latitude, observation.longitude)],
            observation.frequency ? ['Frequency', Fmt.megahertz(observation.frequency)] : null,
            observation.transmitter ? ['Transmitter', observation.transmitter] : null
          ].filter(Boolean).map(([title, value]) => `<div class="row between" style="padding:6px 0"><span class="caption muted">${esc(title)}</span><span class="caption semibold mono" style="text-align:right">${esc(value)}</span></div>`).join('')}
        </div>
        <div class="card">
          ${observation.audioURL ? `<a class="caption semibold" href="${esc(observation.audioURL)}" target="_blank" rel="noopener">Play the received audio</a><br>` : ''}
          <a class="caption semibold" href="https://network.satnogs.org/observations/${observation.id}/" target="_blank" rel="noopener">Open on SatNOGS Network ↗</a>
        </div>
      </div>`);
      openSheet({ title: `Observation ${observation.id}`, body });
    }

    // Passes and weather
    const passesKey = `${record.noradID}-${record.updatedAt}-${station?.id || 'none'}`;
    if (station) {
      setTimeout(() => {
        passes = passesAround(snapshot, observer, Date.now());
        renderPasses();
        renderSky();
      }, 0);
    } else {
      renderPasses();
      renderSky();
    }
    loadWeather(false);
    loadMetadata(false);
    loadTransmitters(false);
    loadObservations();
    updateLive();
    intervalId = setInterval(() => {
      updateLive();
      renderSky();
    }, 1000);
    ctx.onCleanup(() => clearInterval(intervalId));
  }
};

// MARK: - Pass detail

function renderPassDetail(content, pass, stationName, station, ctx) {
  const forecast = station ? awaitForecastIfCached(station) : null;
  const summary = h(`<div class="card">
    <div class="row between"><span class="caption muted mono">${esc(Fmt.dayAndTime(pass.aos))}</span><span class="caption muted mono">${esc(Fmt.duration(pass.duration))}</span></div>
    <div class="row" style="align-items:baseline;gap:8px;margin-top:4px">
      <span class="big medium mono">${Fmt.degrees(pass.maxElevation)}</span>
      <span class="caption muted">max elevation</span>
      <span class="grow"></span>
      ${sunlitBadge(pass)}
    </div>
    <div class="caption muted" style="margin-top:6px">${stationName ? `Above ${esc(stationName)}` : 'Over the default station'}</div>
  </div>`);

  const chartCanvas = h('<canvas></canvas>');
  const chartCard = h(`<div class="card"><div class="semibold" style="font-size:15px">Elevation over time</div><div data-chart style="margin-top:8px"></div></div>`);
  chartCard.querySelector('[data-chart]').appendChild(chartCanvas);

  const row = (title, value, detail) => `<div class="row between" style="padding:8px 0;border-bottom:1px solid var(--stroke)">
    <span class="caption muted">${esc(title)}</span>
    <div style="text-align:right"><div class="caption semibold mono">${esc(value)}</div>${detail ? `<div class="tiny muted mono">${esc(detail)}</div>` : ''}</div>
  </div>`;
  const detailCard = h(`<div class="card" style="padding-top:6px;padding-bottom:6px">
    ${row('AOS', Fmt.time(pass.aos), `azimuth ${Fmt.degrees(pass.aosAzimuth)}`)}
    ${row('Culmination', Fmt.time(pass.culmination), `${Fmt.degrees(pass.maxElevation)} at azimuth ${Fmt.degrees(pass.culminationAzimuth)}`)}
    ${row('LOS', Fmt.time(pass.los), `azimuth ${Fmt.degrees(pass.losAzimuth)}`)}
    ${row('Duration', Fmt.duration(pass.duration), null)}
    ${row('Sunlight', pass.isSunlit ? 'In sunlight' : "In Earth's shadow", `sun ${Fmt.degrees(pass.sunElevation)} at culmination`)}
    ${row('Station', stationName || 'Default station', null)}
  </div>`);

  const skyCard = h('<div class="card"><div class="row between"><span class="semibold" style="font-size:15px">Sky at culmination</span><span data-sky-quality></span></div><div data-sky-body style="margin-top:8px"><div class="caption muted">No forecast available for this hour.</div></div></div>');

  async function loadSky() {
    if (!station) return;
    const forecastData = await fetchForecast(Store.observer(station), false);
    if (!forecastData) return;
    const hour = forecastHour(forecastData, pass.culmination);
    const body = skyCard.querySelector('[data-sky-body]');
    const badge = skyCard.querySelector('[data-sky-quality]');
    if (!hour) {
      body.innerHTML = '<div class="caption muted">No forecast available for this hour.</div>';
      return;
    }
    const quality = skyQuality(hour.cloudCover, hour.precipitationProbability);
    badge.innerHTML = qualityBadge(quality);
    body.innerHTML = `<div class="stat-grid">
      <div><div class="stat-label">Cloud cover</div><div class="stat-value">${hour.cloudCover.toFixed(0)}%</div></div>
      <div><div class="stat-label">Precipitation</div><div class="stat-value">${hour.precipitationProbability.toFixed(0)}%</div></div>
      <div><div class="stat-label">Visibility</div><div class="stat-value">${(hour.visibility / 1000).toFixed(1)} km</div></div>
      <div><div class="stat-label">Wind</div><div class="stat-value">${hour.windSpeed.toFixed(0)} km/h</div></div>
    </div>
    <div class="caption muted mono" style="margin-top:8px">Hourly forecast for ${Fmt.shortTime(hour.time)} · Open-Meteo</div>`;
  }

  const shareButton = h('<button class="btn block">Share pass summary</button>');
  const calendarButton = h('<button class="btn block outline">Download .ics for this pass</button>');
  const logButton = h(`<button class="list-row" style="border-radius:var(--radius);border:1px solid var(--stroke);background:var(--surface)">
    <span class="accent">${Icons.edit}</span><span class="grow semibold">Log sighting</span><span class="chev">›</span></button>`);

  content.append(summary, chartCard, detailCard, skyCard, shareButton, calendarButton, logButton);
  drawElevationChart(chartCanvas, pass);
  loadSky();

  const summaryText = () => {
    const lines = [
      `${pass.satelliteName} pass — ${Fmt.dayAndTime(pass.aos)}`,
      `Station: ${stationName || 'Default station'}`,
      `AOS ${Fmt.time(pass.aos)} az ${Fmt.degrees(pass.aosAzimuth)}`,
      `Culmination ${Fmt.time(pass.culmination)} max ${Fmt.degrees(pass.maxElevation)}`,
      `LOS ${Fmt.time(pass.los)} az ${Fmt.degrees(pass.losAzimuth)}`,
      `Duration ${Fmt.duration(pass.duration)}`
    ];
    return lines.join('\n');
  };
  shareButton.addEventListener('click', async () => {
    const text = summaryText();
    if (navigator.share) {
      try { await navigator.share({ title: `${pass.satelliteName} pass`, text }); return; } catch { /* cancelled */ }
    }
    try { await navigator.clipboard.writeText(text); toast('Pass summary copied'); } catch { toast(text); }
  });
  calendarButton.addEventListener('click', () => {
    const prefs = Store.calendarPrefs;
    const ics = passesToICS([pass], stationName, prefs.alarmEnabled ? prefs.alarmLeadMinutes : null);
    downloadTextFile(`OrbitTracker-${pass.satelliteName.replace(/[^a-z0-9]+/gi, '-')}.ics`, ics, 'text/calendar');
    toast('Calendar file downloaded');
  });
  logButton.addEventListener('click', () => ctx.push('logEditor', { prefill: { noradID: pass.noradID, name: pass.satelliteName, date: pass.aos } }));
}

function awaitForecastIfCached(station) {
  return fetchCacheOnly(station);
}

function fetchCacheOnly(station) {
  try {
    const key = `${station.latitude.toFixed(3)},${station.longitude.toFixed(3)}`;
    return Store.forecasts[key] || null;
  } catch {
    return null;
  }
}

function resolvePassFor(params) {
  const record = Store.satellite(params.noradID);
  const station = (params.stationId && Store.stations.find((s) => s.id === params.stationId)) || stationOrNull();
  if (!record || !station) return { record, station, pass: null };
  const passes = passesAround(Store.snapshotOf(record), Store.observer(station), Date.now());
  const targetAos = params.aos;
  const pass = (targetAos != null ? passes.find((p) => Math.abs(p.aos - targetAos) < 120000) : null)
    || passes.find((p) => p.contains(Date.now()))
    || passes.find((p) => p.aos > Date.now())
    || null;
  return { record, station, pass };
}

Screens.passDetail = {
  title: (params) => Store.satellite(params.noradID)?.name || 'Pass',
  build(content, params, ctx) {
    const { record, station, pass } = resolvePassFor(params);
    if (!record) {
      content.appendChild(h('<div class="empty"><div class="title">Satellite not in the catalog</div></div>'));
      return;
    }
    if (!pass) {
      content.appendChild(h(`<div class="card"><div class="caption muted">Pass predictions need a default ground station and element sets.</div></div>`));
      const button = h(`<button class="btn block">Open ${esc(record.name)}</button>`);
      button.addEventListener('click', () => ctx.push('satelliteDetail', { noradID: record.noradID }));
      content.appendChild(button);
      return;
    }
    renderPassDetail(content, pass, station?.name || '', station, ctx);
  }
};

Screens.passAlert = {
  title: (params) => Store.satellite(params.noradID)?.name || 'Pass',
  build(content, params, ctx) {
    const { record, station, pass } = resolvePassFor(params);
    if (!record) {
      content.appendChild(h('<div class="empty"><div class="title">Satellite not in the catalog</div></div>'));
      return;
    }
    if (!pass) {
      const button = h(`<button class="btn block">Open ${esc(record.name)}</button>`);
      button.addEventListener('click', () => ctx.push('satelliteDetail', { noradID: record.noradID }));
      content.append(h('<div class="card"><div class="caption muted">The pass could not be matched. Opening the satellite instead.</div></div>'), button);
      return;
    }
    renderPassDetail(content, pass, station?.name || '', station, ctx);
  }
};

// MARK: - Doppler

Screens.doppler = {
  title: (params) => Store.satellite(params.noradID)?.name || 'Doppler',
  build(content, params, ctx) {
    const record = Store.satellite(params.noradID);
    const station = stationOrNull();
    if (!record || !station) {
      content.appendChild(h('<div class="empty"><div class="title">Set a default station to use the Doppler guide</div></div>'));
      return;
    }
    const snapshot = Store.snapshotOf(record);
    const observer = Store.observer(station);
    const prefs = Store.doppler;

    const freqLabel = h('<span class="semibold ellipsis mono" data-freq-label>Choose or type a frequency</span>');
    const freqButton = h(`<button class="list-row" style="border-radius:12px;background:var(--raised);border:1px solid var(--stroke);width:100%">${Icons.wave}<span class="grow ellipsis" data-freq-wrap></span><span class="chev">⇅</span></button>`);
    freqButton.querySelector('[data-freq-wrap]').appendChild(freqLabel);
    const customInput = h('<input data-custom placeholder="Frequency in MHz, e.g. 145.825" inputmode="decimal" autocomplete="off">');
    const customHint = h('<div class="tiny danger none">Enter a frequency in megahertz, like 145.825.</div>');
    const txDescription = h('<div class="tiny muted"></div>');
    const freqCard = h('<div class="card"><div class="semibold" style="font-size:15px">Frequency</div></div>');
    freqCard.append(freqButton, customInput, customHint, txDescription);

    const readoutLabel = h('<span class="tiny muted semibold" style="letter-spacing:.06em">RECEIVE</span>');
    const readoutPass = h('<span class="tiny muted mono"></span>');
    const readoutBody = h('<div style="margin-top:8px"></div>');
    const readoutCard = h('<div class="card"></div>');
    readoutCard.append(h('<div class="row between"></div>'));
    readoutCard.firstChild.append(readoutLabel, readoutPass);
    readoutCard.append(readoutBody);

    const chartCanvas = h('<canvas></canvas>');
    const chartEmpty = h('<div class="caption muted">No pass to chart.</div>');
    const chartCard = h('<div class="card"><div class="semibold" style="font-size:15px">Shift across the pass</div></div>');
    const chartWrap = h('<div style="margin-top:8px"></div>');
    chartWrap.appendChild(chartCanvas);
    chartCard.append(chartWrap, chartEmpty, h('<div class="caption muted" style="margin-top:6px">Receiver shift in kHz · positive means tuning above the nominal frequency</div>'));

    const keyCard = h('<div class="card" style="padding-top:6px;padding-bottom:6px"></div>');

    content.append(freqCard, readoutCard, chartCard, keyCard);

    let transmitterID = prefs.transmitterID;
    let customText = prefs.customText || '';
    let available = transmittersFor(record.noradID).filter((t) => transmitterFrequency(t) != null);
    let pass = null;
    let profile = [];
    let keyRates = [];
    let liveRate = null;

    customInput.value = customText;
    customInput.style.display = transmitterID ? 'none' : '';

    const selectedTransmitter = () => available.find((t) => t.uuid === transmitterID) || null;
    const customMHz = () => {
      const value = parseFloat(customText.replace(',', '.'));
      if (!Number.isFinite(value) || value <= 0 || value >= 100000) return null;
      return value;
    };
    const baseDownlink = () => {
      const t = selectedTransmitter();
      if (t) return t.downlinkLow ?? t.uplinkLow ?? null;
      const mhz = customMHz();
      return mhz ? mhz * 1000000 : null;
    };
    const baseUplink = () => selectedTransmitter()?.uplinkLow ?? null;

    function updateFrequencyUI() {
      const t = selectedTransmitter();
      if (t) {
        const mode = t.mode || t.type.toLowerCase();
        freqLabel.textContent = `${Fmt.megahertz(transmitterFrequency(t))} · ${mode}`;
        txDescription.textContent = t.description || '';
      } else if (customMHz()) {
        freqLabel.textContent = `${customText} MHz · custom`;
        txDescription.textContent = '';
      } else {
        freqLabel.textContent = 'Choose or type a frequency';
        txDescription.textContent = '';
      }
      customHint.classList.toggle('none', transmitterID != null || !customText || customMHz() != null);
      customInput.style.display = transmitterID ? 'none' : '';
      prefs.transmitterID = transmitterID;
      prefs.customText = customText;
      Store.doppler = prefs;
      renderReadout();
      drawChart();
    }

    function openPicker() {
      menuSheet('Frequency', [
        ...available.map((t) => ({
          title: `${Fmt.megahertz(transmitterFrequency(t))} · ${t.mode || t.type || 'transmitter'}`,
          detail: t.description || '',
          checked: transmitterID === t.uuid,
          handler: () => { transmitterID = t.uuid; customText = ''; customInput.value = ''; updateFrequencyUI(); }
        })),
        { title: 'Custom frequency', checked: transmitterID == null, handler: () => { transmitterID = null; updateFrequencyUI(); } }
      ]);
    }
    freqButton.addEventListener('click', openPicker);
    customInput.addEventListener('input', () => {
      customText = customInput.value.trim();
      if (transmitterID == null) updateFrequencyUI();
    });

    function renderReadout() {
      const base = baseDownlink();
      const t = selectedTransmitter();
      const live = Date.now();
      const inPass = pass && pass.contains(live);
      const rate = inPass ? liveRate : keyRates[0]?.rangeRate ?? null;
      const downlink = base && rate != null ? base + downlinkShift(base, rate) : null;
      readoutLabel.textContent = inPass ? 'RECEIVE · NOW' : (pass ? 'RECEIVE · AT AOS' : 'RECEIVE');
      readoutPass.textContent = inPass && pass
        ? `in pass · LOS ${Fmt.shortTime(pass.los)}`
        : (pass ? `next pass ${Fmt.day(pass.aos)} ${Fmt.shortTime(pass.aos)}` : '');
      readoutPass.className = inPass ? 'tiny accent mono' : 'tiny muted mono';

      const parts = [];
      if (base && downlink != null) {
        const shift = downlinkShift(base, rate);
        parts.push(`<div class="row" style="align-items:baseline;gap:8px">
          <span class="big mono" style="font-size:36px">${(downlink / 1000000).toFixed(4)}</span>
          <span class="caption muted semibold">MHz</span>
        </div>
        <div class="accent semibold mono" style="margin-top:4px">${shift >= 0 ? '+' : ''}${(shift / 1000).toFixed(2)} kHz · ${rate >= 0 ? 'receding' : 'approaching'}</div>`);
        const uplink = baseUplink();
        if (uplink) {
          const uplinkFrequency = uplink + uplinkShift(uplink, rate);
          parts.push(`<div class="hr" style="margin:10px 0"></div>
            <div class="row between">
              <div><div class="tiny muted semibold" style="letter-spacing:.06em">TRANSMIT · UPLINK</div>
              <div class="semibold mono" style="font-size:20px">${(uplinkFrequency / 1000000).toFixed(4)} MHz</div></div>
              <div class="caption muted mono">${uplinkShift(uplink, rate) >= 0 ? '+' : ''}${(uplinkShift(uplink, rate) / 1000).toFixed(2)} kHz</div>
            </div>`);
        }
      } else if (base) {
        parts.push(`<div class="row" style="align-items:baseline;gap:8px">
          <span class="big mono" style="font-size:36px">${(base / 1000000).toFixed(4)}</span>
          <span class="caption muted semibold">MHz</span>
        </div>
        <div class="caption muted" style="margin-top:4px">${pass ? 'The pass has ended.' : `No pass of this satellite over ${esc(station.name)} is forecast in the coming days.`}</div>`);
      } else {
        parts.push('<div class="caption muted">Choose a transmitter or type a frequency to see the Doppler shift.</div>');
      }
      readoutBody.innerHTML = parts.join('');
    }

    function drawChart() {
      const base = baseDownlink();
      if (base && profile.length > 1 && pass) {
        chartCanvas.style.display = '';
        chartEmpty.style.display = 'none';
        drawDopplerChart(chartCanvas, profile, pass, Date.now(), liveRate, base, downlinkShift);
      } else {
        chartCanvas.style.display = 'none';
        chartEmpty.style.display = '';
        chartEmpty.textContent = pass ? 'Choose a frequency to chart the shift.' : 'No pass to chart.';
      }
    }

    function renderKeyValues() {
      const base = baseDownlink();
      if (keyRates.length === 0) {
        keyCard.innerHTML = '<div class="caption muted">No pass values yet.</div>';
        return;
      }
      keyCard.innerHTML = keyRates.map((key, index) => {
        const frequency = base ? base + downlinkShift(base, key.rangeRate) : null;
        const shift = base ? downlinkShift(base, key.rangeRate) : null;
        return `${index > 0 ? '<div class="hr"></div>' : ''}
        <div class="row between" style="padding:8px 0">
          <div><div class="semibold" style="font-size:14px">${esc(key.title)}</div><div class="tiny muted mono">${esc(Fmt.dayAndTime(key.time))}</div></div>
          <div style="text-align:right"><div class="semibold mono">${frequency ? `${(frequency / 1000000).toFixed(4)} MHz` : '—'}</div>
          <div class="tiny muted mono">${shift != null ? `${shift >= 0 ? '+' : ''}${(shift / 1000).toFixed(2)} kHz` : ' '}</div></div>
        </div>`;
      }).join('');
    }

    async function loadPass() {
      const passes = passesAround(snapshot, observer, Date.now());
      const now = Date.now();
      pass = passes.find((p) => p.contains(now)) || passes.find((p) => p.aos > now) || null;
      if (!pass) {
        profile = [];
        keyRates = [];
        liveRate = null;
        renderReadout();
        drawChart();
        renderKeyValues();
        return;
      }
      profile = dopplerProfile(snapshot, observer, pass.aos, pass.los, 2);
      keyRates = ['AOS', 'Culmination', 'LOS'].map((title, index) => {
        const time = [pass.aos, pass.culmination, pass.los][index];
        const rate = rangeRate(snapshot, observer, time);
        return rate == null ? null : { title, time, rangeRate: rate };
      }).filter(Boolean);
      const live = Date.now();
      liveRate = pass.contains(live) ? rangeRate(snapshot, observer, live) : null;
      renderReadout();
      drawChart();
      renderKeyValues();
    }

    updateFrequencyUI();
    loadPass();
    setTimeout(async () => {
      if (available.length === 0) {
        try {
          await refreshTransmittersFor(record.noradID);
          available = transmittersFor(record.noradID).filter((t) => transmitterFrequency(t) != null);
          if (transmitterID == null && customText === '' && available.length > 0) {
            transmitterID = (available.find((t) => t.downlinkLow != null) || available[0]).uuid;
          }
          updateFrequencyUI();
        } catch {
          // Doppler still works with a custom frequency.
        }
      } else if (transmitterID == null && customText === '') {
        transmitterID = (available.find((t) => t.downlinkLow != null) || available[0]).uuid;
        updateFrequencyUI();
      }
    }, 0);

    const timer = setInterval(async () => {
      const now = Date.now();
      if (pass) {
        if (now > pass.los + 2000) {
          loadPass();
        } else if (pass.contains(now)) {
          liveRate = rangeRate(snapshot, observer, now);
        } else {
          liveRate = null;
        }
      }
      renderReadout();
      drawChart();
    }, 1000);
    ctx.onCleanup(() => clearInterval(timer));
  }
};

// MARK: - Add satellite

Screens.addSatellite = {
  title: 'Add satellite',
  build(content, params, ctx) {
    let mode = 'elements';
    const segmented = h(`<div class="segmented">
      <button class="on" data-mode="elements">Element set</button>
      <button data-mode="identifier">NORAD ID</button>
    </div>`);
    const elementsPanel = h(`<div>
      <div class="caption muted" style="margin-bottom:8px">Paste an element set: the object name on its own line, then the two lines starting with “1 ” and “2 ”.</div>
      <textarea data-text rows="8" style="font-family:ui-monospace,Menlo,monospace;font-size:12px" autocapitalize="characters" spellcheck="false"></textarea>
    </div>`);
    const identifierPanel = h(`<div class="none">
      <div class="caption muted" style="margin-bottom:8px">Load any object by its NORAD catalogue number. Its current element set and catalogue record are fetched from SatNOGS, with CelesTrak as the fallback.</div>
      <input data-norad placeholder="25544" inputmode="numeric" autocomplete="off">
    </div>`);
    const errorEl = h('<div class="caption danger none"></div>');
    const workingEl = h('<div class="caption muted none">Looking up the object…</div>');
    const submit = h('<button class="btn primary block" data-submit>Add</button>');

    content.append(segmented, elementsPanel, identifierPanel, workingEl, errorEl, submit);

    segmented.querySelectorAll('[data-mode]').forEach((button) => {
      button.addEventListener('click', () => {
        mode = button.dataset.mode;
        segmented.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b === button));
        elementsPanel.classList.toggle('none', mode !== 'elements');
        identifierPanel.classList.toggle('none', mode !== 'identifier');
        submit.textContent = mode === 'elements' ? 'Add' : 'Import';
        errorEl.classList.add('none');
      });
    });

    async function addElements() {
      const text = elementsPanel.querySelector('[data-text]').value;
      const entries = parseTLE(text);
      if (entries.length === 0) {
        errorEl.textContent = "That doesn't look like element data. Paste the object name (optional) and the two lines starting with “1 ” and “2 ”.";
        errorEl.classList.remove('none');
        return;
      }
      for (const entry of entries) {
        if (!entry.noradID) {
          errorEl.textContent = 'The element lines could not be read. Check that both lines are complete and unmodified.';
          errorEl.classList.remove('none');
          return;
        }
        entry.epoch = epochFromLine1(entry.line1);
      }
      const summary = Store.upsertEntries(entries, 'Manual');
      toast(summary.added + summary.updated > 0 ? `Added ${summary.added + summary.updated} object${summary.added + summary.updated === 1 ? '' : 's'}` : 'Element sets updated');
      ctx.back();
    }

    async function importByNorad() {
      const norad = identifierPanel.querySelector('[data-norad]').value.trim();
      if (!/^\d+$/.test(norad)) {
        errorEl.textContent = 'Enter a numeric NORAD catalogue ID, for example 25544.';
        errorEl.classList.remove('none');
        return;
      }
      workingEl.classList.remove('none');
      submit.disabled = true;
      try {
        const entry = await fetchOrbitalByNorad(norad);
        entry.epoch = epochFromLine1(entry.line1);
        if (!entry.noradID) entry.noradID = norad;
        Store.upsertEntries([entry], 'Imported');
        try {
          const metadata = await fetchSatelliteMetadata(entry.noradID);
          if (metadata) cacheMetadata(metadata);
        } catch { /* metadata is optional */ }
        toast(`Imported ${entry.name}`);
        ctx.back();
      } catch (error) {
        errorEl.textContent = error.message || 'The object could not be imported.';
        errorEl.classList.remove('none');
      } finally {
        workingEl.classList.add('none');
        submit.disabled = false;
      }
    }

    submit.addEventListener('click', () => { if (mode === 'elements') addElements(); else importByNorad(); });
  }
};

// MARK: - Calendar export

Screens.calendarExport = {
  title: 'Add to calendar',
  build(content, params, ctx) {
    const record = Store.satellite(params.noradID);
    const station = stationOrNull();
    if (!record || !station) {
      content.appendChild(h('<div class="empty"><div class="title">Set a default station to export passes</div></div>'));
      return;
    }
    const prefs = Store.calendarPrefs;
    let includeTracked = false;
    let passes = [];
    let selection = new Set();

    const settingsCard = h(`<div class="card">
      <div class="field-row"><label>Alarm before AOS</label><input type="checkbox" data-alarm ${prefs.alarmEnabled ? 'checked' : ''}></div>
      <div class="field-row" data-lead-row><label>Alarm lead</label>
        <select data-lead>${[5, 10, 15, 30, 45, 60].map((m) => `<option value="${m}" ${prefs.alarmLeadMinutes === m ? 'selected' : ''}>${m} min before</option>`).join('')}</select>
      </div>
      <div class="field-row"><label>Include tracked satellites</label><input type="checkbox" data-include></div>
      <div data-preview style="margin-top:10px"></div>
    </div>`);
    const passesCard = h('<div class="card"><div class="semibold" style="font-size:15px">Upcoming passes · next 7 days</div><div data-list style="margin-top:8px"></div></div>');
    const footer = h(`<div class="row between" style="gap:12px">
      <div><div class="caption muted mono" data-count>0 passes selected</div><div class="tiny accent mono" data-added></div></div>
      <button class="btn primary" data-add disabled>Download .ics</button>
    </div>`);
    content.append(settingsCard, passesCard, footer);

    const alarmInput = settingsCard.querySelector('[data-alarm]');
    const leadRow = settingsCard.querySelector('[data-lead-row]');
    const leadSelect = settingsCard.querySelector('[data-lead]');
    const includeInput = settingsCard.querySelector('[data-include]');
    const previewEl = settingsCard.querySelector('[data-preview]');
    const listEl = passesCard.querySelector('[data-list]');
    const countEl = footer.querySelector('[data-count]');
    const addedEl = footer.querySelector('[data-added]');
    const addButton = footer.querySelector('[data-add]');

    leadRow.style.display = prefs.alarmEnabled ? '' : 'none';

    function selectedPasses() {
      return passes.filter((pass) => selection.has(pass.id) || prefs.exportedIDs.includes(pass.id));
    }
    function newSelected() {
      return passes.filter((pass) => selection.has(pass.id) && !prefs.exportedIDs.includes(pass.id));
    }

    function renderPreview() {
      const preview = newSelected()[0] || selectedPasses()[0] || passes[0];
      previewEl.innerHTML = preview
        ? `<div class="tiny muted semibold" style="letter-spacing:.05em">PREVIEW</div>
           <div class="semibold" style="margin-top:2px">${esc(preview.satelliteName)} pass</div>
           <pre class="notes mono">${esc(calendarNotes(preview, station.name))}</pre>`
        : '';
    }

    function renderList() {
      listEl.innerHTML = '';
      if (passes.length === 0) {
        listEl.appendChild(h(`<div class="caption muted">Nothing rises above ${esc(station.name)} in the next 7 days.</div>`));
        return;
      }
      for (const pass of passes) {
        const exported = prefs.exportedIDs.includes(pass.id);
        const checked = exported || selection.has(pass.id);
        const row = h(`<button class="list-row" style="padding:9px 0;border-bottom:1px solid var(--stroke);width:100%">
          <span style="color:${checked ? 'var(--accent)' : 'var(--muted)'};font-size:18px">${checked ? '✓' : '○'}</span>
          <div class="grow">
            ${includeTracked ? `<div class="caption semibold ellipsis">${esc(pass.satelliteName)}</div>` : ''}
            <div class="mono semibold" style="font-size:14px">${esc(Fmt.day(pass.aos))} · ${Fmt.shortTime(pass.aos)}–${Fmt.shortTime(pass.los)}</div>
          </div>
          <div style="text-align:right"><div class="semibold mono">${Fmt.degrees(pass.maxElevation)}</div>${exported ? '<div class="tiny accent">added</div>' : ''}</div>
        </button>`);
        row.addEventListener('click', () => {
          if (exported) return;
          if (selection.has(pass.id)) selection.delete(pass.id);
          else selection.add(pass.id);
          renderList();
        });
        listEl.appendChild(row);
      }
    }

    function renderFooter() {
      const count = selectedPasses().length;
      countEl.textContent = `${count} ${count === 1 ? 'pass' : 'passes'} selected`;
      addButton.disabled = newSelected().length === 0;
      addedEl.textContent = '';
      addButton.textContent = 'Download .ics';
    }

    async function loadPasses() {
      const now = Date.now();
      const end = now + 7 * 86400000;
      const sources = [record];
      if (includeTracked) {
        for (const satellite of Store.satelliteList()) {
          if (satellite.isTracked && satellite.noradID !== record.noradID) sources.push(satellite);
        }
      }
      let collected = [];
      for (const source of sources) {
        const found = passesAround(Store.snapshotOf(source), Store.observer(station), now);
        collected = collected.concat(found.filter((pass) => pass.aos > now && pass.aos < end));
      }
      collected.sort((a, b) => a.aos - b.aos);
      passes = collected;
      renderList();
      renderPreview();
      renderFooter();
    }

    alarmInput.addEventListener('change', () => {
      prefs.alarmEnabled = alarmInput.checked;
      Store.calendarPrefs = prefs;
      leadRow.style.display = prefs.alarmEnabled ? '' : 'none';
    });
    leadSelect.addEventListener('change', () => {
      prefs.alarmLeadMinutes = Number(leadSelect.value);
      Store.calendarPrefs = prefs;
    });
    includeInput.addEventListener('change', () => {
      includeTracked = includeInput.checked;
      selection = new Set();
      loadPasses();
    });
    addButton.addEventListener('click', () => {
      const chosen = newSelected();
      if (chosen.length === 0) return;
      const ics = passesToICS(chosen, station.name, prefs.alarmEnabled ? prefs.alarmLeadMinutes : null);
      downloadTextFile(`OrbitTracker-${record.name.replace(/[^a-z0-9]+/gi, '-')}.ics`, ics, 'text/calendar');
      for (const pass of chosen) {
        if (!prefs.exportedIDs.includes(pass.id)) prefs.exportedIDs.push(pass.id);
      }
      Store.calendarPrefs = prefs;
      selection = new Set();
      addedEl.textContent = `Added ${chosen.length} to your calendar file`;
      renderList();
      renderPreview();
      renderFooter();
      addedEl.textContent = `Added ${chosen.length} to your calendar file`;
    });

    loadPasses();
  }
};

// MARK: - Pass alerts

Screens.alerts = {
  title: 'Pass alerts',
  build(content, params, ctx) {
    const settings = Store.alerts;
    const permission = notificationPermission();

    let statusHtml;
    let enableButton = null;
    if (permission === 'granted') {
      statusHtml = '<div class="accent semibold">✓ Notifications are on</div><div class="caption muted" style="margin-top:4px">Alerts are scheduled for the next 24 hours of passes of the satellites you chose over the default station.</div>';
    } else if (permission === 'denied') {
      statusHtml = `<div class="row between"><span class="muted semibold">🔕 Notifications are off</span></div><div class="caption muted" style="margin-top:4px">Allow notifications for OrbitTracker in your browser settings, then return here.</div>`;
    } else if (permission === 'unsupported') {
      statusHtml = '<div class="muted semibold">Notifications are not supported in this browser</div>';
    } else {
      statusHtml = '<div class="semibold">🔔 Notifications are not enabled</div><div class="caption muted" style="margin-top:4px">Allow notifications to receive pass alerts for the satellites you chose.</div>';
      enableButton = h('<button class="btn primary small" style="margin-top:8px">Enable</button>');
    }
    const statusCard = h(`<div class="card">${statusHtml}</div>`);
    if (enableButton) {
      statusCard.appendChild(enableButton);
      enableButton.addEventListener('click', async () => {
        await requestNotificationPermission();
        rescheduleAlerts();
        ctx.refresh();
      });
    }

    const sourceRow = h(`<div class="field-row"><label>Alert for</label><select data-source>
      <option value="" ${!settings.alertGroupID ? 'selected' : ''}>Tracked satellites</option>
      <option value="__mine__" ${settings.alertGroupID === '__mine__' ? 'selected' : ''}>★ My list</option>
      ${Store.groups.map((group) => `<option value="${esc(group.id)}" ${settings.alertGroupID === group.id ? 'selected' : ''}>${esc(group.name)}</option>`).join('')}
    </select></div>`);
    const sourceCard = h('<div class="card"></div>');
    sourceCard.append(h('<div class="tiny muted semibold">ALERTS COVER</div>'), sourceRow, h('<div class="caption muted" style="margin-top:6px">Pass alerts are scheduled for the tracked satellites, your My list, or every satellite in a chosen group.</div>'));

    const timingCard = h(`<div class="card">
      <div class="tiny muted semibold" style="margin-bottom:4px">ALERT TIMING</div>
      <div class="field-row"><label>Minutes before AOS</label><select data-lead>${[1, 2, 5, 10, 15, 20, 30, 45, 60].map((m) => `<option value="${m}" ${settings.leadMinutes === m ? 'selected' : ''}>${m} min</option>`).join('')}</select></div>
      <div class="field-row"><label>Minimum elevation</label><select data-elev>${[0, 5, 10, 15, 20, 30, 45, 60].map((e) => `<option value="${e}" ${settings.minimumElevation === e ? 'selected' : ''}>${Math.round(e)}°</option>`).join('')}</select></div>
    </div>`);

    const quietCard = h(`<div class="card">
      <div class="field-row"><label>Quiet hours</label><input type="checkbox" data-quiet ${settings.quietHoursEnabled ? 'checked' : ''}></div>
      <div data-quiet-rows>
        <div class="field-row"><label>From</label><input type="time" data-start value="${Fmt.pad(Math.floor(settings.quietStartMinutes / 60))}:${Fmt.pad(settings.quietStartMinutes % 60)}"></div>
        <div class="field-row"><label>To</label><input type="time" data-end value="${Fmt.pad(Math.floor(settings.quietEndMinutes / 60))}:${Fmt.pad(settings.quietEndMinutes % 60)}"></div>
      </div>
      <div class="caption muted" style="margin-top:6px">Passes whose alert would fire between these times are not announced.</div>
    </div>`);

    content.append(statusCard, sourceCard, timingCard, quietCard);

    const save = () => { Store.alerts = settings; rescheduleAlerts(); };
    const quietRows = quietCard.querySelector('[data-quiet-rows]');
    quietRows.style.display = settings.quietHoursEnabled ? '' : 'none';

    sourceRow.querySelector('[data-source]').addEventListener('change', (event) => {
      settings.alertGroupID = event.target.value || null;
      save();
    });
    timingCard.querySelector('[data-lead]').addEventListener('change', (event) => {
      settings.leadMinutes = Number(event.target.value);
      save();
    });
    timingCard.querySelector('[data-elev]').addEventListener('change', (event) => {
      settings.minimumElevation = Number(event.target.value);
      save();
    });
    quietCard.querySelector('[data-quiet]').addEventListener('change', (event) => {
      settings.quietHoursEnabled = event.target.checked;
      quietRows.style.display = settings.quietHoursEnabled ? '' : 'none';
      save();
    });
    const timeToMinutes = (value) => {
      const [hValue, mValue] = value.split(':').map(Number);
      return (hValue || 0) * 60 + (mValue || 0);
    };
    quietCard.querySelector('[data-start]').addEventListener('change', (event) => {
      settings.quietStartMinutes = timeToMinutes(event.target.value);
      save();
    });
    quietCard.querySelector('[data-end]').addEventListener('change', (event) => {
      settings.quietEndMinutes = timeToMinutes(event.target.value);
      save();
    });
  }
};

// MARK: - Groups

const GROUP_COLORS = [
  ['teal', '#6bdec9', 'Teal'],
  ['blue', '#6badea', 'Blue'],
  ['purple', '#ad8cfa', 'Purple'],
  ['amber', '#fabf6b', 'Amber'],
  ['pink', '#fa85b8', 'Pink'],
  ['green', '#8ce085', 'Green']
];

Screens.groups = {
  title: 'Groups',
  actions: (params, ctx) => [{ icon: Icons.plus, label: 'New group', handler: () => ctx.push('groupEditor', {}) }],
  build(content, params, ctx) {
    const groups = [...Store.groups].sort((a, b) => a.name.localeCompare(b.name));
    if (groups.length === 0) {
      content.appendChild(h(`<div class="empty"><div class="title">No groups yet</div><div>Group the objects you follow — a constellation, a launch, your favourites — to filter the catalog and plan their passes.</div><button class="btn primary" style="margin-top:14px" data-new>New group</button></div>`));
      content.querySelector('[data-new]').addEventListener('click', () => ctx.push('groupEditor', {}));
      return;
    }
    const list = h('<div class="list"></div>');
    for (const group of groups) {
      const count = group.memberIDs.length;
      const row = h(`<button class="list-row">
        <span style="width:10px;height:10px;border-radius:50%;background:${groupColor(group)}"></span>
        <div class="grow"><div class="semibold" style="font-size:14px">${esc(group.name)}</div><div class="tiny muted mono">${count} ${count === 1 ? 'satellite' : 'satellites'}</div></div>
        <span class="chev">›</span>
      </button>`);
      row.addEventListener('click', () => ctx.push('groupEditor', { groupId: group.id }));
      list.appendChild(row);
    }
    content.append(list, h('<div class="caption muted">Groups can be picked as a chip on Satellites, as the source of the week planner and for pass alerts.</div>'));
  }
};

Screens.groupEditor = {
  title: (params) => (params.groupId ? 'Edit group' : 'New group'),
  build(content, params, ctx) {
    const existing = params.groupId ? Store.groups.find((g) => g.id === params.groupId) : null;
    let colorName = existing?.colorName || 'teal';
    const memberIDs = new Set(existing?.memberIDs || []);

    const nameInput = h(`<input placeholder="Group name" value="${esc(existing?.name || '')}" autocomplete="off">`);
    const swatches = h(`<div class="row" style="gap:12px;margin-top:10px"></div>`);
    const nameCard = h('<div class="card"><div class="tiny muted semibold">GROUP</div></div>');
    nameCard.append(nameInput, swatches);

    const memberCard = h('<div class="card"><div class="tiny muted semibold" data-member-title></div><div data-members style="margin-top:8px"></div></div>');
    const searchInput = h('<input placeholder="Search name or NORAD ID" autocomplete="off" autocapitalize="none">');
    const resultsEl = h('<div style="margin-top:8px"></div>');
    const addCard = h('<div class="card"><div class="tiny muted semibold">ADD SATELLITES</div></div>');
    addCard.append(searchInput, resultsEl);

    const saveButton = h('<button class="btn primary block">Save</button>');
    const deleteButton = existing ? h('<button class="btn danger block">Delete group</button>') : null;
    content.append(nameCard, memberCard, addCard, saveButton);
    if (deleteButton) content.appendChild(deleteButton);

    function renderSwatches() {
      swatches.innerHTML = '';
      for (const [id, color, title] of GROUP_COLORS) {
        const button = h(`<button style="width:26px;height:26px;border-radius:50%;background:${color};display:flex;align-items:center;justify-content:center;color:#06231f;font-weight:700;${colorName === id ? 'box-shadow:0 0 0 2px rgba(255,255,255,.85)' : ''}" aria-label="${title}">${colorName === id ? '✓' : ''}</button>`);
        button.addEventListener('click', () => { colorName = id; renderSwatches(); renderMembers(); renderResults(); });
        swatches.appendChild(button);
      }
    }

    function renderMembers() {
      const body = memberCard.querySelector('[data-members]');
      memberCard.querySelector('[data-member-title]').textContent = `MEMBERS (${memberIDs.size})`;
      body.innerHTML = '';
      if (memberIDs.size === 0) {
        body.appendChild(h('<div class="caption muted">No satellites yet. Search the catalog below to add some.</div>'));
        return;
      }
      const known = new Set(Store.satelliteList().map((s) => s.noradID));
      const ids = [...memberIDs].sort();
      for (const id of ids) {
        const record = Store.satellites[id];
        const row = h(`<div class="row between" style="padding:6px 0;border-bottom:1px solid var(--stroke)">
          <div class="grow"><div class="semibold ellipsis" style="font-size:14px">${esc(record ? record.name : id)}</div><div class="tiny muted mono">${esc(known.has(id) ? id : 'Not in the catalog')}</div></div>
          <button class="btn small danger" data-remove>Remove</button>
        </div>`);
        row.querySelector('[data-remove]').addEventListener('click', () => {
          memberIDs.delete(id);
          renderMembers();
          renderResults();
        });
        body.appendChild(row);
      }
    }

    function renderResults() {
      const needle = searchInput.value.trim().toLowerCase();
      resultsEl.innerHTML = '';
      if (!needle) {
        resultsEl.appendChild(h('<div class="caption muted">Type a name or NORAD ID to find objects to add.</div>'));
        return;
      }
      const matches = Store.satelliteList().filter((s) => s.name.toLowerCase().includes(needle) || s.noradID.toLowerCase().includes(needle)).slice(0, 80);
      if (matches.length === 0) {
        resultsEl.appendChild(h(`<div class="caption muted">No objects match “${esc(searchInput.value)}”.</div>`));
        return;
      }
      for (const record of matches) {
        const isMember = memberIDs.has(record.noradID);
        const row = h(`<button class="list-row" style="padding:8px 0;border-bottom:1px solid var(--stroke);width:100%">
          <div class="grow"><div class="ellipsis" style="font-size:14px">${esc(record.name)}</div><div class="tiny muted ellipsis">${esc(record.noradID)} · ${esc(record.source)}</div></div>
          <span style="color:${isMember ? groupColor({ colorName }) : 'var(--muted)'};font-size:18px">${isMember ? '●' : '○'}</span>
        </button>`);
        row.addEventListener('click', () => {
          if (memberIDs.has(record.noradID)) memberIDs.delete(record.noradID);
          else memberIDs.add(record.noradID);
          renderMembers();
          renderResults();
        });
        resultsEl.appendChild(row);
      }
    }

    searchInput.addEventListener('input', renderResults);
    renderSwatches();
    renderMembers();
    renderResults();

    saveButton.addEventListener('click', () => {
      const name = nameInput.value.trim();
      if (!name) return;
      const groups = [...Store.groups];
      if (existing) {
        const target = groups.find((g) => g.id === existing.id);
        target.name = name;
        target.colorName = colorName;
        target.memberIDs = [...memberIDs];
      } else {
        groups.push({ id: uuid(), name, colorName, memberIDs: [...memberIDs], createdAt: Date.now() });
      }
      Store.groups = groups;
      rescheduleAlerts();
      ctx.back();
    });

    deleteButton?.addEventListener('click', () => {
      Store.groups = Store.groups.filter((g) => g.id !== existing.id);
      rescheduleAlerts();
      ctx.back();
    });
  }
};

// MARK: - Week plan

function passBarColor(quality) {
  switch (quality) {
    case 'clear': return '#6bdec9';
    case 'partlyCloudy': return '#8cbfF2';
    case 'overcast': return '#9ea3ad';
    case 'precipitation': return '#5994f2';
    default: return 'rgba(232,236,245,0.56)';
  }
}

Screens.weekPlan = {
  title: 'This week',
  build(content, params, ctx) {
    const station = stationOrNull();
    let sourceKey = 'tracked';
    let darkOnly = false;
    let passes = [];
    let forecast = null;
    let isLoading = true;
    let token = 0;

    const sourceButton = h('<button class="chip" data-source></button>');
    const summaryText = h('<div class="caption muted mono" data-summary></div>');
    const darkToggle = h(`<label class="row" style="gap:8px;margin-top:10px"><input type="checkbox" data-dark style="width:20px;height:20px;accent-color:var(--accent)"><span>🌙 Sunlit dark-sky passes only</span></label>`);
    const summaryCard = h('<div class="card"><div class="row between"><span class="caption muted">Passes of</span></div></div>');
    summaryCard.firstChild.appendChild(sourceButton);
    summaryCard.append(summaryText, darkToggle);

    const body = h('<div></div>');
    const legend = h(`<div class="card">
      <div class="tiny muted semibold">SKY AT CULMINATION</div>
      <div class="row wrap" style="gap:10px;margin-top:8px">
        ${[['clear', 'Clear'], ['partlyCloudy', 'Partly cloudy'], ['overcast', 'Overcast'], ['precipitation', 'Precipitation'], [null, 'No forecast']].map(([q, title]) => `<span class="row" style="gap:4px"><span style="width:10px;height:10px;border-radius:3px;background:${passBarColor(q)}"></span><span class="tiny muted">${title}</span></span>`).join('')}
      </div>
      <div class="tiny muted" style="margin-top:6px">☀ Sunlit — satellite in sunlight, sky dark</div>
    </div>`);

    content.append(summaryCard, body, legend);

    function sourceRecords() {
      const records = Store.satelliteList();
      if (sourceKey === 'tracked') return records.filter((s) => s.isTracked);
      if (sourceKey === 'mine') {
        const favorites = new Set(Store.favorites);
        return records.filter((s) => favorites.has(s.noradID));
      }
      const group = Store.groups.find((g) => g.id === sourceKey);
      const members = new Set(group?.memberIDs || []);
      return records.filter((s) => members.has(s.noradID));
    }

    function sourceGroup() {
      return sourceKey === 'tracked' || sourceKey === 'mine' ? null : (Store.groups.find((g) => g.id === sourceKey) || null);
    }

    function sourceTitle() {
      if (sourceKey === 'tracked') return 'Tracked satellites';
      if (sourceKey === 'mine') return 'My list';
      return sourceGroup()?.name || 'Tracked satellites';
    }

    function sourceEmptyNotice() {
      if (sourceKey === 'mine') return 'Save satellites to My list (tap ☆ on any object) to plan their passes.';
      const group = sourceGroup();
      if (group) return `Add satellites to ${group.name} to plan their passes.`;
      return 'Mark satellites as tracked to plan their passes.';
    }

    function renderSummary() {
      const group = sourceGroup();
      const icon = sourceKey === 'mine' ? '★' : (group ? Icons.folder : '🔔');
      sourceButton.innerHTML = `${icon} ${esc(sourceTitle())} ⇅`;
      sourceButton.style.color = sourceKey === 'mine' ? 'var(--warm)' : (group ? groupColor(group) : 'var(--accent)');
      const records = sourceRecords();
      const visible = darkOnly ? passes.filter((p) => p.isSunlitPass) : passes;
      if (records.length === 0) {
        summaryText.textContent = sourceEmptyNotice();
      } else if (visible.length === 0) {
        summaryText.textContent = darkOnly
          ? 'No sunlit passes in darkness in the next 7 days.'
          : `No passes of ${sourceKey === 'tracked' ? 'tracked satellites' : sourceTitle()} in the next 7 days.`;
      } else {
        const best = visible.reduce((a, b) => (b.maxElevation > a.maxElevation ? b : a));
        summaryText.textContent = `${visible.length} ${visible.length === 1 ? 'pass' : 'passes'} in the next 7 days · best: ${best.satelliteName} ${Fmt.wholeDegrees(best.maxElevation)} on ${Fmt.day(best.aos)}`;
      }
    }

    function renderGrid() {
      body.innerHTML = '';
      if (!station) {
        body.appendChild(h('<div class="caption muted" style="padding-top:12px">Set a default ground station to plan passes.</div>'));
        return;
      }
      if (sourceRecords().length === 0) {
        body.appendChild(h(`<div class="caption muted" style="padding-top:12px">${esc(sourceEmptyNotice())}</div>`));
        return;
      }
      if (isLoading) {
        body.appendChild(h('<div class="caption muted" style="padding-top:12px">Scanning the next 7 days…</div>'));
        return;
      }
      const visible = darkOnly ? passes.filter((p) => p.isSunlitPass) : passes;
      const now = Date.now();
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const grid = h('<div class="card" style="padding:8px"></div>');
      for (let offset = 0; offset < 7; offset += 1) {
        const dayStart = today.getTime() + offset * 86400000;
        const dayEnd = dayStart + 86400000;
        const dayPasses = visible.filter((p) => p.aos >= dayStart && p.aos < dayEnd).sort((a, b) => a.aos - b.aos);
        const dayRow = h(`<div class="row-top" style="gap:6px;margin-bottom:6px"></div>`);
        const label = h(`<div style="width:42px;flex:none" class="${offset === 0 ? 'accent' : ''}">
          <div class="caption semibold">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(dayStart).getDay()]}</div>
          <div class="tiny muted mono">${new Date(dayStart).getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][new Date(dayStart).getMonth()]}</div>
        </div>`);
        const track = h('<div style="position:relative;flex:1;min-height:24px;border-radius:6px;overflow:hidden"></div>');
        if (offset === 0) track.style.background = 'rgba(19,22,30,0.7)';
        for (let hour = 0; hour < 24; hour += 3) {
          const line = h(`<div style="position:absolute;left:${(hour / 24) * 100}%;top:0;bottom:0;width:1px;background:var(--stroke)"></div>`);
          track.appendChild(line);
        }
        // Greedy lane packing so overlapping bars stack.
        const laneEnds = [];
        let laneCount = 1;
        for (const pass of dayPasses) {
          const startMinutes = (pass.aos - dayStart) / 60000;
          const durationMinutes = Math.max(1, (pass.los - pass.aos) / 60000);
          const startPct = Math.max(0, (startMinutes / 1440) * 100);
          const widthPct = Math.min(100 - startPct, Math.max(6, (durationMinutes / 1440) * 100));
          let lane = laneEnds.findIndex((end) => end <= startPct + 0.5);
          if (lane === -1) { lane = laneEnds.length; laneEnds.push(0); }
          laneEnds[lane] = startPct + widthPct + 0.5;
          laneCount = Math.max(laneCount, laneEnds.length);
          const quality = forecast ? forecastQuality(forecast, pass.culmination) : null;
          const color = passBarColor(quality);
          const bar = h(`<button style="position:absolute;left:${startPct}%;width:${widthPct}%;top:${4 + lane * 24}px;height:20px;border-radius:6px;background:${color}44;border:1px solid ${color}aa;font-size:10px;font-weight:600;color:#e8ecf5;overflow:hidden;padding:0 4px;text-align:left;white-space:nowrap;text-overflow:ellipsis">${pass.isSunlitPass ? '☀ ' : ''}${esc(pass.satelliteName)} ${Fmt.wholeDegrees(pass.maxElevation)}</button>`);
          bar.addEventListener('click', () => ctx.push('passDetail', { noradID: pass.noradID, aos: pass.aos }));
          track.appendChild(bar);
        }
        scoreHeight(track, laneCount);
        if (offset === 0) {
          const d = new Date();
          const minutes = d.getHours() * 60 + d.getMinutes();
          track.appendChild(h(`<div style="position:absolute;left:${(minutes / 1440) * 100}%;top:0;bottom:0;width:2px;background:var(--warm)"></div>`));
        }
        dayRow.append(label, track);
        grid.appendChild(dayRow);
      }
      body.appendChild(grid);
      void now;
    }

    function scoreHeight(track, laneCount) {
      track.style.height = `${Math.max(26, laneCount * 24 + 10)}px`;
    }

    sourceButton.addEventListener('click', () => {
      const items = [
        { title: 'Tracked satellites', checked: sourceKey === 'tracked', handler: () => { sourceKey = 'tracked'; load(); } },
        { title: '★ My list', checked: sourceKey === 'mine', handler: () => { sourceKey = 'mine'; load(); } }
      ];
      for (const group of Store.groups) {
        items.push({ title: group.name, checked: sourceKey === group.id, handler: () => { sourceKey = group.id; load(); } });
      }
      menuSheet('Passes of', items);
    });

    darkToggle.querySelector('[data-dark]').addEventListener('change', (event) => {
      darkOnly = event.target.checked;
      renderSummary();
      renderGrid();
    });

    function load() {
      const myToken = ++token;
      passes = [];
      isLoading = true;
      renderSummary();
      renderGrid();
      if (!station) { isLoading = false; renderGrid(); return; }
      const observer = Store.observer(station);
      const now = Date.now();
      const end = now + 7 * 86400000;
      const records = sourceRecords();
      forecast = cachedForecastFor(station);
      renderGrid();
      fetchForecast(observer, false).then((f) => {
        if (myToken !== token) return;
        forecast = f;
        renderGrid();
      });
      const collected = [];
      let index = 0;
      const step = () => {
        if (myToken !== token) return;
        if (index >= records.length) {
          collected.sort((a, b) => a.aos - b.aos);
          passes = collected;
          isLoading = false;
          renderSummary();
          renderGrid();
          return;
        }
        const record = records[index];
        index += 1;
        const found = passesAround(Store.snapshotOf(record), observer, now);
        for (const pass of found) {
          if (pass.aos > now && pass.aos < end) collected.push(pass);
        }
        renderSummary();
        setTimeout(step, 0);
      };
      setTimeout(step, 0);
    }

    function cachedForecastFor(st) {
      try {
        return Store.forecasts[`${st.latitude.toFixed(3)},${st.longitude.toFixed(3)}`] || null;
      } catch {
        return null;
      }
    }

    load();
  }
};

export function registerCatalogScreens(target) {
  Object.assign(target, Screens);
}

export { drawPolarPlot, sunlitBadge, qualityBadge, menuSheet, groupColor, stationOrNull };
