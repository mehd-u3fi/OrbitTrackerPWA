// Formatting, DOM helpers and small icons shared by every screen.

export const Fmt = {
  degrees: (v) => `${Number(v).toFixed(1)}°`,
  wholeDegrees: (v) => `${Math.round(v)}°`,
  kilometers: (v) => `${Math.round(v)} km`,
  speed: (v) => `${Number(v).toFixed(2)} km/s`,
  meters: (v) => `${Math.round(v)} m`,
  megahertz: (hz) => `${(hz / 1_000_000).toFixed(3)} MHz`,
  tuningFrequency: (hz) => (hz / 1_000_000).toFixed(3),
  pad: (n) => String(n).padStart(2, '0'),
  time: (date) => {
    const d = new Date(date);
    return `${Fmt.pad(d.getHours())}:${Fmt.pad(d.getMinutes())}:${Fmt.pad(d.getSeconds())}`;
  },
  shortTime: (date) => {
    const d = new Date(date);
    return `${Fmt.pad(d.getHours())}:${Fmt.pad(d.getMinutes())}`;
  },
  day: (date) => {
    const d = new Date(date);
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${days[d.getDay()]} ${d.getDate()} ${months[d.getMonth()]}`;
  },
  dayAndTime: (date) => `${Fmt.day(date)} · ${Fmt.time(date)}`,
  duration: (seconds) => {
    const total = Math.max(0, Math.round(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) return `${hours}h ${Fmt.pad(minutes)}m`;
    return `${minutes}m ${Fmt.pad(secs)}s`;
  },
  coordinate: (value, latitude) => {
    const hemisphere = latitude ? (value >= 0 ? 'N' : 'S') : (value >= 0 ? 'E' : 'W');
    return `${Math.abs(value).toFixed(4)}° ${hemisphere}`;
  },
  coordinates: (latitude, longitude) => `${Fmt.coordinate(latitude, true)}, ${Fmt.coordinate(longitude, false)}`,
  age: (date) => {
    const interval = (Date.now() - new Date(date).getTime()) / 1000;
    if (interval < 3600) return `${Math.max(1, Math.floor(interval / 60))} min old`;
    if (interval < 86400) return `${Math.floor(interval / 3600)} h old`;
    return `${Math.floor(interval / 86400)} d old`;
  }
};

export function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function h(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content.firstElementChild;
}

export function frag(html) {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  return template.content;
}

export function toast(message) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const item = h(`<div class="toast">${esc(message)}</div>`);
  root.appendChild(item);
  setTimeout(() => { item.style.opacity = '0'; item.style.transition = 'opacity .3s'; }, 2200);
  setTimeout(() => item.remove(), 2600);
}

export function openSheet({ title, body, onMount, actions = '' }) {
  const root = document.getElementById('sheet-root');
  const overlay = h(`
    <div class="sheet-overlay">
      <div class="sheet">
        <div class="sheet-header">
          <h2>${esc(title)}</h2>
          ${actions}
          <button class="btn small" data-sheet-close>Done</button>
        </div>
        <div class="sheet-body"></div>
      </div>
    </div>`);
  const bodyEl = overlay.querySelector('.sheet-body');
  if (typeof body === 'string') bodyEl.innerHTML = body;
  else if (body) bodyEl.appendChild(body);
  const close = () => overlay.remove();
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay || event.target.hasAttribute('data-sheet-close')) close();
  });
  root.appendChild(overlay);
  if (onMount) onMount(bodyEl, close);
  return close;
}

const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

export const Icons = {
  satellites: svg('<circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><path d="M7.5 7.5a6.4 6.4 0 0 0 0 9M16.5 7.5a6.4 6.4 0 0 1 0 9M4.6 4.6a10.5 10.5 0 0 0 0 14.8M19.4 4.6a10.5 10.5 0 0 1 0 14.8"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/>'),
  point: svg('<path d="M4 20l5-14 5 8 6-4"/><circle cx="15" cy="5" r="1.6"/>'),
  log: svg('<path d="M5 4.5h11a2 2 0 0 1 2 2V20l-3-2-3 2-3-2-4 2z"/><path d="M8 8.5h6M8 12h6"/>'),
  stations: svg('<path d="M12 21s7-5.2 7-11a7 7 0 1 0-14 0c0 5.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>'),
  bell: svg('<path d="M6 17h12l-1.6-2.2V10a4.4 4.4 0 1 0-8.8 0v4.8z"/><path d="M10 19.5a2 2 0 0 0 4 0"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  refresh: svg('<path d="M20 12a8 8 0 1 1-2.5-5.8"/><path d="M20 4v4.5h-4.5"/>'),
  calendar: svg('<rect x="4" y="5.5" width="16" height="14" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>'),
  moon: svg('<path d="M18.5 14.5A7.5 7.5 0 0 1 9.5 5.5a7.5 7.5 0 1 0 9 9z"/>'),
  chev: svg('<path d="M9 5l7 7-7 7"/>'),
  back: svg('<path d="M15 5l-7 7 7 7"/>'),
  copy: svg('<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>'),
  play: svg('<path d="M8 5.5v13l10-6.5z" fill="currentColor" stroke="none"/>'),
  pause: svg('<rect x="7" y="5.5" width="3.5" height="13" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5.5" width="3.5" height="13" rx="1" fill="currentColor" stroke="none"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>'),
  cloud: svg('<path d="M7 18h10a3.6 3.6 0 0 0 .4-7.2A5.4 5.4 0 0 0 7 9.6 3.8 3.8 0 0 0 7 18z"/>'),
  x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  map: svg('<path d="M9 5l-5 2v12l5-2 6 2 5-2V5l-5 2-6-2z"/><path d="M9 5v12M15 7v12"/>'),
  wave: svg('<path d="M4 12h2l2-6 3 12 3-9 2 3h4"/>'),
  edit: svg('<path d="M5 19h3l9.5-9.5a2 2 0 0 0-2.8-2.8L5 16v3z"/><path d="M14 5.5l3 3"/>'),
  trash: svg('<path d="M6 7h12M9 7V5h6v2M8 7l1 12h6l1-12"/>'),
  location: svg('<path d="M12 21s7-5.2 7-11a7 7 0 1 0-14 0c0 5.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.2"/>'),
  external: svg('<path d="M14 5h5v5M19 5l-8 8M11 7H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-4"/>'),
  share: svg('<path d="M12 4v11M8 8l4-4 4 4M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>'),
  folder: svg('<path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>'),
  list: svg('<path d="M5 7h14M5 12h14M5 17h14"/>'),
  save: svg('<path d="M5 5h11l3 3v11H5z"/><path d="M8 5v5h7V5M8 19v-5h8v5"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"/>')
};
