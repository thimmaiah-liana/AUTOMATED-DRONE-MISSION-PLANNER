# Mission Checkup

**DJI WPML/KMZ drone mission validator and speed-bug fixer.**

Runs entirely in the browser — no server, no backend, no API keys.
Your GPS data never leaves your device.

---

## What it does

1. **Validates** DJI WPML `.kmz` mission files exported from WaypointMap
2. **Detects the known speed bug** where `globalTransitionalSpeed` / `autoFlightSpeed`
   stay hardcoded at 2.5 m/s while every waypoint carries the correct intended speed
3. **Fixes the bug** with a targeted in-memory patch and downloads a corrected `.kmz`
4. **Shows flight stats** (height, speed, distance, estimated time) before and after fix
5. **Maps the mission** on an OpenStreetMap tile layer so you can confirm it's the right field

Accepts multiple files at once — batch-check your whole flying day in one sitting.

---

## Privacy

> No telemetry. No analytics. No external calls except OpenStreetMap tile data
> (map tiles only — your coordinates are never sent to any external service).

---

## Running locally

1. Download or clone this repository
2. Open `index.html` in any modern browser (Chrome, Firefox, Safari, Edge)
3. Done — no install, no build step required

---

## Deploying to GitHub Pages

1. Create a new repository on GitHub (e.g. `mission-checkup`)
2. Push this folder to the `main` branch:
   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git remote add origin https://github.com/YOUR-USERNAME/mission-checkup.git
   git push -u origin main
   ```
3. In the repository on GitHub, go to **Settings → Pages**
4. Under **Source**, select **Deploy from a branch**
5. Choose branch **`main`**, folder **`/ (root)`**, then click **Save**
6. Your app will be live at `https://YOUR-USERNAME.github.io/mission-checkup/`

All paths in the app are relative, so it works at both the root path and
under a subpath like `/mission-checkup/` with no changes needed.

---

## The speed bug — background

WaypointMap has a confirmed export bug: when you set a cruise speed (say, 7 m/s),
it correctly writes `<wpml:waypointSpeed>7</wpml:waypointSpeed>` on every waypoint,
but leaves the mission-level fields hardcoded:

```xml
<!-- wpmz/template.kml -->
<wpml:globalTransitionalSpeed>2.5</wpml:globalTransitionalSpeed>

<!-- wpmz/waylines.wpml -->
<wpml:globalTransitionalSpeed>2.5</wpml:globalTransitionalSpeed>
<wpml:autoFlightSpeed>2.5</wpml:autoFlightSpeed>
```

DJI Fly reads the mission-level speed, ignores per-waypoint values, and flies at 2.5 m/s.
A 9-minute planned mission turns into 25+ minutes in the field.

The fix reads all `waypointSpeed` values, takes the mode (most common value), and
rewrites the two mission-level fields in both internal files. Only those values change;
the rest of the KMZ is byte-identical to the original.

---

## Swapping the basemap

The map uses OpenStreetMap street tiles by default. To switch to aerial imagery,
find this block in `js/app.js` and replace the tile URL and attribution:

```javascript
// BASEMAP — swap this URL and attribution to use a different tile source
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors',
  maxZoom: 19,
}).addTo(map);
```

Good free options: Stadia Maps (free tier, check terms), or ESRI World Imagery
(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`
— free for non-commercial use, check Esri's terms). Some providers require an API key.

---

## Tech stack

| Tool | Version | Why |
|------|---------|-----|
| Vanilla JS | ES2020 | No build step, runs anywhere |
| [JSZip](https://stuk.github.io/jszip/) | 3.10.1 | Read/write KMZ (zip) in-browser |
| [Leaflet](https://leafletjs.com/) | 1.9.4 | Interactive map, free, no key |
| OpenStreetMap | — | Tile layer, free, attribution required |

---

## License

MIT
