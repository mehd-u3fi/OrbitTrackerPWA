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
| Propagation | SGP4 / SDP4 through [satellite.js](https://github.com/shashwatak/satellite-js) (the same Vallado reference implementation the iOS app uses via SatelliteKit). |
| Ground stations | Any number of saved ground stations; one is the default for pass lists, notifications, the sky view and the globe. |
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
js/astro.js               SGP4 wrapper, stars, sun, moon, planets, rise/set and twilight
js/passes.js              pass prediction, Doppler, sky chart data, tonight's sky
js/services.js            CelesTrak, SatNOGS, Open-Meteo, alerts, backup, calendar export
js/globe.js               WebGL globe renderer
js/charts.js              canvas charts (sky plot, elevation, Doppler)
js/views.js               catalog, detail, pass, Doppler, groups, week plan, alerts
js/views2.js              globe, point, sky chart, night sky, log, stations, compare, backup
js/store.js               local persistence (localStorage)
vendor/satellite.min.js   satellite.js v5.0.0 (MIT)
assets/earth.jpg          Earth texture (bundled with the iOS app)
assets/seed/*.tle         bundled element sets
sw.js, manifest.webmanifest, icon.svg   PWA install and offline support
```

## Data sources

- Element sets: [CelesTrak](https://celestrak.org/NORAD/elements/) GP data (open, no key).
- Catalogue records, transmitters and observations: [SatNOGS](https://satnogs.org/).
- Weather: [Open-Meteo](https://open-meteo.com/) (open, no key).

## Differences from the iOS app

- Pointing uses the browser's device orientation and compass; camera preview uses `getUserMedia`.
- Pass alerts use the Web Notifications API and run while the app is open or installed and running;
  they cannot wake a closed app.
- Calendar export downloads an `.ics` file instead of writing events through EventKit.
- Metadata resync, transmitters and observations need SatNOGS to be reachable from the browser;
  everything else works offline from the seeded catalog.
