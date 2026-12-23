/**
 * WoodMapper - personal breadcrumb trail for road exploration.
 * Stores the trail locally (IndexedDB with localStorage fallback).
 */
(() => {
  'use strict';

  // -------------------- Config --------------------
  const STORAGE_KEY = 'woodmapper.trail.v1';
  const HOTSPOTS_KEY = 'woodmapper.hotspots.v1';
  const SETTINGS_KEY = 'woodmapper.settings.v1';
  const DB_NAME = 'woodmapper';
  const DB_STORE = 'trail';
  const DB_VERSION = 1;

  const TRAIL_WINDOWS = {
    'all': null,
    '7': 7,
    '14': 14,
    '30': 30,
    '90': 90,
    '180': 180,
    '365': 365
  };

  // Runtime config (from js/config.js, which is gitignored). See js/config.example.js.
  const DEFAULT_CONFIG = {
    streetTileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    streetAttribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    satelliteTileUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    satelliteAttribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    satelliteLabelsUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    satelliteLabelsAttribution: '',
    defaultCenter: [51.5074, -0.1278],
    defaultZoom: 15
  };
  const CONFIG = Object.assign({}, DEFAULT_CONFIG, (window.WOODMAPPER_CONFIG && typeof window.WOODMAPPER_CONFIG === 'object') ? window.WOODMAPPER_CONFIG : {});

  // Recording thresholds (meters / seconds)
  const MIN_MOVE_M = 8;          // ignore GPS jitter smaller than this
  const MAX_ACCURACY_M = 60;     // discard fixes worse than this
  const MAX_JUMP_M = 250;        // split segment if jump is larger (likely GPS glitch/teleport)
  const MAX_JUMP_SPEED_MPS = 60; // or if implied speed is absurd (>216 km/h)
  const SAVE_DELAY_MS = 2000;    // debounce persistence

  const APP_VERSION = '1.1.11';
  console.info('[WoodMapper] app.js loaded', APP_VERSION);

  // -------------------- State --------------------
  const state = {
    points: [],           // [{lat, lon, t, acc}]
    segments: [],         // array of point arrays (split on jumps/pauses)
    totalDistanceM: 0,
    hotspots: [],         // [{id, lat, lon, t, note, photoDataUrl}]
    recording: true,
    following: true,
    trailWindow: 'all',   // 'all' or number of days as string
    watchId: null,
    wakeLock: null,
    lastSavedJson: '',
    saveTimer: null,
    db: null,
    map: null,
    baseLayers: {},
    trailLine: null,
    trailGlow: null,
    currentSegmentLine: null,
    hotspotLayer: null,
    positionMarker: null,
    accuracyCircle: null,
    lastFix: null,
    userPanned: false,
    forceNewSegment: false,
    pendingHotspotPhotoDataUrl: null,
  };

  // -------------------- Utilities --------------------
  const $ = (id) => document.getElementById(id);

  function nowIso() { return new Date().toISOString(); }

  function toRad(deg) { return deg * Math.PI / 180; }

  function haversineM(a, b) {
    const R = 6371000;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function fmtDistance(m) {
    if (!isFinite(m) || m < 0) return '0.0 km';
    if (m < 1000) return Math.round(m) + ' m';
    const km = m / 1000;
    return (km < 100 ? km.toFixed(2) : km.toFixed(1)) + ' km';
  }

  function fmtSpeed(mps) {
    if (!isFinite(mps) || mps < 0) return '--';
    const kmh = mps * 3.6;
    return Math.round(kmh) + ' km/h';
  }

  function escapeXml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function showToast(msg, type) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast show' + (type === 'error' ? ' error' : '');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.classList.remove('show'); }, 3200);
  }

  function setStatus(text, cls) {
    const el = $('statusText');
    el.textContent = text;
    el.className = 'brand-tag' + (cls ? ' ' + cls : '');
  }

  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function uid() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function formatCoord(lat, lon) {
    return lat.toFixed(5) + ', ' + lon.toFixed(5);
  }

  // -------------------- Storage (IndexedDB + localStorage fallback) --------------------
  function openDb() {
    return new Promise((resolve) => {
      if (!('indexedDB' in window)) { resolve(null); return; }
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { console.warn('IndexedDB open failed, using localStorage', req.error); resolve(null); };
      } catch (e) {
        console.warn('IndexedDB unavailable', e);
        resolve(null);
      }
    });
  }

  function dbGet(key) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(DB_STORE, 'readonly');
      const req = tx.objectStore(DB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function dbSet(key, value) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function loadTrail() {
    let data = null;
    if (state.db) {
      try { data = await dbGet('trail'); } catch (e) { console.warn('DB read failed', e); }
    }
    if (!data) {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) data = JSON.parse(raw);
      } catch (e) { console.warn('localStorage read failed', e); }
    }
    if (data && Array.isArray(data.points)) {
      state.points = data.points.filter(isValidPoint);
      rebuildSegmentsFromPoints();
      state.lastSavedJson = JSON.stringify(serializeTrail());
    }
  }

  function isValidHotspot(h) {
    return h && isFinite(h.lat) && isFinite(h.lon) && Math.abs(h.lat) <= 90 && Math.abs(h.lon) <= 180;
  }

  function normalizeHotspot(h) {
    return {
      id: h.id || uid(),
      lat: Number(h.lat),
      lon: Number(h.lon),
      t: h.t || nowIso(),
      note: typeof h.note === 'string' ? h.note : '',
      photoDataUrl: typeof h.photoDataUrl === 'string' ? h.photoDataUrl : null
    };
  }

  async function loadHotspots() {
    let data = null;
    if (state.db) {
      try { data = await dbGet('hotspots'); } catch (e) { console.warn('DB hotspot read failed', e); }
    }
    if (!data) {
      try {
        const raw = localStorage.getItem(HOTSPOTS_KEY);
        if (raw) data = JSON.parse(raw);
      } catch (e) { console.warn('localStorage hotspot read failed', e); }
    }
    if (data && Array.isArray(data.hotspots)) {
      state.hotspots = data.hotspots.filter(isValidHotspot).map(normalizeHotspot);
    }
  }

  async function persistHotspotsNow() {
    const payload = { version: 1, updatedAt: nowIso(), hotspots: state.hotspots };
    if (state.db) {
      try { await dbSet('hotspots', payload); return; } catch (e) { console.warn('DB hotspot write failed, falling back', e); }
    }
    try {
      localStorage.setItem(HOTSPOTS_KEY, JSON.stringify(payload));
    } catch (e) {
      console.warn('localStorage hotspot write failed', e);
      showToast('Could not save hotspot (storage full?)', 'error');
    }
  }

  function serializeTrail() {
    return {
      version: 1,
      updatedAt: nowIso(),
      points: state.points,
    };
  }

  function isValidPoint(p) {
    return p && isFinite(p.lat) && isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;
  }

  async function persistTrailNow() {
    const payload = serializeTrail();
    const json = JSON.stringify(payload);
    if (json === state.lastSavedJson) return;
    state.lastSavedJson = json;
    if (state.db) {
      try { await dbSet('trail', payload); return; } catch (e) { console.warn('DB write failed, falling back', e); }
    }
    try {
      localStorage.setItem(STORAGE_KEY, json);
    } catch (e) {
      console.warn('localStorage write failed', e);
      showToast('Could not save trail (storage full?)', 'error');
    }
  }

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => { persistTrailNow(); }, SAVE_DELAY_MS);
  }

  function flushSave() {
    clearTimeout(state.saveTimer);
    persistTrailNow();
  }

  // -------------------- Trail geometry --------------------
  function rebuildSegmentsFromPoints() {
    state.segments = [];
    state.totalDistanceM = 0;
    if (state.points.length === 0) return;
    let seg = [state.points[0]];
    for (let i = 1; i < state.points.length; i++) {
      const prev = state.points[i - 1];
      const cur = state.points[i];
      const d = haversineM(prev, cur);
      const dt = (cur.t && prev.t) ? (Math.abs(new Date(cur.t) - new Date(prev.t)) / 1000) : null;
      const speed = (dt && dt > 0) ? d / dt : 0;
      const isJump = d > MAX_JUMP_M || (dt && dt > 0 && speed > MAX_JUMP_SPEED_MPS && d > 50);
      if (isJump) {
        if (seg.length > 0) state.segments.push(seg);
        seg = [cur];
      } else {
        state.totalDistanceM += d;
        seg.push(cur);
      }
    }
    if (seg.length > 0) state.segments.push(seg);
  }

  function getLastPoint() {
    for (let i = state.segments.length - 1; i >= 0; i--) {
      const seg = state.segments[i];
      if (seg.length > 0) return seg[seg.length - 1];
    }
    return null;
  }

  function appendPoint(lat, lon, t, acc) {
    const pt = { lat, lon, t: t || nowIso(), acc: isFinite(acc) ? Math.round(acc) : null };
    const last = getLastPoint();
    if (!last) {
      state.segments.push([pt]);
      state.points.push(pt);
      return { added: true, distanceAdded: 0, newSegment: true };
    }
    const d = haversineM(last, pt);
    if (d < MIN_MOVE_M) return { added: false, distanceAdded: 0, reason: 'jitter' };

    const dt = (last.t && pt.t) ? (Math.abs(new Date(pt.t) - new Date(last.t)) / 1000) : null;
    const speed = (dt && dt > 0) ? d / dt : 0;
    const isJump = d > MAX_JUMP_M || (dt && dt > 0 && speed > MAX_JUMP_SPEED_MPS && d > 50);

    if (state.forceNewSegment || isJump) {
      // Start a new segment (don't connect with a straight line across a gap/pause/glitch)
      state.forceNewSegment = false;
      state.segments.push([pt]);
      state.points.push(pt);
      return { added: true, distanceAdded: 0, newSegment: true, split: isJump };
    }

    const seg = state.segments[state.segments.length - 1];
    seg.push(pt);
    state.points.push(pt);
    state.totalDistanceM += d;
    return { added: true, distanceAdded: d };
  }

  // -------------------- Map --------------------
  function makeHotspotIcon() {
    return L.divIcon({
      className: 'wood-hotspot-icon',
      html: '<div class="wood-hotspot-pin"><span>🪵</span></div>',
      iconSize: [30, 30],
      iconAnchor: [15, 15],
      popupAnchor: [0, -12]
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function initMap() {
    if (typeof L === 'undefined') {
      setStatus('Map library failed to load', 'error');
      showToast('Map library (Leaflet) did not load. Check vendor/leaflet files or network.', 'error');
      return;
    }
    const street = L.tileLayer(CONFIG.streetTileUrl, {
      maxZoom: 19,
      maxNativeZoom: 19,
      attribution: CONFIG.streetAttribution || '',
      className: 'tiles-street'
    });

    // Satellite (optional; default is Esri World Imagery, free/no key).
    const satLayers = [];
    if (CONFIG.satelliteTileUrl) {
      satLayers.push(L.tileLayer(CONFIG.satelliteTileUrl, {
        maxZoom: 19,
        maxNativeZoom: 19,
        attribution: CONFIG.satelliteAttribution || '',
        className: 'tiles-satellite'
      }));
    }
    if (CONFIG.satelliteLabelsUrl) {
      satLayers.push(L.tileLayer(CONFIG.satelliteLabelsUrl, {
        maxZoom: 19,
        maxNativeZoom: 19,
        attribution: CONFIG.satelliteLabelsAttribution || '',
        pane: 'overlayPane',
        className: 'tiles-satellite-labels'
      }));
    }
    const satellite = L.layerGroup(satLayers);

    state.baseLayers = { 'Street map': street };
    if (satLayers.length > 0) state.baseLayers['Satellite'] = satellite;

    const center = (Array.isArray(CONFIG.defaultCenter) && CONFIG.defaultCenter.length === 2) ? CONFIG.defaultCenter : DEFAULT_CONFIG.defaultCenter;
    const zoom = (typeof CONFIG.defaultZoom === 'number') ? CONFIG.defaultZoom : DEFAULT_CONFIG.defaultZoom;

    state.map = L.map('map', {
      center: center,
      zoom: zoom,
      zoomControl: true,
      preferCanvas: true,
      layers: [street]
    });

    L.control.layers(state.baseLayers, null, { position: 'topright' }).addTo(state.map);

    // Trail layers
    state.trailGlow = L.layerGroup().addTo(state.map);
    state.trailLine = L.layerGroup().addTo(state.map);
    state.currentSegmentLine = null;

    // Hotspot markers
    state.hotspotLayer = L.layerGroup().addTo(state.map);

    // Position marker (a clear dot) + accuracy circle
    state.accuracyCircle = L.circle([0, 0], {
      radius: 0,
      color: '#2a7ad6',
      weight: 1,
      opacity: 0.5,
      fillColor: '#2a7ad6',
      fillOpacity: 0.12,
      interactive: false
    });

    state.positionMarker = L.circleMarker([0, 0], {
      radius: 8,
      color: '#ffffff',
      weight: 3,
      fillColor: '#1e78d6',
      fillOpacity: 1,
      opacity: 1,
      interactive: false
    });

    // User panning disables follow until they re-enable
    state.map.on('dragstart', () => {
      if (state.userPannedByCode) return;
      state.following = false;
      syncFollowButton();
      setStatus(state.recording ? 'Recording (not following)' : 'Paused (not following)', state.recording ? 'recording' : 'paused');
    });

    // Track when we programmatically pan so we don't treat it as user interaction
    state.userPannedByCode = false;

    renderTrail();
  }

  function panTo(latlng, zoom) {
    if (!state.map) return;
    state.userPannedByCode = true;
    if (typeof zoom === 'number') {
      state.map.setView(latlng, zoom, { animate: true });
    } else {
      state.map.panTo(latlng, { animate: true });
    }
    setTimeout(() => { state.userPannedByCode = false; }, 50);
  }

  function pointTimeMs(p) {
    if (!p || !p.t) return null;
    const ms = Date.parse(p.t);
    return isFinite(ms) ? ms : null;
  }

  function getTrailCutoffMs() {
    const days = TRAIL_WINDOWS[state.trailWindow];
    if (!days) return null;
    return Date.now() - (days * 24 * 60 * 60 * 1000);
  }

  function getTrailAgeRatio(seg) {
    // 0 = newest, 1 = oldest (within selected window). Segments without timestamps
    // are treated as "current" so old imported data without times remains visible.
    let t = null;
    for (let i = seg.length - 1; i >= 0; i--) {
      t = pointTimeMs(seg[i]);
      if (t !== null) break;
    }
    if (t === null) return 0;

    const days = TRAIL_WINDOWS[state.trailWindow];
    if (!days) {
      // All-time view: fade by age across 1 year so "old" is visually distinct.
      const ageDays = Math.max(0, (Date.now() - t) / (24 * 60 * 60 * 1000));
      return Math.max(0, Math.min(1, ageDays / 365));
    }
    const windowMs = days * 24 * 60 * 60 * 1000;
    const ageMs = Math.max(0, Date.now() - t);
    return Math.max(0, Math.min(1, ageMs / windowMs));
  }

  function getTrailStyleForAge(ageRatio) {
    // Recent = solid/strong. Older = dashed, with decreasing dash length and opacity.
    const clamped = Math.max(0, Math.min(1, ageRatio));
    const opacity = 0.95 - (clamped * 0.45); // 0.95 -> 0.5
    const weight = 4 - (clamped * 1.2);      // 4.0 -> 2.8

    if (clamped < 0.08) {
      return { color: '#e85d2a', weight, opacity, dashArray: null };
    }

    // Dash gets shorter with age: e.g. "10 6" (newer) down to "2 8" (older)
    const dash = Math.max(2, Math.round(10 - (clamped * 8)));
    const gap = Math.max(4, Math.round(6 + (clamped * 4)));
    return {
      color: '#e85d2a',
      weight,
      opacity,
      dashArray: dash + ' ' + gap
    };
  }

  function segmentInWindow(seg, cutoffMs) {
    if (!cutoffMs) return true;
    // Keep segment if any point is within window, or if it has no timestamps.
    let hasTs = false;
    for (let i = 0; i < seg.length; i++) {
      const t = pointTimeMs(seg[i]);
      if (t !== null) {
        hasTs = true;
        if (t >= cutoffMs) return true;
      }
    }
    return !hasTs;
  }

  function renderHotspots() {
    if (!state.map || !state.hotspotLayer) return;
    state.hotspotLayer.clearLayers();
    state.hotspots.forEach((h) => {
      const marker = L.marker([h.lat, h.lon], { icon: makeHotspotIcon(), keyboard: true });
      const when = h.t ? new Date(h.t).toLocaleString() : 'Unknown time';
      const note = h.note ? escapeHtml(h.note) : 'Wood hotspot';
      const photo = h.photoDataUrl
        ? '<img class="hotspot-popup-img" src="' + h.photoDataUrl + '" alt="Wood hotspot photo">'
        : '';
      marker.bindPopup(
        '<div class="hotspot-popup">' +
          '<strong>' + note + '</strong><br>' +
          '<span style="color:#5f6f66">' + escapeHtml(when) + '</span>' +
          photo +
        '</div>'
      );
      marker.addTo(state.hotspotLayer);
    });
  }

  function renderHotspotList() {
    const el = $('hotspotList');
    if (!el) return;
    el.innerHTML = '';
    if (!state.hotspots.length) {
      el.innerHTML = '<div class="hotspot-empty">No hotspots marked yet.</div>';
      return;
    }
    const items = state.hotspots.slice().sort((a, b) => (Date.parse(b.t || 0) || 0) - (Date.parse(a.t || 0) || 0));
    items.forEach((h) => {
      const item = document.createElement('div');
      item.className = 'hotspot-item';
      const when = h.t ? new Date(h.t).toLocaleString() : 'Unknown time';
      const coords = h.lat.toFixed(5) + ', ' + h.lon.toFixed(5);
      const photo = h.photoDataUrl
        ? '<img class="hotspot-thumb" src="' + h.photoDataUrl + '" alt="Wood hotspot photo" loading="lazy">'
        : '';
      item.innerHTML =
        '<div class="hotspot-main">' +
          '<div class="hotspot-name">' + escapeHtml(h.note || 'Wood hotspot') + '</div>' +
          '<div class="hotspot-meta">' + escapeHtml(when) + '<br>' + escapeHtml(coords) + '</div>' +
          '<span class="hotspot-badge">🪵 firewood</span>' +
          photo +
        '</div>' +
        '<div class="hotspot-actions">' +
          '<button class="hotspot-btn" type="button" data-action="goto" data-id="' + escapeHtml(h.id) + '" aria-label="Show on map" title="Show on map">' +
            '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>' +
          '</button>' +
          '<button class="hotspot-btn danger" type="button" data-action="delete" data-id="' + escapeHtml(h.id) + '" aria-label="Delete hotspot" title="Delete hotspot">' +
            '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14"/><path d="M9 7V5h6v2"/><path d="M7 7l1 12h8l1-12"/></svg>' +
          '</button>' +
        '</div>';
      el.appendChild(item);
    });
  }

  function renderTrail() {
    if (!state.map || !state.trailGlow || !state.trailLine) return;
    state.trailGlow.clearLayers();
    state.trailLine.clearLayers();
    state.currentSegmentLine = null;

    const cutoffMs = getTrailCutoffMs();

    state.segments.forEach((seg, idx) => {
      if (seg.length < 2) return;
      if (!segmentInWindow(seg, cutoffMs)) return;

      const latlngs = seg.map(p => [p.lat, p.lon]);
      const ageRatio = getTrailAgeRatio(seg);
      const style = getTrailStyleForAge(ageRatio);

      // Outer glow for contrast on satellite
      L.polyline(latlngs, {
        color: '#ffffff',
        weight: style.weight + 3,
        opacity: Math.min(0.8, style.opacity + 0.05),
        dashArray: style.dashArray,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false
      }).addTo(state.trailGlow);

      // Main trail line
      const line = L.polyline(latlngs, {
        color: style.color,
        weight: style.weight,
        opacity: style.opacity,
        dashArray: style.dashArray,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false
      }).addTo(state.trailLine);

      if (idx === state.segments.length - 1) state.currentSegmentLine = line;
    });
  }

  function appendToCurrentLine(pt) {
    if (!state.map) return;
    const seg = state.segments[state.segments.length - 1];
    if (!seg) return;

    // If the current segment was just created (1 point) or we have no line for it, (re)render that segment
    if (!state.currentSegmentLine || seg.length <= 2) {
      // Easiest and robust: re-render whole trail when a new segment starts or the first segment point forms a line
      // (happens rarely compared to normal appends)
      renderTrail();
      return;
    }
    state.currentSegmentLine.addLatLng([pt.lat, pt.lon]);
    // also update glow: re-render is cheap enough; but easier to just keep glow in sync by re-rendering glow for last segment
    // For simplicity/robustness, re-render glow+line when segment is small; otherwise update line only and skip glow update.
    // But glow will be slightly behind. Better: update both by re-rendering last segment's glow layer.
    // Simpler: just re-render whole trail (point count per drive is modest; cheap on canvas).
    // To keep it snappy, only do full re-render occasionally:
    if (seg.length % 25 === 0) {
      renderTrail();
    } else {
      // Update the matching glow line (last in glow layer group)
      const glowLayers = [];
      state.trailGlow.eachLayer(l => glowLayers.push(l));
      const lastGlow = glowLayers[glowLayers.length - 1];
      if (lastGlow && lastGlow.addLatLng) lastGlow.addLatLng([pt.lat, pt.lon]);
    }
  }

  function updatePositionUI(lat, lon, accuracy, heading, speed) {
    const latlng = [lat, lon];

    if (state.map) {
      if (!state.map.hasLayer(state.accuracyCircle)) state.accuracyCircle.addTo(state.map);
      if (!state.map.hasLayer(state.positionMarker)) state.positionMarker.addTo(state.map);
      state.positionMarker.setLatLng(latlng);
      state.accuracyCircle.setLatLng(latlng);
      state.accuracyCircle.setRadius(isFinite(accuracy) ? accuracy : 0);

      if (state.following) {
        panTo(latlng);
      }
    }

    $('hudSpeed').textContent = fmtSpeed(speed);
  }

  // -------------------- Wake lock (keep screen on while recording) --------------------
  async function requestWakeLock() {
    try {
      if (!('wakeLock' in navigator)) return;
      if (!state.recording) return;
      if (document.visibilityState !== 'visible') return;
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    } catch (e) {
      // Wake lock can fail due to battery/policy; not fatal.
      state.wakeLock = null;
      console.warn('Wake lock request failed', e);
    }
  }

  async function releaseWakeLock() {
    try {
      if (state.wakeLock) {
        await state.wakeLock.release();
      }
    } catch (e) {
      // ignore
    } finally {
      state.wakeLock = null;
    }
  }

  async function syncWakeLock() {
    if (state.recording) {
      await requestWakeLock();
    } else {
      await releaseWakeLock();
    }
  }
  // -------------------- Geolocation --------------------
  function startWatching() {
    if (!('geolocation' in navigator)) {
      setStatus('Geolocation not supported', 'error');
      showToast('This device/browser does not support geolocation.', 'error');
      return;
    }
    if (state.watchId !== null) return;

    setStatus(state.recording ? 'Waiting for GPS…' : 'Paused', state.recording ? 'recording' : 'paused');

    state.watchId = navigator.geolocation.watchPosition(
      handlePosition,
      handlePositionError,
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 20000
      }
    );
  }

  function stopWatching() {
    if (state.watchId !== null) {
      navigator.geolocation.clearWatch(state.watchId);
      state.watchId = null;
    }
  }

  function handlePosition(pos) {
    const c = pos.coords;
    const lat = c.latitude;
    const lon = c.longitude;
    const accuracy = c.accuracy;
    const speed = (typeof c.speed === 'number' && isFinite(c.speed) && c.speed >= 0) ? c.speed : NaN;
    const t = new Date(pos.timestamp || Date.now()).toISOString();

    state.lastFix = { lat, lon, accuracy, speed, t };

    // Always show current position (even when paused) so the map is useful
    updatePositionUI(lat, lon, accuracy, c.heading, speed);

    if (!state.recording) {
      setStatus('Paused', 'paused');
      return;
    }

    if (!isFinite(lat) || !isFinite(lon)) return;
    if (isFinite(accuracy) && accuracy > MAX_ACCURACY_M) {
      setStatus('Waiting for better GPS (' + Math.round(accuracy) + ' m)', 'recording');
      return;
    }

    const result = appendPoint(lat, lon, t, accuracy);
    if (result.added) {
      if (result.newSegment) {
        // New segment started: rebuild visuals for correctness
        renderTrail();
      } else {
        appendToCurrentLine(state.points[state.points.length - 1]);
      }
      updateStats();
      scheduleSave();
    }

    setStatus('Recording', 'recording');
  }

  function handlePositionError(err) {
    console.warn('Geolocation error', err);
    let msg = 'Location unavailable';
    if (err && typeof err.code === 'number') {
      if (err.code === 1) msg = 'Location permission denied';
      else if (err.code === 2) msg = 'Location unavailable';
      else if (err.code === 3) msg = 'Location timeout';
    }
    setStatus(msg, 'error');
    // Don't toast-spam; show on first or permission denial
    if (err && err.code === 1) {
      showToast('Location permission denied. Allow location access to record your trail.', 'error');
    }
  }

  // -------------------- UI actions --------------------
  function updateStats() {
    $('hudDistance').textContent = fmtDistance(state.totalDistanceM);
    $('hudPoints').textContent = String(state.points.length);
    $('statDistance').textContent = fmtDistance(state.totalDistanceM);
    $('statPoints').textContent = String(state.points.length);
    const hs = $('hudHotspots');
    if (hs) hs.textContent = String(state.hotspots.length);
  }

  function syncRecordButton() {
    const btn = $('btnRecord');
    const label = $('btnRecordLabel');
    const icon = $('iconRecord');
    btn.setAttribute('aria-pressed', state.recording ? 'true' : 'false');
    btn.setAttribute('aria-label', state.recording ? 'Pause recording' : 'Start recording');
    btn.title = state.recording ? 'Pause recording' : 'Start recording';
    btn.classList.toggle('paused', !state.recording);
    label.textContent = state.recording ? 'Recording' : 'Paused';
    if (state.recording) {
      icon.innerHTML = '<rect x="7" y="6" width="3.2" height="12" rx="1"/><rect x="13.8" y="6" width="3.2" height="12" rx="1"/>';
    } else {
      icon.innerHTML = '<path d="M8 6.5v11l9-5.5L8 6.5Z"/>';
    }
  }

  function syncFollowButton() {
    const btn = $('btnFollow');
    btn.setAttribute('aria-pressed', state.following ? 'true' : 'false');
  }

  async function toggleRecording() {
    state.recording = !state.recording;
    syncRecordButton();
    if (state.recording) {
      setStatus('Recording', 'recording');
      showToast('Recording resumed');
      // Force next accepted point to start a fresh segment so we don't draw a line
      // across a pause gap (and don't count distance across it).
      state.forceNewSegment = state.points.length > 0;
      startWatching();
    } else {
      setStatus('Paused', 'paused');
      showToast('Recording paused');
      // Drop any empty trailing segment
      state.segments = state.segments.filter(seg => seg.length > 0);
      flushSave();
    }
    saveSettings();
    await syncWakeLock();
  }

  function toggleFollow() {
    state.following = !state.following;
    syncFollowButton();
    saveSettings();
    if (state.following) {
      showToast('Following your position');
      if (state.lastFix) panTo([state.lastFix.lat, state.lastFix.lon]);
      else locateOnce();
    } else {
      showToast('Map freed (drag to explore)');
    }
  }

  function locateOnce() {
    if (!('geolocation' in navigator)) {
      showToast('Geolocation not supported on this device.', 'error');
      return;
    }
    setStatus('Locating…', '');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, accuracy, speed } = pos.coords;
        updatePositionUI(latitude, longitude, accuracy, null, speed);
        panTo([latitude, longitude], Math.max(state.map.getZoom(), 16));
        state.following = true;
        syncFollowButton();
        setStatus(state.recording ? 'Recording' : 'Paused', state.recording ? 'recording' : 'paused');
      },
      (err) => {
        handlePositionError(err);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 }
    );
  }

  function getCurrentPositionOnce() {
    return new Promise((resolve, reject) => {
      if (!('geolocation' in navigator)) {
        reject(new Error('Geolocation not supported'));
        return;
      }
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 10000
      });
    });
  }

  function resetHotspotModal() {
    state.pendingHotspotPhotoDataUrl = null;
    const note = $('hotspotNoteInput');
    const input = $('hotspotPhotoInput');
    const previewWrap = $('hotspotPhotoPreviewWrap');
    const preview = $('hotspotPhotoPreview');
    const removeBtn = $('btnHotspotPhotoRemove');
    if (note) note.value = '';
    if (input) input.value = '';
    if (preview) preview.src = '';
    if (previewWrap) previewWrap.style.display = 'none';
    if (removeBtn) removeBtn.style.display = 'none';
  }

  function openHotspotModal() {
    const modal = $('hotspotModal');
    if (!modal) {
      showToast('Hotspot form not found. Please refresh.', 'error');
      return;
    }
    try { resetHotspotModal(); } catch (e) { console.warn('resetHotspotModal failed', e); }
    modal.classList.add('open');
    modal.removeAttribute('hidden');
    modal.hidden = false;
    modal.style.display = 'flex';
    modal.setAttribute('aria-hidden', 'false');
    // Focus note field after paint
    setTimeout(() => {
      const note = $('hotspotNoteInput');
      if (note) note.focus();
    }, 50);
  }

  function closeHotspotModal() {
    const modal = $('hotspotModal');
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('hidden', '');
    modal.hidden = true;
    modal.style.cssText = 'display:none !important;';
    modal.setAttribute('aria-hidden', 'true');
    try { resetHotspotModal(); } catch (e) { /* ignore */ }
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.onload = () => resolve(String(reader.result || ''));
      reader.readAsDataURL(file);
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not load image'));
      img.src = src;
    });
  }

  async function resizeImageDataUrl(dataUrl, maxDim, quality) {
    // Downscale photos so localStorage/IndexedDB stays reasonable on mobile.
    try {
      const img = await loadImage(dataUrl);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) return dataUrl;
      const scale = Math.min(1, maxDim / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      if (!ctx) return dataUrl;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, tw, th);
      ctx.drawImage(img, 0, 0, tw, th);
      return canvas.toDataURL('image/jpeg', quality);
    } catch (e) {
      console.warn('Image resize failed, using original', e);
      return dataUrl;
    }
  }

  async function handleHotspotPhotoSelected(file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
      showToast('Please select an image file.', 'error');
      return;
    }
    try {
      const raw = await readFileAsDataUrl(file);
      const resized = await resizeImageDataUrl(raw, 1600, 0.82);
      state.pendingHotspotPhotoDataUrl = resized;
      const preview = $('hotspotPhotoPreview');
      const wrap = $('hotspotPhotoPreviewWrap');
      const removeBtn = $('btnHotspotPhotoRemove');
      if (preview) preview.src = resized;
      if (wrap) wrap.style.display = 'block';
      if (removeBtn) removeBtn.style.display = 'inline-flex';
    } catch (e) {
      console.error('Photo load failed', e);
      showToast('Could not load that photo.', 'error');
    }
  }

  async function saveHotspotQuickFallback() {
    const note = window.prompt('Wood hotspot note (what did you find?)', 'Fallen tree / firewood');
    if (note === null) return;
    let lat, lon;
    if (state.lastFix && isFinite(state.lastFix.lat) && isFinite(state.lastFix.lon)) {
      lat = state.lastFix.lat; lon = state.lastFix.lon;
    } else if (state.map) {
      const c = state.map.getCenter(); lat = c.lat; lon = c.lng;
    } else {
      showToast('Map not ready yet.', 'error');
      return;
    }
    state.hotspots.push(normalizeHotspot({ id: uid(), lat, lon, t: nowIso(), note: String(note).trim() || 'Fallen tree / firewood', photoDataUrl: null }));
    renderHotspots(); renderHotspotList(); updateStats(); await persistHotspotsNow();
    showToast('Wood hotspot saved.');
  }

  let _hotspotOpening = false;
  async function addWoodHotspot() {
    // Open the modal (location is captured at save time).
    if (_hotspotOpening) return;
    _hotspotOpening = true;
    setTimeout(() => { _hotspotOpening = false; }, 800);
    console.info('[WoodMapper] addWoodHotspot tapped');
    try {
      // Close menu if open so modal is usable
      try { closeMenu(); } catch (_) {}
      const modal = $('hotspotModal');
      if (!modal) {
        await saveHotspotQuickFallback();
        return;
      }
      openHotspotModal();
      // If modal is still not visible (mobile/CSS glitch), fall back to prompt so feature works.
      setTimeout(() => {
        try {
          const m = $('hotspotModal');
          const visible = !!(m && m.classList.contains('open') && getComputedStyle(m).display !== 'none');
          if (!visible) {
            console.warn('[WoodMapper] hotspot modal not visible after open, using fallback');
            saveHotspotQuickFallback();
          }
        } catch (_) { /* ignore */ }
      }, 120);
    } catch (e) {
      console.error('Could not open hotspot modal', e);
      try {
        await saveHotspotQuickFallback();
      } catch (_) {
        showToast('Could not open hotspot form.', 'error');
      }
    }
  }

  let _savingHotspot = false;
  async function saveHotspotFromModal() {
    if (_savingHotspot) return;
    _savingHotspot = true;
    const btn = $('btnHotspotSave');
    if (btn) btn.disabled = true;
    try {
      let lat, lon;
      if (state.lastFix && isFinite(state.lastFix.lat) && isFinite(state.lastFix.lon)) {
        lat = state.lastFix.lat;
        lon = state.lastFix.lon;
      } else if (state.map) {
        // Fallback for desktop/testing: use map center if no GPS fix yet.
        const c = state.map.getCenter();
        lat = c.lat;
        lon = c.lng;
      } else {
        showToast('Map not ready yet.', 'error');
        return;
      }

      const noteEl = $('hotspotNoteInput');
      const note = (noteEl && noteEl.value ? noteEl.value.trim() : '') || 'Fallen tree / firewood';
      const photoDataUrl = state.pendingHotspotPhotoDataUrl || null;

      const hotspot = {
        id: uid(),
        lat,
        lon,
        t: nowIso(),
        note,
        photoDataUrl
      };
      state.hotspots.push(hotspot);
      renderHotspots();
      renderHotspotList();
      updateStats();
      await persistHotspotsNow();
      closeHotspotModal();

      if (state.map) {
        panTo([lat, lon], Math.max(state.map.getZoom(), 17));
        // Open popup for the newly added marker
        state.hotspotLayer.eachLayer((layer) => {
          const ll = layer.getLatLng && layer.getLatLng();
          if (ll && Math.abs(ll.lat - lat) < 1e-7 && Math.abs(ll.lng - lon) < 1e-7) {
            layer.openPopup();
          }
        });
      }

      showToast(photoDataUrl ? 'Wood hotspot saved with photo.' : 'Wood hotspot saved.');
    } catch (e) {
      console.error('Failed to add hotspot', e);
      showToast('Could not save hotspot.', 'error');
    } finally {
      _savingHotspot = false;
      if (btn) btn.disabled = false;
      setStatus(state.recording ? 'Recording' : 'Paused', state.recording ? 'recording' : 'paused');
    }
  }

  function focusHotspot(id) {
    const h = state.hotspots.find(x => x.id === id);
    if (!h || !state.map) return;
    state.following = false;
    syncFollowButton();
    panTo([h.lat, h.lon], Math.max(state.map.getZoom(), 17));
    state.hotspotLayer.eachLayer((layer) => {
      const ll = layer.getLatLng && layer.getLatLng();
      if (ll && Math.abs(ll.lat - h.lat) < 1e-7 && Math.abs(ll.lng - h.lon) < 1e-7) {
        layer.openPopup();
      }
    });
    closeMenu();
  }

  function deleteHotspot(id) {
    const h = state.hotspots.find(x => x.id === id);
    if (!h) return;
    const ok = confirm('Delete this wood hotspot?\n\n' + (h.note || 'Wood hotspot'));
    if (!ok) return;
    state.hotspots = state.hotspots.filter(x => x.id !== id);
    renderHotspots();
    renderHotspotList();
    updateStats();
    persistHotspotsNow();
    showToast('Hotspot deleted.');
  }

  // -------------------- Menu --------------------
  function openMenu() {
    $('menuPanel').classList.add('open');
    $('menuBackdrop').classList.add('open');
    $('menuPanel').setAttribute('aria-hidden', 'false');
    $('btnMenu').setAttribute('aria-expanded', 'true');
  }
  function closeMenu() {
    $('menuPanel').classList.remove('open');
    $('menuBackdrop').classList.remove('open');
    $('menuPanel').setAttribute('aria-hidden', 'true');
    $('btnMenu').setAttribute('aria-expanded', 'false');
  }
  function toggleMenu() {
    if ($('menuPanel').classList.contains('open')) closeMenu(); else openMenu();
  }

  // -------------------- Export / Import --------------------
  function exportGeoJSON() {
    if (state.points.length === 0 && state.hotspots.length === 0) { showToast('Nothing to export yet.'); return; }
    const features = [];

    // One LineString per segment for clean geometry
    state.segments.forEach((seg, i) => {
      if (seg.length < 2) return;
      features.push({
        type: 'Feature',
        properties: {
          kind: 'trail-segment',
          segment: i + 1,
          points: seg.length
        },
        geometry: {
          type: 'LineString',
          coordinates: seg.map(p => [p.lon, p.lat])
        }
      });
    });

    // Wood hotspots
    state.hotspots.forEach((h) => {
      features.push({
        type: 'Feature',
        properties: {
          kind: 'wood-hotspot',
          id: h.id,
          name: h.note || 'Wood hotspot',
          note: h.note || '',
          time: h.t || null,
          photoDataUrl: h.photoDataUrl || null
        },
        geometry: {
          type: 'Point',
          coordinates: [h.lon, h.lat]
        }
      });
    });

    // Include metadata
    features.push({
      type: 'Feature',
      properties: {
        kind: 'trail-metadata',
        name: 'WoodMapper trail',
        exportedAt: nowIso(),
        totalPoints: state.points.length,
        totalDistanceM: Math.round(state.totalDistanceM),
        totalHotspots: state.hotspots.length
      },
      geometry: {
        type: 'MultiPoint',
        coordinates: state.points.map(p => [p.lon, p.lat])
      }
    });

    const fc = {
      type: 'FeatureCollection',
      name: 'WoodMapper Trail',
      features
    };

    const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
    downloadBlob('woodmapper-trail-' + dateStamp() + '.geojson', blob);
    showToast('GeoJSON exported.');
  }

  function exportGPX() {
    if (state.points.length === 0 && state.hotspots.length === 0) { showToast('Nothing to export yet.'); return; }
    const name = 'WoodMapper trail ' + dateStamp();
    let gpx = '<?xml version="1.0" encoding="UTF-8"?>\n';
    gpx += '<gpx version="1.1" creator="WoodMapper" xmlns="http://www.topografix.com/GPX/1/1" ';
    gpx += 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ';
    gpx += 'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">\n';
    gpx += '  <metadata>\n';
    gpx += '    <name>' + escapeXml(name) + '</name>\n';
    gpx += '    <time>' + escapeXml(nowIso()) + '</time>\n';
    gpx += '  </metadata>\n';

    // Hotspots as waypoints
    state.hotspots.forEach((h) => {
      gpx += '  <wpt lat="' + Number(h.lat).toFixed(7) + '" lon="' + Number(h.lon).toFixed(7) + '">';
      gpx += '<name>' + escapeXml(h.note || 'Wood hotspot') + '</name>';
      if (h.t) gpx += '<time>' + escapeXml(h.t) + '</time>';
      gpx += '<desc>' + escapeXml(h.note || 'Wood hotspot') + '</desc>';
      gpx += '<sym>Wood</sym></wpt>\n';
    });

    gpx += '  <trk>\n';
    gpx += '    <name>' + escapeXml(name) + '</name>\n';

    state.segments.forEach((seg) => {
      if (seg.length === 0) return;
      gpx += '    <trkseg>\n';
      seg.forEach((p) => {
        gpx += '      <trkpt lat="' + p.lat.toFixed(7) + '" lon="' + p.lon.toFixed(7) + '">';
        if (p.t) gpx += '<time>' + escapeXml(p.t) + '</time>';
        gpx += '</trkpt>\n';
      });
      gpx += '    </trkseg>\n';
    });

    gpx += '  </trk>\n';
    gpx += '</gpx>\n';

    const blob = new Blob([gpx], { type: 'application/gpx+xml' });
    downloadBlob('woodmapper-trail-' + dateStamp() + '.gpx', blob);
    showToast('GPX exported.');
  }

  function dateStamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
  }

  function handleImportFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => showToast('Could not read the file.', 'error');
    reader.onload = () => {
      try {
        const text = String(reader.result || '');
        const name = (file.name || '').toLowerCase();
        let imported = [];
        let importedHotspots = [];
        if (name.endsWith('.gpx') || text.indexOf('<gpx') !== -1) {
          imported = parseGpx(text);
          importedHotspots = parseGpxHotspots(text);
        } else {
          const parsed = parseGeoJsonWithHotspots(text);
          imported = parsed.points;
          importedHotspots = parsed.hotspots;
        }
        if (imported.length === 0 && importedHotspots.length === 0) {
          showToast('No track points or hotspots found in that file.', 'error');
          return;
        }
        if (imported.length > 0) {
          mergeImportedPoints(imported);
          renderTrail();
          scheduleSave();
          fitToTrail();
        }
        if (importedHotspots.length > 0) {
          mergeImportedHotspots(importedHotspots);
          renderHotspots();
          renderHotspotList();
          persistHotspotsNow();
        }
        updateStats();
        const parts = [];
        if (imported.length) parts.push(imported.length + ' points');
        if (importedHotspots.length) parts.push(importedHotspots.length + ' hotspots');
        showToast('Imported ' + parts.join(' and ') + '.');
      } catch (e) {
        console.error('Import failed', e);
        showToast('Could not import that file.', 'error');
      } finally {
        $('importFile').value = '';
      }
    };
    reader.readAsText(file);
  }

  function parseGpx(text) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'application/xml');
    const err = doc.querySelector('parsererror');
    if (err) throw new Error('Invalid GPX XML');

    const points = [];
    // Prefer track segments to preserve breaks
    const segments = Array.from(doc.getElementsByTagName('trkseg'));
    if (segments.length > 0) {
      segments.forEach((seg, segIndex) => {
        const pts = Array.from(seg.getElementsByTagName('trkpt'));
        pts.forEach((pt, i) => {
          const lat = parseFloat(pt.getAttribute('lat'));
          const lon = parseFloat(pt.getAttribute('lon'));
          if (!isFinite(lat) || !isFinite(lon)) return;
          const timeEl = pt.getElementsByTagName('time')[0];
          const t = timeEl ? timeEl.textContent.trim() : null;
          points.push({ lat, lon, t: t || null, acc: null, _segBreak: i === 0 && segIndex > 0 });
        });
      });
    } else {
      // Fallback: rtept or any trkpt
      const pts = Array.from(doc.getElementsByTagName('trkpt'));
      const src = pts.length > 0 ? pts : Array.from(doc.getElementsByTagName('rtept'));
      src.forEach((pt) => {
        const lat = parseFloat(pt.getAttribute('lat'));
        const lon = parseFloat(pt.getAttribute('lon'));
        if (!isFinite(lat) || !isFinite(lon)) return;
        const timeEl = pt.getElementsByTagName('time')[0];
        const t = timeEl ? timeEl.textContent.trim() : null;
        points.push({ lat, lon, t: t || null, acc: null });
      });
    }
    return normalizeImported(points);
  }

  function parseGpxHotspots(text) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'application/xml');
    const err = doc.querySelector('parsererror');
    if (err) return [];
    const out = [];
    const wpts = Array.from(doc.getElementsByTagName('wpt'));
    wpts.forEach((pt) => {
      const lat = parseFloat(pt.getAttribute('lat'));
      const lon = parseFloat(pt.getAttribute('lon'));
      if (!isFinite(lat) || !isFinite(lon)) return;
      const nameEl = pt.getElementsByTagName('name')[0];
      const descEl = pt.getElementsByTagName('desc')[0];
      const timeEl = pt.getElementsByTagName('time')[0];
      const note = (nameEl && nameEl.textContent.trim()) || (descEl && descEl.textContent.trim()) || 'Wood hotspot';
      const t = timeEl ? timeEl.textContent.trim() : null;
      out.push(normalizeHotspot({ lat, lon, t, note }));
    });
    return out;
  }

  function mergeImportedHotspots(imported) {
    const seen = new Set(state.hotspots.map(h => h.id));
    imported.forEach((h) => {
      const n = normalizeHotspot(h);
      const key = n.id;
      // Also skip near-duplicates by location+note+time to avoid repeated imports.
      const dup = state.hotspots.some(x =>
        Math.abs(x.lat - n.lat) < 0.00005 &&
        Math.abs(x.lon - n.lon) < 0.00005 &&
        (x.note || '') === (n.note || '') &&
        (x.t || '') === (n.t || '')
      );
      if (dup) return;
      if (seen.has(key)) n.id = uid();
      seen.add(n.id);
      state.hotspots.push(n);
    });
  }

  function parseGeoJson(text) {
    return parseGeoJsonWithHotspots(text).points;
  }

  function parseGeoJsonWithHotspots(text) {
    const obj = JSON.parse(text);
    const points = [];
    const hotspots = [];

    function pushCoord(coord, t, acc) {
      if (!Array.isArray(coord) || coord.length < 2) return;
      const lon = Number(coord[0]);
      const lat = Number(coord[1]);
      if (!isFinite(lat) || !isFinite(lon)) return;
      points.push({ lat, lon, t: t || null, acc: isFinite(acc) ? acc : null });
    }

    function pushHotspot(coord, props) {
      if (!Array.isArray(coord) || coord.length < 2) return;
      const lon = Number(coord[0]);
      const lat = Number(coord[1]);
      if (!isFinite(lat) || !isFinite(lon)) return;
      hotspots.push(normalizeHotspot({
        id: props && props.id,
        lat, lon,
        t: (props && (props.time || props.t)) || null,
        note: (props && (props.note || props.name || props.title)) || 'Wood hotspot',
        photoDataUrl: (props && (props.photoDataUrl || props.photo)) || null
      }));
    }

    function handleGeometry(geom, props, startNewSegment) {
      if (!geom) return;
      const type = geom.type;
      const p = props || {};
      if (type === 'LineString') {
        if (startNewSegment && points.length > 0) points[points.length - 1]._segBreakAfter = true;
        const coords = geom.coordinates || [];
        coords.forEach((c, i) => {
          pushCoord(c);
          if (i === 0 && points.length > 0 && startNewSegment) points[points.length - 1]._segBreak = true;
        });
        if (points.length > 0) points[points.length - 1]._segBreakAfter = true;
      } else if (type === 'MultiLineString') {
        (geom.coordinates || []).forEach((line) => {
          line.forEach((c, i) => {
            pushCoord(c);
            if (i === 0 && points.length > 0) points[points.length - 1]._segBreak = true;
          });
          if (points.length > 0) points[points.length - 1]._segBreakAfter = true;
        });
      } else if (type === 'Point') {
        if (p.kind === 'wood-hotspot' || p.hotspot === true || p.type === 'wood-hotspot') {
          pushHotspot(geom.coordinates, p);
        } else {
          // Generic point: treat as hotspot if it has a note/name and isn't metadata-like.
          if (p.note || p.name || p.title) pushHotspot(geom.coordinates, p);
        }
      } else if (type === 'MultiPoint') {
        // MultiPoint is used for trail metadata in our exports; ignore as trail points unless no line data exists.
        // We'll handle fallback below.
      } else if (type === 'GeometryCollection') {
        (geom.geometries || []).forEach(g => handleGeometry(g, p, true));
      }
    }

    if (obj.type === 'FeatureCollection') {
      (obj.features || []).forEach((f) => {
        if (!f) return;
        const props = f.properties || {};
        // Skip metadata-only features that carry points as geometry but aren't the trail we want to double-import.
        if (props.kind === 'trail-metadata' && f.geometry && f.geometry.type === 'MultiPoint') return;
        handleGeometry(f.geometry, props, true);
      });
    } else if (obj.type === 'Feature') {
      handleGeometry(obj.geometry, obj.properties || {}, true);
    } else if (obj.type) {
      handleGeometry(obj, null, true);
    }

    // If we got nothing from LineStrings (e.g. only metadata multipoint), try accepting multipoint as trail points
    if (points.length === 0 && obj.type === 'FeatureCollection') {
      (obj.features || []).forEach((f) => {
        if (f && f.geometry && f.geometry.type === 'MultiPoint') {
          (f.geometry.coordinates || []).forEach(c => {
            if (!Array.isArray(c) || c.length < 2) return;
            const lon = Number(c[0]); const lat = Number(c[1]);
            if (!isFinite(lat) || !isFinite(lon)) return;
            points.push({ lat, lon, t: null, acc: null });
          });
        }
      });
    }

    return { points: normalizeImported(points), hotspots };
  }

  function normalizeImported(points) {
    // Clean and apply segment breaks
    const cleaned = [];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!isValidPoint(p)) continue;
      cleaned.push({
        lat: Number(p.lat),
        lon: Number(p.lon),
        t: p.t || null,
        acc: isFinite(p.acc) ? Number(p.acc) : null,
        _segBreak: !!p._segBreak,
      });
    }
    return cleaned;
  }

  function mergeImportedPoints(imported) {
    // Add imported points into the trail. Respect explicit segment breaks.
    // Also split on jumps to be safe.
    let currentSeg = state.segments.length > 0 ? state.segments[state.segments.length - 1] : null;
    if (!currentSeg) { currentSeg = []; state.segments.push(currentSeg); }

    // Start a new segment for the import block to avoid linking to existing trail
    if (currentSeg.length > 0) {
      currentSeg = [];
      state.segments.push(currentSeg);
    }

    for (let i = 0; i < imported.length; i++) {
      const p = imported[i];
      if (p._segBreak && currentSeg.length > 0) {
        currentSeg = [];
        state.segments.push(currentSeg);
      }
      const last = currentSeg.length > 0 ? currentSeg[currentSeg.length - 1] : getLastPointFromSegmentsExceptCurrent();
      if (last) {
        const d = haversineM(last, p);
        if (d < 1) continue; // skip exact/near duplicates
        const isJump = d > MAX_JUMP_M;
        if (isJump && currentSeg.length > 0) {
          currentSeg = [];
          state.segments.push(currentSeg);
        } else if (currentSeg.length > 0) {
          state.totalDistanceM += d;
        }
      }
      const clean = { lat: p.lat, lon: p.lon, t: p.t || null, acc: p.acc };
      currentSeg.push(clean);
      state.points.push(clean);
    }

    // Remove any empty segments
    state.segments = state.segments.filter(s => s.length > 0);
    // Recompute distance cleanly
    rebuildSegmentsFromPoints();
  }

  function getLastPointFromSegmentsExceptCurrent() {
    for (let i = state.segments.length - 2; i >= 0; i--) {
      const seg = state.segments[i];
      if (seg && seg.length > 0) return seg[seg.length - 1];
    }
    return null;
  }

  function fitToTrail() {
    if (!state.map) return;
    const all = [];
    state.segments.forEach(seg => seg.forEach(p => all.push([p.lat, p.lon])));
    if (all.length === 0) return;
    if (all.length === 1) {
      panTo(all[0], 17);
      return;
    }
    const bounds = L.latLngBounds(all);
    state.following = false;
    syncFollowButton();
    state.map.fitBounds(bounds.pad(0.15));
  }

  function clearTrail() {
    if (state.points.length === 0 && state.hotspots.length === 0) {
      showToast('Trail is already empty.');
      return;
    }
    const ok = confirm('Clear the saved trail AND wood hotspots from this device? This cannot be undone. (Tip: export a backup first.)');
    if (!ok) return;
    state.points = [];
    state.segments = [];
    state.totalDistanceM = 0;
    state.hotspots = [];
    state.lastSavedJson = '';
    renderTrail();
    renderHotspots();
    renderHotspotList();
    updateStats();
    flushSave();
    persistHotspotsNow();
    showToast('Trail and hotspots cleared.');
  }

  // -------------------- Settings --------------------
  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      if (typeof s.recording === 'boolean') state.recording = s.recording;
      if (typeof s.following === 'boolean') state.following = s.following;
      if (typeof s.trailWindow === 'string' && Object.prototype.hasOwnProperty.call(TRAIL_WINDOWS, s.trailWindow)) {
        state.trailWindow = s.trailWindow;
      }
    } catch (e) { /* ignore */ }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        recording: state.recording,
        following: state.following,
        trailWindow: state.trailWindow
      }));
    } catch (e) { /* ignore */ }
  }

  // -------------------- Service worker --------------------
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Only register when served over http(s) (not file://)
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      // still attempt for http on LAN
    }
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./service-worker.js').catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
    });
  }

  function handleHotspotPhotoButton() {
    const input = $('hotspotPhotoInput');
    if (input) input.click();
    else showToast('Photo input not found.', 'error');
  }
  function handleHotspotPhotoRemove() {
    state.pendingHotspotPhotoDataUrl = null;
    const input = $('hotspotPhotoInput');
    const preview = $('hotspotPhotoPreview');
    const wrap = $('hotspotPhotoPreviewWrap');
    const removeBtn = $('btnHotspotPhotoRemove');
    if (input) input.value = '';
    if (preview) preview.src = '';
    if (wrap) wrap.style.display = 'none';
    if (removeBtn) removeBtn.style.display = 'none';
  }

  // Expose for inline/debug fallbacks
  window.__wmAddHotspot = addWoodHotspot;
  window.__wmOpenHotspotModal = openHotspotModal;
  window.__wmCloseHotspotModal = closeHotspotModal;
  window.__wmSaveHotspot = saveHotspotFromModal;
  window.__wmHotspotPhoto = handleHotspotPhotoButton;
  window.__wmHotspotPhotoRemove = handleHotspotPhotoRemove;
  window.__wmVersion = APP_VERSION;

  // -------------------- Wiring --------------------
  function bindUI() {
    const on = (id, evt, fn) => { const el = $(id); if (el) el.addEventListener(evt, fn); };

    // Fallback delegated handler in case direct listeners don't fire on some mobile browsers.
    document.addEventListener('click', (e) => {
      const t = e.target && e.target.closest ? e.target.closest('#btnAddHotspotTop,#btnAddHotspot,#btnAddHotspotMenu') : null;
      if (!t) return;
      if (t.__wmHandled) return;
      t.__wmHandled = true;
      setTimeout(() => { t.__wmHandled = false; }, 500);
      e.preventDefault();
      addWoodHotspot();
    }, true);

    on('btnLocate', 'click', () => {
      state.following = true;
      syncFollowButton();
      locateOnce();
    });

    on('btnFollow', 'click', toggleFollow);
    on('btnRecord', 'click', () => { toggleRecording(); saveSettings(); });
    on('btnAddHotspot', 'click', addWoodHotspot);
    on('btnAddHotspotTop', 'click', addWoodHotspot);
    on('btnAddHotspotMenu', 'click', () => { closeMenu(); addWoodHotspot(); });
    console.info('[WoodMapper] UI bound', { hasTop: !!$('btnAddHotspotTop'), hasFab: !!$('btnAddHotspot'), hasModal: !!$('hotspotModal') });

    on('trailWindow', 'change', (e) => {
      const val = e.target.value;
      state.trailWindow = Object.prototype.hasOwnProperty.call(TRAIL_WINDOWS, val) ? val : 'all';
      saveSettings();
      renderTrail();
      showToast(state.trailWindow === 'all' ? 'Showing all trail history' : 'Showing last ' + TRAIL_WINDOWS[state.trailWindow] + ' days');
    });

    on('btnMenu', 'click', toggleMenu);
    on('btnMenuClose', 'click', closeMenu);
    on('menuBackdrop', 'click', closeMenu);

    on('btnExportGpx', 'click', exportGPX);
    on('btnExportJson', 'click', exportGeoJSON);
    on('btnImport', 'click', () => { const el = $('importFile'); if (el) el.click(); });
    on('importFile', 'change', (e) => {
      const file = e.target.files && e.target.files[0];
      handleImportFile(file);
    });
    on('btnClear', 'click', clearTrail);

    // Hotspot modal (guarded so stale/partial deployments don't break the whole UI)
    const hotspotCancel = $('btnHotspotCancel');
    const hotspotCancelX = $('btnHotspotCancelX');
    const hotspotSave = $('btnHotspotSave');
    const hotspotPhotoBtn = $('btnHotspotPhoto');
    const hotspotPhotoInput = $('hotspotPhotoInput');
    const hotspotPhotoRemove = $('btnHotspotPhotoRemove');
    const hotspotModal = $('hotspotModal');
    if (hotspotCancel) hotspotCancel.addEventListener('click', (e) => { e.preventDefault(); closeHotspotModal(); });
    if (hotspotCancelX) hotspotCancelX.addEventListener('click', (e) => { e.preventDefault(); closeHotspotModal(); });
    if (hotspotSave) hotspotSave.addEventListener('click', (e) => { e.preventDefault(); saveHotspotFromModal(); });
    if (hotspotPhotoBtn) hotspotPhotoBtn.addEventListener('click', (e) => { e.preventDefault(); handleHotspotPhotoButton(); });
    if (hotspotPhotoInput) hotspotPhotoInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      handleHotspotPhotoSelected(file);
      // Allow selecting the same file again later
      e.target.value = '';
    });
    if (hotspotPhotoRemove) hotspotPhotoRemove.addEventListener('click', (e) => { e.preventDefault(); handleHotspotPhotoRemove(); });
    if (hotspotModal) hotspotModal.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeHotspotModal();
    });

    // Delegated fallback for modal buttons (covers cases where direct listeners fail on mobile).
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('#btnHotspotCancel,#btnHotspotCancelX,#btnHotspotSave,#btnHotspotPhoto,#btnHotspotPhotoRemove') : null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        if (btn.id === 'btnHotspotCancel' || btn.id === 'btnHotspotCancelX') return closeHotspotModal();
        if (btn.id === 'btnHotspotSave') return saveHotspotFromModal();
        if (btn.id === 'btnHotspotPhoto') return handleHotspotPhotoButton();
        if (btn.id === 'btnHotspotPhotoRemove') return handleHotspotPhotoRemove();
      } catch (err) {
        console.error('Hotspot button handler failed', err);
        showToast('Hotspot action failed.', 'error');
      }
    }, true);

    $('hotspotList').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const action = btn.getAttribute('data-action');
      if (!id) return;
      if (action === 'goto') focusHotspot(id);
      if (action === 'delete') deleteHotspot(id);
    });

    // Close menu/modal on Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeHotspotModal();
        closeMenu();
      }
    });

    // Persist when app goes to background
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushSave();
        persistHotspotsNow();
      } else if (document.visibilityState === 'visible') {
        // Re-acquire wake lock if needed (Android releases it when tab/app is hidden)
        syncWakeLock();
      }
    });
    window.addEventListener('pagehide', () => { flushSave(); persistHotspotsNow(); });
    window.addEventListener('beforeunload', () => { flushSave(); persistHotspotsNow(); });
  }

  async function init() {
    loadSettings();
    closeHotspotModal();
    try {
      bindUI();
    } catch (e) {
      console.error('UI binding failed', e);
      showToast('Some controls failed to load. Refresh the page.', 'error');
    }
    syncRecordButton();
    syncFollowButton();
    const trailWindowSelect = $('trailWindow');
    if (trailWindowSelect) trailWindowSelect.value = state.trailWindow;
    updateStats();

    state.db = await openDb();
    await loadTrail();
    await loadHotspots();
    updateStats();

    initMap();

    // Prevent map drag/tap from stealing interactions from HUD controls (e.g. timespan dropdown).
    const hudEl = document.querySelector('.hud');
    if (hudEl && typeof L !== 'undefined' && L && L.DomEvent) {
      L.DomEvent.disableClickPropagation(hudEl);
      L.DomEvent.disableScrollPropagation(hudEl);
    }
    // Also prevent map from stealing taps on floating action buttons.
    const fabStack = document.querySelector('.fab-stack');
    if (fabStack && typeof L !== 'undefined' && L && L.DomEvent) {
      L.DomEvent.disableClickPropagation(fabStack);
      L.DomEvent.disableScrollPropagation(fabStack);
    }
    // Also protect the menu panel/backdrop controls on mobile.
    const menuPanel = document.querySelector('.menu-panel');
    if (menuPanel && typeof L !== 'undefined' && L && L.DomEvent) {
      L.DomEvent.disableClickPropagation(menuPanel);
      L.DomEvent.disableScrollPropagation(menuPanel);
    }

    renderTrail();
    renderHotspots();
    renderHotspotList();

    // If we have a trail, show it; otherwise try to locate
    if (state.points.length > 0) {
      fitToTrail();
      // Respect saved preference: if following is on, the next GPS fix will recenter.
      setStatus(state.recording ? 'Recording' : 'Paused', state.recording ? 'recording' : 'paused');
    } else {
      // No trail yet: center on user
      locateOnce();
    }

    // Start GPS watch (we show position even when paused)
    startWatching();
    await syncWakeLock();

    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
