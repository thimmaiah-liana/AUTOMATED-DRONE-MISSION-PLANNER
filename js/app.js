'use strict';

// =====================================================================
// UTILITIES
// =====================================================================

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Earth radius in metres
  const φ1 = lat1 * Math.PI / 180, φ2 = lat2 * Math.PI / 180;
  const Δφ = (lat2 - lat1) * Math.PI / 180;
  const Δλ = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(Δφ/2)**2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDuration(secs) {
  if (secs == null || secs < 0 || !isFinite(secs)) return '—';
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatDist(m) {
  if (!m || m < 0) return '—';
  if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
  return `${Math.round(m)} m`;
}

function modeOf(arr) {
  if (!arr.length) return null;
  const freq = {};
  arr.forEach(v => { freq[v] = (freq[v] || 0) + 1; });
  return Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0];
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// =====================================================================
// XML PARSING HELPERS
// =====================================================================

// Retrieve the first value of a DJI WPML tag, e.g. 'wpml:globalTransitionalSpeed'
function getTagValue(xml, tag) {
  const escaped = tag.replace(':', '\\:');
  const m = xml.match(new RegExp(`<${escaped}[^>]*>([^<]+)<\\/${escaped}>`));
  return m ? m[1].trim() : null;
}

// Extract placemarks (waypoints) from WPML XML, returning them sorted by index
function extractPlacemarks(xml) {
  const marks = [];
  // Match each <Placemark> block (non-greedy)
  const re = /<Placemark[\s\S]*?<\/Placemark>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const pm = m[0];

    // Coordinates: <coordinates>lon,lat[,alt]</coordinates>
    const cMatch = pm.match(/<coordinates>\s*([\s\S]*?)\s*<\/coordinates>/);
    let lat = NaN, lon = NaN, kmlAlt = null;
    if (cMatch) {
      const parts = cMatch[1].trim().split(',');
      lon = parseFloat(parts[0]);
      lat = parseFloat(parts[1]);
      if (parts[2] != null) kmlAlt = parseFloat(parts[2]);
    }

    const speedM    = pm.match(/<wpml:waypointSpeed>\s*([^<]+)\s*<\/wpml:waypointSpeed>/);
    const heightM   = pm.match(/<wpml:executeHeight>\s*([^<]+)\s*<\/wpml:executeHeight>/);
    const indexM    = pm.match(/<wpml:index>\s*([^<]+)\s*<\/wpml:index>/);

    marks.push({
      lat, lon, kmlAlt,
      speed:  speedM  ? parseFloat(speedM[1])  : null,
      height: heightM ? parseFloat(heightM[1]) : null,
      index:  indexM  ? parseInt(indexM[1], 10) : marks.length,
    });
  }
  marks.sort((a, b) => a.index - b.index);
  return marks;
}

// Replace a mission-level tag value in-place (all occurrences of that specific tag)
function replaceMissionTag(xml, tag, newVal) {
  const escaped = tag.replace(':', '\\:');
  return xml.replace(
    new RegExp(`(<${escaped}>)[^<]*(<\\/${escaped}>)`, 'g'),
    `$1${newVal}$2`
  );
}

// =====================================================================
// DIAGNOSTICS
// =====================================================================

function runDiagnostics(templateKml, waylinesWpml) {
  const findings = [];
  const marks    = extractPlacemarks(waylinesWpml);
  const tplMarks = extractPlacemarks(templateKml);

  // ---- Speed bug detection ----
  const globalSpeedWpl = parseFloat(getTagValue(waylinesWpml, 'wpml:globalTransitionalSpeed') || '0');
  const autoSpeed      = parseFloat(getTagValue(waylinesWpml, 'wpml:autoFlightSpeed')         || '0');

  const wpSpeeds = marks.map(p => p.speed).filter(s => s != null);
  let modeSpeed    = null;
  let bugDetected  = false;
  let effectiveOldSpeed = globalSpeedWpl || autoSpeed;

  if (wpSpeeds.length === 0) {
    findings.push({ sev: 'warning', msg: 'No wpml:waypointSpeed values found in Placemarks.' });
  } else {
    modeSpeed = parseFloat(modeOf(wpSpeeds.map(String)));
    const unique = [...new Set(wpSpeeds)].sort((a, b) => a - b);

    if (unique.length > 1) {
      findings.push({
        sev: 'warning',
        msg: `Waypoint speeds vary across the mission: ${unique.join(', ')} m/s. Mode = ${modeSpeed} m/s will be used if the fix is applied — confirm this is the intended cruise speed.`,
      });
    }

    bugDetected = Math.abs(globalSpeedWpl - modeSpeed) > 0.01 ||
                  Math.abs(autoSpeed - modeSpeed) > 0.01;

    if (bugDetected) {
      findings.push({
        sev: 'error',
        msg: `Speed bug detected! Mission-level speed is ${effectiveOldSpeed} m/s but every waypoint specifies ${modeSpeed} m/s. DJI Fly will fly at the slower mission-level speed, massively inflating flight time.`,
        isBug: true,
        oldSpeed: effectiveOldSpeed,
        newSpeed: modeSpeed,
      });
    } else {
      findings.push({
        sev: 'info',
        msg: `Mission-level speed (${effectiveOldSpeed} m/s) matches waypoint speed. No speed fix needed.`,
      });
    }
  }

  // ---- GPS coordinate checks ----
  marks.forEach((p, i) => {
    const id = `Waypoint #${p.index}`;
    if (isNaN(p.lat) || isNaN(p.lon)) {
      findings.push({ sev: 'error', msg: `${id}: missing or unparseable coordinates.` });
    } else if (p.lat === 0 && p.lon === 0) {
      findings.push({ sev: 'error', msg: `${id}: null-island (0°, 0°) — likely GPS data loss during planning.` });
    } else if (Math.abs(p.lat) > 90) {
      findings.push({ sev: 'error', msg: `${id}: latitude ${p.lat.toFixed(5)} is out of range [-90, 90].` });
    } else if (Math.abs(p.lon) > 180) {
      findings.push({ sev: 'error', msg: `${id}: longitude ${p.lon.toFixed(5)} is out of range [-180, 180].` });
    }
  });

  // Spatial outlier detection (waypoint far from the mission centroid)
  const validPts = marks.filter(p => !isNaN(p.lat) && !isNaN(p.lon) &&
                                     !(p.lat === 0 && p.lon === 0) &&
                                     Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180);
  if (validPts.length >= 4) {
    const cLat = validPts.reduce((s, p) => s + p.lat, 0) / validPts.length;
    const cLon = validPts.reduce((s, p) => s + p.lon, 0) / validPts.length;
    const dists = validPts.map(p => haversine(p.lat, p.lon, cLat, cLon));
    const sorted = [...dists].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    if (med > 10) {
      validPts.forEach((p, i) => {
        if (dists[i] > 3 * med) {
          findings.push({
            sev: 'warning',
            msg: `Waypoint #${p.index} is ${Math.round(dists[i])} m from the mission centroid (median: ${Math.round(med)} m) — possible bad GPS fix during planning.`,
          });
        }
      });
    }
  }

  // ---- Altitude checks ----
  const heights = marks.map(p => p.height);
  const missingH = heights.filter(h => h == null).length;
  if (missingH > 0) {
    findings.push({ sev: 'warning', msg: `${missingH} waypoint(s) have no executeHeight value.` });
  }

  const definedH = heights.filter(h => h != null);
  if (definedH.length >= 2) {
    const diffs = [];
    for (let i = 1; i < definedH.length; i++) diffs.push(Math.abs(definedH[i] - definedH[i - 1]));
    const medDiff = [...diffs].sort((a, b) => a - b)[Math.floor(diffs.length / 2)] || 0;
    diffs.forEach((d, i) => {
      if (d > Math.max(medDiff * 5, 20) && d > 30) {
        findings.push({
          sev: 'warning',
          msg: `Large altitude jump between waypoints ${i} and ${i + 1}: ${d.toFixed(1)} m (median step: ${medDiff.toFixed(1)} m).`,
        });
      }
    });
  }

  // ---- Finish action ----
  const rawFinishAction = getTagValue(waylinesWpml, 'wpml:finishAction') ||
                          getTagValue(templateKml,  'wpml:finishAction') || 'unknown';
  const finishActionBad = rawFinishAction !== 'goHome';
  if (finishActionBad) {
    findings.push({
      sev: 'warning',
      msg: `Finish action: "${rawFinishAction}" — the drone will not auto-return after the last waypoint. Expected goHome (RTH).`,
      isFinishAction: true,
    });
  }

  // ---- Waypoint count consistency ----
  if (tplMarks.length > 0 && tplMarks.length !== marks.length) {
    findings.push({
      sev: 'warning',
      msg: `Waypoint count mismatch: template.kml has ${tplMarks.length} Placemarks, waylines.wpml has ${marks.length}.`,
    });
  } else {
    findings.push({ sev: 'info', msg: `Total waypoints: ${marks.length}` });
  }

  return { findings, marks, bugDetected, modeSpeed, effectiveOldSpeed, finishActionBad, rawFinishAction };
}

// =====================================================================
// FLIGHT STATISTICS
// =====================================================================

function computeStats(marks, correctedSpeed, buggedSpeed) {
  const valid = marks.filter(p => !isNaN(p.lat) && !isNaN(p.lon));
  let dist2D = 0, dist3D = 0;

  for (let i = 1; i < valid.length; i++) {
    const d = haversine(valid[i-1].lat, valid[i-1].lon, valid[i].lat, valid[i].lon);
    dist2D += d;
    if (valid[i-1].height != null && valid[i].height != null) {
      const dh = valid[i].height - valid[i-1].height;
      dist3D += Math.sqrt(d * d + dh * dh);
    } else {
      dist3D += d;
    }
  }

  const hs      = marks.map(p => p.height).filter(h => h != null);
  const hMin    = hs.length ? Math.min(...hs) : null;
  const hMax    = hs.length ? Math.max(...hs) : null;
  const hAvg    = hs.length ? hs.reduce((s, v) => s + v, 0) / hs.length : null;
  const hConst  = hs.length > 0 && (hMax - hMin) < 1.0;

  const hasBug  = buggedSpeed != null && Math.abs(buggedSpeed - correctedSpeed) > 0.01;

  return {
    dist2D,
    dist3D,
    hMin, hMax, hAvg, hConst,
    correctedSpeed,
    correctedTimeSecs: correctedSpeed > 0 ? dist3D / correctedSpeed : null,
    buggedSpeed:       hasBug ? buggedSpeed : null,
    buggedTimeSecs:    hasBug && buggedSpeed > 0 ? dist3D / buggedSpeed : null,
  };
}

// =====================================================================
// FIX
// =====================================================================

function applySpeedFix(templateKml, waylinesWpml, newSpeed) {
  const s = String(newSpeed);
  const fixedTpl = replaceMissionTag(templateKml,  'wpml:globalTransitionalSpeed', s);
  let   fixedWpl = replaceMissionTag(waylinesWpml, 'wpml:globalTransitionalSpeed', s);
  fixedWpl       = replaceMissionTag(fixedWpl,     'wpml:autoFlightSpeed',         s);
  return { fixedTpl, fixedWpl };
}

function applyFinishActionFix(templateKml, waylinesWpml) {
  function insertOrReplace(xml, value) {
    if (getTagValue(xml, 'wpml:finishAction') !== null) {
      return replaceMissionTag(xml, 'wpml:finishAction', value);
    }
    // Insert into <wpml:missionConfig> block when tag is absent
    return xml.replace(
      /<\/wpml:missionConfig>/,
      `  <wpml:finishAction>${value}</wpml:finishAction>\n</wpml:missionConfig>`
    );
  }
  return {
    fixedTpl: insertOrReplace(templateKml,  'goHome'),
    fixedWpl: insertOrReplace(waylinesWpml, 'goHome'),
  };
}

function applyHeightEdit(templateKml, waylinesWpml, newHeightM) {
  const h = String(newHeightM);
  const reTag = /<wpml:executeHeight>[^<]*<\/wpml:executeHeight>/g;
  let fixedWpl = waylinesWpml.replace(reTag, `<wpml:executeHeight>${h}</wpml:executeHeight>`);
  fixedWpl     = replaceMissionTag(fixedWpl, 'wpml:globalHeight', h);
  let fixedTpl = templateKml.replace(reTag, `<wpml:executeHeight>${h}</wpml:executeHeight>`);
  fixedTpl     = replaceMissionTag(fixedTpl, 'wpml:globalHeight', h);
  return { fixedTpl, fixedWpl };
}

// =====================================================================
// MAP
// =====================================================================

function initMap(mapDivId, marks) {
  const valid = marks.filter(p =>
    !isNaN(p.lat) && !isNaN(p.lon) &&
    !(p.lat === 0 && p.lon === 0) &&
    Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180
  );

  const container = document.getElementById(mapDivId);
  if (!container) return;

  if (!valid.length) {
    container.classList.add('no-map');
    container.textContent = 'No valid GPS coordinates to display.';
    return;
  }

  const map = L.map(mapDivId);

  // BASEMAP — Esri World Imagery satellite tiles (free, no API key required).
  // To switch basemap, replace the tileLayer URL and attribution below.
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri &mdash; Source: Esri, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community',
    maxZoom: 19,
  }).addTo(map);

  const latlngs = valid.map(p => [p.lat, p.lon]);
  L.polyline(latlngs, { color: '#fbbf24', weight: 2, opacity: 0.8 }).addTo(map);

  // Thin markers for large missions to avoid clutter
  const MAX_MARKERS = 150;
  const step = valid.length > MAX_MARKERS ? Math.floor(valid.length / MAX_MARKERS) : 1;

  valid.forEach((p, i) => {
    const isFirst = i === 0;
    const isLast  = i === valid.length - 1;
    if (!isFirst && !isLast && i % step !== 0) return;

    const color = isFirst ? '#4ade80' : isLast ? '#f87171' : '#fbbf24';
    const size  = (isFirst || isLast) ? 12 : 7;
    const title = isFirst ? 'Start' : isLast ? 'End' : `WP #${p.index}`;

    const icon = L.divIcon({
      html: `<div style="width:${size}px;height:${size}px;background:${color};border:2px solid rgba(0,0,0,0.5);border-radius:50%;box-shadow:0 0 8px ${color}80"></div>`,
      className: '',
      iconSize:   [size, size],
      iconAnchor: [size / 2, size / 2],
    });

    const popupLines = [`<b>${escHtml(title)}</b>`,
      `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`];
    if (p.height != null) popupLines.push(`Height: ${p.height} m AGL`);

    L.marker([p.lat, p.lon], { icon, title })
      .bindPopup(popupLines.join('<br>'))
      .addTo(map);
  });

  map.fitBounds(L.latLngBounds(latlngs), { padding: [32, 32] });
}

// =====================================================================
// UI RENDERING
// =====================================================================

function renderStats(stats) {
  // Height tile
  const hVal = stats.hMin == null ? '—'
    : stats.hConst ? `${stats.hMin.toFixed(1)} m`
    : `${stats.hMin.toFixed(1)}–${stats.hMax.toFixed(1)} m`;
  const hSub = stats.hMin == null ? ''
    : stats.hConst ? 'AGL · constant'
    : `AGL · avg ${stats.hAvg.toFixed(1)} m`;

  // Speed tile
  const speedVal = `${stats.correctedSpeed.toFixed(1)} m/s`;
  const speedSub = `${(stats.correctedSpeed * 3.6).toFixed(1)} km/h`;

  // Distance tile
  const distVal = escHtml(formatDist(stats.dist3D));
  const distSub = `${escHtml(formatDist(stats.dist2D))} 2D ground track`;

  // Time tile(s)
  let timeTiles;
  if (stats.buggedSpeed) {
    timeTiles = `
      <div class="stat-tile stat-tile--fixed">
        <span class="stat-tile-label">Est. Time — Fixed</span>
        <span class="stat-tile-value">${escHtml(formatDuration(stats.correctedTimeSecs))}</span>
        <span class="stat-tile-sub">at ${stats.correctedSpeed.toFixed(1)} m/s after fix</span>
      </div>
      <div class="stat-tile stat-tile--bugged">
        <span class="stat-tile-label">Est. Time — Bugged</span>
        <span class="stat-tile-value">${escHtml(formatDuration(stats.buggedTimeSecs))}</span>
        <span class="stat-tile-sub">at ${stats.buggedSpeed} m/s without fix</span>
      </div>`;
  } else {
    timeTiles = `
      <div class="stat-tile">
        <span class="stat-tile-label">Est. Flight Time</span>
        <span class="stat-tile-value">${escHtml(formatDuration(stats.correctedTimeSecs))}</span>
        <span class="stat-tile-sub">estimate — excludes turns &amp; pauses</span>
      </div>`;
  }

  const gridCols = stats.buggedSpeed ? 5 : 4;

  return `
    <div class="stats-grid" style="grid-template-columns:repeat(${gridCols},1fr)">
      <div class="stat-tile">
        <span class="stat-tile-label">Flight Height</span>
        <span class="stat-tile-value">${escHtml(hVal)}</span>
        <span class="stat-tile-sub">${escHtml(hSub)}</span>
      </div>
      <div class="stat-tile">
        <span class="stat-tile-label">Cruise Speed</span>
        <span class="stat-tile-value">${escHtml(speedVal)}</span>
        <span class="stat-tile-sub">${escHtml(speedSub)}</span>
      </div>
      <div class="stat-tile">
        <span class="stat-tile-label">Total Distance</span>
        <span class="stat-tile-value">${distVal}</span>
        <span class="stat-tile-sub">${distSub}</span>
      </div>
      ${timeTiles}
    </div>
    <p class="stats-disclaimer">Time estimate excludes acceleration, turns and hover pauses at waypoints.</p>`;
}

function renderFindings(findings) {
  return findings.map(f => {
    const icon = f.sev === 'error' ? '✕' : f.sev === 'warning' ? '!' : 'i';
    return `
      <div class="finding finding-${escHtml(f.sev)}">
        <span class="finding-icon">${icon}</span>
        <span class="finding-msg">${escHtml(f.msg)}</span>
      </div>`;
  }).join('');
}

// =====================================================================
// CARD MANAGEMENT
// =====================================================================

let cardCounter = 0;

function createCard(filename) {
  const id  = ++cardCounter;
  const div = document.createElement('div');
  div.className = 'card';
  div.id = `card-${id}`;
  div.innerHTML = `
    <div class="card-header">
      <div class="card-icon">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" width="14" height="14">
          <path d="M9 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6L9 2z"/>
          <path d="M9 2v4h4M5 9h6M5 12h4"/>
        </svg>
      </div>
      <h2 class="card-title" title="${escHtml(filename)}">${escHtml(filename)}</h2>
      <span class="card-status status-loading">Processing</span>
    </div>
    <div class="card-body"></div>`;
  return { div, id };
}

function setCardError(id, msg) {
  const card = document.getElementById(`card-${id}`);
  if (!card) return;
  card.querySelector('.card-status').textContent = 'Error';
  card.querySelector('.card-status').className   = 'card-status status-error';
  card.querySelector('.card-body').innerHTML =
    `<div class="card-error-msg">
      <span style="font-weight:800;font-size:.9rem">✕</span>
      ${escHtml(msg)}
    </div>`;
}

// =====================================================================
// SHARED HELPERS
// =====================================================================

async function downloadFixedKmz(zip, file, fixedTpl, fixedWpl, suffix) {
  const outZip = new JSZip();
  const fileBuffers = [];
  zip.forEach((relPath, entry) => {
    if (relPath !== 'wpmz/template.kml' && relPath !== 'wpmz/waylines.wpml') {
      fileBuffers.push(entry.async('uint8array').then(data => ({ relPath, data })));
    }
  });
  const others = await Promise.all(fileBuffers);
  others.forEach(({ relPath, data }) => outZip.file(relPath, data));
  outZip.file('wpmz/template.kml',  fixedTpl);
  outZip.file('wpmz/waylines.wpml', fixedWpl);
  const blob = await outZip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const baseName = file.name.replace(/\.kmz$/i, '');
  const a = document.createElement('a');
  a.href     = URL.createObjectURL(blob);
  a.download = `${baseName}-${suffix}.kmz`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function showFixError(section, msg) {
  let el = section.querySelector('.fix-err-msg');
  if (!el) {
    el = document.createElement('p');
    el.className = 'fix-err-msg';
    el.style.cssText = 'font-size:.8rem;color:var(--err);margin-top:8px;flex-basis:100%;margin-bottom:0';
    section.appendChild(el);
  }
  el.textContent = msg;
  setTimeout(() => { if (el.parentNode) el.remove(); }, 6000);
}

// =====================================================================
// MAIN FILE PROCESSOR
// =====================================================================

async function processFile(file) {
  const { div, id } = createCard(file.name);
  document.getElementById('results').prepend(div);

  // 1. Open zip
  let zip;
  try {
    zip = await JSZip.loadAsync(await file.arrayBuffer());
  } catch (e) {
    setCardError(id, `Could not read file as a zip/KMZ archive: ${e.message}`);
    return;
  }

  // 2. Check required internal files
  const tplEntry = zip.file('wpmz/template.kml');
  const wplEntry = zip.file('wpmz/waylines.wpml');
  const missing  = [!tplEntry && 'wpmz/template.kml', !wplEntry && 'wpmz/waylines.wpml'].filter(Boolean);
  if (missing.length) {
    setCardError(id, `Missing required file(s) inside KMZ: ${missing.join(', ')}`);
    return;
  }

  // 3. Read text content
  const [templateKml, waylinesWpml] = await Promise.all([
    tplEntry.async('string'),
    wplEntry.async('string'),
  ]);

  // 4. Run diagnostics
  const { findings, marks, bugDetected, modeSpeed, effectiveOldSpeed, finishActionBad, rawFinishAction } =
    runDiagnostics(templateKml, waylinesWpml);

  const correctedSpeed = bugDetected ? modeSpeed : effectiveOldSpeed;
  const stats = computeStats(marks, correctedSpeed, bugDetected ? effectiveOldSpeed : null);

  // 5. Build card body HTML
  const mapDivId   = `map-${id}`;
  const fixBtnId   = `fix-btn-${id}`;
  const faBtnId    = `fa-btn-${id}`;
  const allBtnId   = `all-btn-${id}`;
  const hInputId   = `h-input-${id}`;
  const hBtnId     = `h-btn-${id}`;

  // Default height for the editor input
  const defaultH = stats.hMin != null
    ? (stats.hConst ? stats.hMin : Math.round(stats.hAvg))
    : 50;

  const speedFixHtml = bugDetected ? `
    <div class="fix-section">
      <p class="fix-description">
        <strong>${effectiveOldSpeed} m/s → ${modeSpeed} m/s</strong> &nbsp;—&nbsp;
        Patches <code>globalTransitionalSpeed</code> and <code>autoFlightSpeed</code>
        in both internal KMZ files. All other data unchanged.
      </p>
      <button class="btn-fix" id="${escHtml(fixBtnId)}">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 2v8M4 7l4 4 4-4M2 13h12"/>
        </svg>
        Fix Speed &amp; Download
      </button>
    </div>` : '';

  const faFixHtml = finishActionBad ? `
    <div class="fix-section">
      <p class="fix-description">
        <strong>Finish action is "${escHtml(rawFinishAction)}"</strong> &nbsp;—&nbsp;
        Sets <code>finishAction</code> to <code>goHome</code> so the drone returns home automatically.
      </p>
      <button class="btn-fix btn-fix--accent" id="${escHtml(faBtnId)}">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 14V8M5 11l3-3 3 3"/><path d="M2 14h12"/>
          <circle cx="8" cy="4" r="1.5" fill="currentColor" stroke="none"/>
        </svg>
        Fix Finish Action &amp; Download
      </button>
    </div>` : '';

  const heightEditHtml = `
    <div class="fix-section fix-section--height">
      <p class="fix-description">
        <strong>Edit flight height</strong> &nbsp;—&nbsp;
        Overwrites all <code>executeHeight</code> and <code>globalHeight</code> values in the KMZ.
      </p>
      <div class="height-edit-controls">
        <input type="number" class="height-input" id="${escHtml(hInputId)}"
               value="${defaultH}" min="1" max="500" step="0.5">
        <span class="height-unit">m AGL</span>
        <button class="btn-fix btn-fix--accent" id="${escHtml(hBtnId)}">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M8 2v8M4 7l4 4 4-4M2 13h12"/>
          </svg>
          Set Height &amp; Download
        </button>
      </div>
    </div>`;

  const applyAllHtml = (bugDetected && finishActionBad) ? `
    <div class="fix-section fix-section--all">
      <p class="fix-description">
        <strong>2 issues detected</strong> &nbsp;—&nbsp;
        Fix both the speed bug and the finish action in one download.
      </p>
      <button class="btn-fix" id="${escHtml(allBtnId)}">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 2v8M4 7l4 4 4-4M2 13h12"/>
        </svg>
        Fix All &amp; Download
      </button>
    </div>` : '';

  document.querySelector(`#card-${id} .card-body`).innerHTML = `
    ${renderStats(stats)}
    <div class="map-wrap">
      <div class="map-container" id="${escHtml(mapDivId)}"></div>
    </div>
    <div class="findings-section">
      <p class="findings-label">Diagnostics</p>
      ${renderFindings(findings)}
    </div>
    ${applyAllHtml}
    ${speedFixHtml}
    ${faFixHtml}
    ${heightEditHtml}`;

  // 6. Update status badge
  const statusEl   = document.querySelector(`#card-${id} .card-status`);
  const hasErrors  = findings.some(f => f.sev === 'error');
  const hasFixable = bugDetected || finishActionBad;
  if (hasFixable) {
    statusEl.textContent = 'Fix available';
    statusEl.className   = 'card-status status-warn';
  } else {
    statusEl.textContent = hasErrors ? 'Issues found' : 'OK';
    statusEl.className   = `card-status ${hasErrors ? 'status-error' : 'status-ok'}`;
  }

  // 7. Init map (deferred so the DOM has rendered)
  setTimeout(() => initMap(mapDivId, marks), 0);

  // 8a. Wire up apply-all button (shown when both speed bug + bad finish action detected)
  if (bugDetected && finishActionBad) {
    document.getElementById(allBtnId).addEventListener('click', async () => {
      const btn = document.getElementById(allBtnId);
      btn.disabled  = true;
      btn.innerHTML = 'Generating…';
      try {
        let { fixedTpl, fixedWpl } = applySpeedFix(templateKml, waylinesWpml, modeSpeed);
        const fa = applyFinishActionFix(fixedTpl, fixedWpl);
        fixedTpl = fa.fixedTpl; fixedWpl = fa.fixedWpl;
        await downloadFixedKmz(zip, file, fixedTpl, fixedWpl, 'all-fixed');
        btn.innerHTML = '✓ Downloaded';
        btn.classList.add('btn-done');
      } catch (e) {
        btn.disabled  = false;
        btn.innerHTML = 'Fix All &amp; Download';
        showFixError(btn.closest('.fix-section'), e.message);
      }
    });
  }

  // 8b. Wire up speed fix button
  if (bugDetected) {
    document.getElementById(fixBtnId).addEventListener('click', async () => {
      const btn = document.getElementById(fixBtnId);
      btn.disabled  = true;
      btn.innerHTML = 'Generating…';
      try {
        const { fixedTpl, fixedWpl } = applySpeedFix(templateKml, waylinesWpml, modeSpeed);
        await downloadFixedKmz(zip, file, fixedTpl, fixedWpl, 'speed-fixed');
        btn.innerHTML = '✓ Downloaded';
        btn.classList.add('btn-done');
      } catch (e) {
        btn.disabled  = false;
        btn.innerHTML = 'Fix Speed &amp; Download';
        showFixError(btn.closest('.fix-section'), e.message);
      }
    });
  }

  // 8c. Wire up finish action fix button
  if (finishActionBad) {
    document.getElementById(faBtnId).addEventListener('click', async () => {
      const btn = document.getElementById(faBtnId);
      btn.disabled  = true;
      btn.innerHTML = 'Generating…';
      try {
        const { fixedTpl, fixedWpl } = applyFinishActionFix(templateKml, waylinesWpml);
        await downloadFixedKmz(zip, file, fixedTpl, fixedWpl, 'rth-fixed');
        btn.innerHTML = '✓ Downloaded';
        btn.classList.add('btn-done');
      } catch (e) {
        btn.disabled  = false;
        btn.innerHTML = 'Fix Finish Action &amp; Download';
        showFixError(btn.closest('.fix-section'), e.message);
      }
    });
  }

  // 8d. Wire up height edit button
  document.getElementById(hBtnId).addEventListener('click', async () => {
    const btn   = document.getElementById(hBtnId);
    const input = document.getElementById(hInputId);
    const newH  = parseFloat(input.value);
    if (!newH || newH < 1 || newH > 500) {
      input.style.borderColor = 'var(--err)';
      return;
    }
    input.style.borderColor = '';
    btn.disabled  = true;
    btn.innerHTML = 'Generating…';
    try {
      const { fixedTpl, fixedWpl } = applyHeightEdit(templateKml, waylinesWpml, newH);
      await downloadFixedKmz(zip, file, fixedTpl, fixedWpl, `height-${newH}m`);
      btn.innerHTML = '✓ Downloaded';
      btn.classList.add('btn-done');
      setTimeout(() => {
        btn.disabled  = false;
        btn.innerHTML = 'Set Height &amp; Download';
        btn.classList.remove('btn-done');
      }, 2500);
    } catch (e) {
      btn.disabled  = false;
      btn.innerHTML = 'Set Height &amp; Download';
      showFixError(btn.closest('.fix-section'), e.message);
    }
  });
}

// =====================================================================
// FILE INPUT / DRAG-AND-DROP
// =====================================================================

function handleFiles(files) {
  Array.from(files)
    .filter(f => f.name.toLowerCase().endsWith('.kmz'))
    .forEach(f => processFile(f));
}

document.addEventListener('DOMContentLoaded', () => {
  const zone      = document.getElementById('upload-zone');
  const fileInput = document.getElementById('file-input');
  const browseBtn = document.getElementById('browse-btn');

  browseBtn.addEventListener('click', e => {
    e.stopPropagation();
    fileInput.click();
  });

  zone.addEventListener('click', () => fileInput.click());

  zone.addEventListener('dragover', e => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    handleFiles(e.dataTransfer.files);
  });

  fileInput.addEventListener('change', e => {
    handleFiles(e.target.files);
    // Reset so the same file can be re-uploaded if needed
    fileInput.value = '';
  });
});
