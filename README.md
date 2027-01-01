# OrbitTrackerPWA

A progressive web app (PWA) replica of the native iOS OrbitTracker app: satellite and night-sky
tracking with pass predictions from your own ground stations, a 3D globe with live orbits,
sky and weather-aware pass quality, a sighting log, a pointing screen and the supporting tools.

It is a self-contained, installable web app: no build step and no server. Everything is plain
HTML, CSS and ES modules, served as static files and cached by a service worker for offline use.

## Capabilities

| Area | What it does |
| --- | --- |
| Catalog | Bundled seed catalog plus CelesTrak resync by group or complete catalog, SatNOGS lookup when reachable, and adding objects from a pasted TLE / 3-line element set or by NORAD catalogue number. |
| My list | Save any object to a personal list with the star on its catalog row or detail screen; filter the catalog by it, plan its week and use it as the Pass alerts source. Named groups remain available beside it. |
| Storage | Everything is saved in IndexedDB (with an automatic migration from older localStorage data) and the browser can be asked to keep it persistently from Stations → Your data. |
| Propagation | SGP4 / SDP4 through [satellite.js](https://github.com/shashwatak/satellite-js) (the same Vallado reference implementation the iOS app uses via SatelliteKit). |
| Ground stations | Any number of saved ground stations; one is the default for pass lists, notifications, the sky view and the globe. A station's position can be picked graphically on a map. |
| Passes | Past 24 hours and the next 7 days for every object over any station: AOS/LOS, culmination, max elevation, azimuths, duration, sunlit flag, sun elevation. |
| Weather | Cloud cover, precipitation probability, visibility and wind from Open-Meteo, folded into each pass as sky quality. |
| 3D | WebGL globe with the Earth texture, day/night terminator, satellite cloud, selected orbit path, AOS/LOS markers, star and planet shell, scrubbable from −45 to +90 minutes with 1×/10×/60× playback. |
| Sky | Tonight's sky report (dark window, twilight, sun/moon, stars and planets, tracked passes in darkness) and an all-sky chart with a six-hour scrubber and tappable objects. |
| Pointing | Camera overlay driven by device orientation and compass: sky grid, compass ring, crosshair, star and planet markers, target arrow and separation, with a polar sky plot fallback. |
| Tools | Sightings log, named groups, week planner timetable, Doppler frequency guide, pass alerts, station comparison, calendar (.ics) export and JSON backup/restore. |

## Layout

```
index.html                app shell
styles.css                dark theme
app.js                    tabs, navigation stack, screen registry
server.js                 static file server + SatNOGS API proxy (Node, no dependencies)
Dockerfile                container image for the server
js/astro.js               SGP4 wrapper, stars, sun, moon, planets, rise/set and twilight
js/passes.js              pass prediction, Doppler, sky chart data, tonight's sky
js/services.js            CelesTrak, SatNOGS, Open-Meteo, alerts, backup, calendar export
js/storage.js             IndexedDB-backed persistence and persistent-storage request
js/globe.js               WebGL globe renderer
js/charts.js              canvas charts (sky plot, elevation, Doppler)
js/views.js               catalog, detail, pass, Doppler, groups, week plan, alerts
js/views2.js              globe, point, sky chart, night sky, log, stations, map picker, backup
js/store.js               typed accessors over the stored data
vendor/satellite.min.js   satellite.js v5.0.0 (MIT)
assets/earth.jpg          Earth texture (bundled with the iOS app)
assets/seed/*.tle         bundled element sets
sw.js, manifest.webmanifest, icon.svg   PWA install and offline support
```

SatNOGS API responses carry no CORS headers, so the browser reads them through `/api/satnogs/...`
served by `server.js`. If the files are hosted without the server, the app falls back to requesting
SatNOGS directly.

## GitHub Pages

`.github/workflows/pages.yml` publishes the static app to GitHub Pages on every push to `main`:
it copies the app files to `dist/` (without the Dockerfile or server) and deploys that artifact.
The published app is at https://mehd-u3fi.github.io/OrbitTrackerPWA/.

GitHub Pages must be switched on once for the repository: Settings → Pages → Build and deployment →
Source: GitHub Actions. A workflow cannot enable Pages by itself with the default `GITHUB_TOKEN`.
On the GitHub Free plan Pages is only available to public repositories; private repositories need
GitHub Pro or higher.

The published copy has no server, so SatNOGS catalogue records, transmitters and observations do
not load there; CelesTrak resync, weather, passes, the globe, sky views, pointing and the log all
work from the bundled seeds and static files.

## Data sources

- Element sets: [CelesTrak](https://celestrak.org/NORAD/elements/) GP data (open, no key).
- Catalogue records, transmitters and observations: [SatNOGS](https://satnogs.org/).
- Weather: [Open-Meteo](https://open-meteo.com/) (open, no key).

## Differences from the iOS app

- Pointing uses the browser's device orientation and compass; camera preview uses `getUserMedia`.
- Pass alerts use the Web Notifications API and run while the app is open or installed and running;
  they cannot wake a closed app.
- Calendar export downloads an `.ics` file instead of writing events through EventKit.
- Ground station positions are picked on an OpenStreetMap tile map instead of MapKit.
- SatNOGS needs the bundled server proxy to reach the browser; without it the metadata,
  transmitter and observation cards stay empty, while everything else works offline.
