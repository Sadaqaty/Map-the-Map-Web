// Map the Map — keyless Esri basemap + off-main-thread clustering for 200k+ pins.
//
// Performance notes:
//   * The Supercluster index is built and queried inside a Web Worker. Indexing ~200k
//     points is a several-hundred-millisecond job; doing it on the main thread is what
//     made pan/zoom stutter. Keeping the index in the worker also means a background
//     refresh never blocks the map — the old index keeps answering until the new one
//     is ready, then swaps in atomically.
//   * The canvas is redrawn inside requestAnimationFrame on every map move (not just
//     moveend), so clusters track the viewport continuously instead of freezing and
//     snapping. Device pixel ratio is honoured so pins stay sharp on retina screens.
//   * Hit-testing reads screen coordinates cached during the last paint instead of
//     re-projecting every cluster on every mousemove.
//   * Pins travel as one Float32Array, so a 200k-pin payload costs a couple of
//     milliseconds to hand over instead of hundreds of object allocations.
//   * A cheap `?meta=1` poll decides whether a full read is even needed.

(function () {
  'use strict';

  var METRICS_URL = '/api/metrics';
  var SUPERCLUSTER_SRC = 'https://unpkg.com/supercluster@8.0.1/dist/supercluster.min.js';

  var META_POLL_MS = 30000;
  // The payload is edge-cached for 60s, so asking more often than this can only ever
  // re-download identical bytes.
  var MIN_FULL_REFRESH_MS = 60000;
  // Safety net for changes the max-id poll cannot see (updates/deletes).
  var MAX_FULL_REFRESH_MS = 10 * 60 * 1000;

  var CLUSTER_RADIUS = 45;
  var CLUSTER_MAX_ZOOM = 16;

  var map = null;
  var canvasLayer = null;
  var categoryLookup = [];

  // Pin travel buffer (into the worker):    [lng, lat, catId] * n  — GeoJSON order.
  // Cluster result buffer (out of worker):  [lng, lat, isCluster, pointCount,
  //                                          clusterId, catId] * n.
  var clusters = new Float32Array(0);
  var clusterCount = 0;
  var screenX = new Float32Array(0);
  var screenY = new Float32Array(0);
  var screenReady = false;

  var worker = null;
  var workerState = 'pending'; // 'pending' | 'ready' | 'failed'
  var queuedLoad = null;
  var lastPinData = null;
  var fallbackIndex = null;

  var queryInFlight = false;
  var queryPending = false;
  var queryToken = 0;
  var expandPending = null;
  var renderHandle = 0;

  var stagedMaxId = null;
  var lastMaxId = null;
  var lastFullAt = 0;
  var fullInFlight = false;
  var hasIndexedOnce = false;

  /* ---------------------------------------------------------------------- */
  /* Cluster worker                                                          */
  /* ---------------------------------------------------------------------- */

  function buildWorkerSource() {
    return (
      '(function () {\n' +
      '  var index = null;\n' +
      '  try { importScripts(' + JSON.stringify(SUPERCLUSTER_SRC) + '); } catch (e) {}\n' +
      "  if (typeof Supercluster === 'undefined') {\n" +
      "    self.postMessage({ type: 'init-error', message: 'Supercluster failed to load' });\n" +
      '    return;\n' +
      '  }\n' +
      "  self.postMessage({ type: 'ready' });\n" +
      '  self.onmessage = function (e) {\n' +
      '    var m = e.data;\n' +
      "    if (m.type === 'load') {\n" +
      '      var d = m.data, n = m.count, pts = new Array(n);\n' +
      '      for (var i = 0; i < n; i++) {\n' +
      '        pts[i] = { type: \'Feature\', properties: { catId: d[i * 3 + 2] },\n' +
      '                   geometry: { type: \'Point\', coordinates: [d[i * 3], d[i * 3 + 1]] } };\n' +
      '      }\n' +
      '      var idx = new Supercluster({ radius: ' + CLUSTER_RADIUS + ', maxZoom: ' + CLUSTER_MAX_ZOOM + ' });\n' +
      '      idx.load(pts);\n' +
      '      index = idx;\n' +
      "      self.postMessage({ type: 'loaded', token: m.token, count: n });\n" +
      '      return;\n' +
      '    }\n' +
      "    if (m.type === 'query') {\n" +
      '      if (!index) {\n' +
      "        self.postMessage({ type: 'clusters', token: m.token, data: new Float32Array(0), length: 0 });\n" +
      '        return;\n' +
      '      }\n' +
      '      var cs = index.getClusters(m.bbox, m.zoom);\n' +
      '      var out = new Float32Array(cs.length * 6);\n' +
      '      for (var j = 0; j < cs.length; j++) {\n' +
      '        var c = cs[j], p = c.properties || {}, o = j * 6;\n' +
      '        out[o] = c.geometry.coordinates[0];\n' +
      '        out[o + 1] = c.geometry.coordinates[1];\n' +
      '        out[o + 2] = p.cluster ? 1 : 0;\n' +
      '        out[o + 3] = p.point_count || 0;\n' +
      '        out[o + 4] = p.cluster_id || 0;\n' +
      '        out[o + 5] = p.catId || 0;\n' +
      '      }\n' +
      "      self.postMessage({ type: 'clusters', token: m.token, data: out, length: cs.length }, [out.buffer]);\n" +
      '      return;\n' +
      '    }\n' +
      "    if (m.type === 'expand') {\n" +
      '      var z = 18;\n' +
      '      if (index) { try { z = Math.min(index.getClusterExpansionZoom(m.clusterId), 18); } catch (err) {} }\n' +
      "      self.postMessage({ type: 'expand', token: m.token, zoom: z });\n" +
      '      return;\n' +
      '    }\n' +
      '  };\n' +
      '})();\n'
    );
  }

  function initWorker() {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined') {
      workerState = 'failed';
      return;
    }
    try {
      var url = URL.createObjectURL(new Blob([buildWorkerSource()], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onmessage = onWorkerMessage;
      worker.onerror = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        failWorker('worker script error');
      };
    } catch (err) {
      failWorker(String(err));
    }
  }

  function failWorker(reason) {
    console.warn('Cluster worker unavailable, falling back to main thread:', reason);
    workerState = 'failed';
    // A query may have been outstanding when it died; without this the in-flight flag
    // would stay set and pumpQuery() would refuse to ever run again.
    queryInFlight = false;
    expandPending = null;
    if (worker) {
      try { worker.terminate(); } catch (e) { /* ignore */ }
      worker = null;
    }

    if (queuedLoad) {
      flushQueuedLoad();
      return;
    }
    // Worker died after a successful load: rebuild from the copy the main thread kept,
    // so background refreshes keep working instead of silently freezing on stale data.
    if (lastPinData && !fallbackIndex && hasIndexedOnce) {
      buildFallback(lastPinData, lastPinData.length / 3);
    }
  }

  function onWorkerMessage(e) {
    var m = e.data;
    if (!m) return;

    switch (m.type) {
      case 'ready':
        workerState = 'ready';
        flushQueuedLoad();
        break;

      case 'init-error':
        failWorker(m.message);
        break;

      case 'loaded':
        onIndexReady();
        break;

      case 'clusters':
        queryInFlight = false;
        clusters = m.data || new Float32Array(0);
        clusterCount = m.length || 0;
        screenReady = false;
        scheduleRender();
        // A move may have landed while this query was in flight — refresh again.
        pumpQuery();
        break;

      case 'expand':
        if (expandPending && map) {
          map.setView([expandPending.lat, expandPending.lng], m.zoom);
        }
        expandPending = null;
        break;

      default:
        break;
    }
  }

  function flushQueuedLoad() {
    if (!queuedLoad) return;
    var job = queuedLoad;
    queuedLoad = null;
    if (workerState === 'ready') sendLoad(job.data, job.count);
    else buildFallback(job.data, job.count);
  }

  function sendLoad(data, count) {
    showInitialLoading('Indexing ' + count.toLocaleString() + ' pins…');
    // Not transferred: the main thread keeps a copy so a worker failure can rebuild.
    worker.postMessage({ type: 'load', token: Date.now(), data: data, count: count });
  }

  function buildFallback(data, count) {
    if (typeof Supercluster === 'undefined') {
      showError('The clustering library failed to load. Refresh to retry.');
      fullInFlight = false;
      return;
    }
    showInitialLoading('Indexing ' + count.toLocaleString() + ' pins…');
    var pts = new Array(count);
    for (var i = 0; i < count; i++) {
      pts[i] = {
        type: 'Feature',
        properties: { catId: data[i * 3 + 2] },
        geometry: { type: 'Point', coordinates: [data[i * 3], data[i * 3 + 1]] },
      };
    }
    var idx = new Supercluster({ radius: CLUSTER_RADIUS, maxZoom: CLUSTER_MAX_ZOOM });
    idx.load(pts);
    fallbackIndex = idx;
    onIndexReady();
  }

  function onIndexReady() {
    lastMaxId = stagedMaxId;
    lastFullAt = Date.now();
    fullInFlight = false;
    hasIndexedOnce = true;
    hideLoading();
    scheduleQuery();
    scheduleRender();
  }

  /* ---------------------------------------------------------------------- */
  /* Cluster queries                                                        */
  /* ---------------------------------------------------------------------- */

  function scheduleQuery() {
    queryPending = true;
    pumpQuery();
  }

  function pumpQuery() {
    if (!queryPending || queryInFlight || !map) return;
    queryPending = false;

    var b = map.getBounds();
    var bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
    var zoom = Math.floor(map.getZoom());

    if (worker && workerState === 'ready') {
      queryInFlight = true;
      worker.postMessage({ type: 'query', token: ++queryToken, bbox: bbox, zoom: zoom });
    } else if (fallbackIndex) {
      applyClusterList(fallbackIndex.getClusters(bbox, zoom));
    }
  }

  function applyClusterList(list) {
    var out = new Float32Array(list.length * 6);
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      var p = c.properties || {};
      var o = i * 6;
      out[o] = c.geometry.coordinates[0];
      out[o + 1] = c.geometry.coordinates[1];
      out[o + 2] = p.cluster ? 1 : 0;
      out[o + 3] = p.point_count || 0;
      out[o + 4] = p.cluster_id || 0;
      out[o + 5] = p.catId || 0;
    }
    clusters = out;
    clusterCount = list.length;
    screenReady = false;
    scheduleRender();
  }

  function requestExpand(clusterId, lat, lng) {
    if (worker && workerState === 'ready') {
      expandPending = { lat: lat, lng: lng };
      worker.postMessage({ type: 'expand', clusterId: clusterId });
    } else if (fallbackIndex && map) {
      var z = 18;
      try { z = Math.min(fallbackIndex.getClusterExpansionZoom(clusterId), 18); } catch (e) { /* ignore */ }
      map.setView([lat, lng], z);
    }
  }

  function scheduleRender() {
    if (renderHandle) return;
    renderHandle = requestAnimationFrame(function () {
      renderHandle = 0;
      if (canvasLayer) canvasLayer.render();
    });
  }

  function clusterRadius(i) {
    var o = i * 6;
    if (clusters[o + 2] !== 1) return 7;
    var count = Math.max(clusters[o + 3], 1);
    return 16 + Math.min(Math.log10(count) * 8, 20);
  }

  /* ---------------------------------------------------------------------- */
  /* Canvas layer                                                           */
  /* ---------------------------------------------------------------------- */

  var CanvasLayer = L.Layer.extend({
    onAdd: function (m) {
      this._map = m;
      if (!this._canvas) {
        this._canvas = L.DomUtil.create('canvas', 'leaflet-canvas-layer');
        this._canvas.style.position = 'absolute';
        this._canvas.style.top = '0';
        this._canvas.style.left = '0';
        this._canvas.style.pointerEvents = 'auto';
      }
      m.getPanes().overlayPane.appendChild(this._canvas);
      m.on('move zoom resize', this._onMapChange, this);
      m.on('mousemove click', this._onPointer, this);
      this._layout();
      scheduleRender();
    },

    onRemove: function (m) {
      m.off('move zoom resize', this._onMapChange, this);
      m.off('mousemove click', this._onPointer, this);
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas);
      }
    },

    // Reposition on every move so the bitmap stays glued to the map; the backing store
    // is only reallocated when the size or pixel ratio actually changes.
    _layout: function () {
      if (!this._map || !this._canvas) return;
      var size = this._map.getSize();
      var dpr = window.devicePixelRatio || 1;
      var w = Math.max(1, Math.round(size.x * dpr));
      var h = Math.max(1, Math.round(size.y * dpr));
      if (this._canvas.width !== w || this._canvas.height !== h) {
        this._canvas.width = w;
        this._canvas.height = h;
        this._canvas.style.width = size.x + 'px';
        this._canvas.style.height = size.y + 'px';
      }
      L.DomUtil.setPosition(this._canvas, this._map.containerPointToLayerPoint([0, 0]));
    },

    _onMapChange: function () {
      this._layout();
      scheduleRender();
      scheduleQuery();
    },

    render: function () {
      if (!this._map || !this._canvas) return;
      var ctx = this._canvas.getContext('2d');
      if (!ctx) return;

      var size = this._map.getSize();
      var dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size.x, size.y);

      if (!clusterCount) {
        screenReady = false;
        return;
      }
      if (screenX.length < clusterCount) {
        screenX = new Float32Array(clusterCount);
        screenY = new Float32Array(clusterCount);
      }

      var isCluster = false;
      var count = 0;
      var radius = 0;

      for (var i = 0; i < clusterCount; i++) {
        var o = i * 6;
        var pt = this._map.latLngToContainerPoint([clusters[o + 1], clusters[o]]);
        screenX[i] = pt.x;
        screenY[i] = pt.y;

        isCluster = clusters[o + 2] === 1;
        if (isCluster) {
          count = clusters[o + 3];
          radius = 16 + Math.min(Math.log10(Math.max(count, 1)) * 8, 20);

          ctx.beginPath();
          ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(37, 99, 235, 0.9)';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#ffffff';
          ctx.stroke();

          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold ' + (count > 999 ? '11px' : '12px') + ' Inter, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(
            count >= 1000 ? (count / 1000).toFixed(1) + 'k' : String(count),
            pt.x,
            pt.y
          );
        } else {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 6, 0, Math.PI * 2);
          ctx.fillStyle = '#2563eb';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#ffffff';
          ctx.stroke();
        }
      }
      screenReady = true;
    },

    _onPointer: function (e) {
      if (!screenReady || !clusterCount || screenX.length < clusterCount) return;
      var cp = this._map.mouseEventToContainerPoint(e.originalEvent);

      var hit = -1;
      for (var i = clusterCount - 1; i >= 0; i--) {
        var dx = screenX[i] - cp.x;
        var dy = screenY[i] - cp.y;
        var r = clusterRadius(i);
        if (dx * dx + dy * dy <= r * r) {
          hit = i;
          break;
        }
      }

      this._canvas.style.cursor = hit >= 0 ? 'pointer' : '';
      if (e.type !== 'click' || hit < 0) return;

      var o = hit * 6;
      var lat = clusters[o + 1];
      var lng = clusters[o];

      if (clusters[o + 2] === 1) {
        requestExpand(clusters[o + 4], lat, lng);
        return;
      }

      var catName = categoryLookup[clusters[o + 5]] || 'Commercial Entity';
      L.popup()
        .setLatLng([lat, lng])
        .setContent(
          '<div class="popup-title">Mapped Business Node</div>' +
            '<div class="popup-tag">' + escapeHtml(catName) + '</div>'
        )
        .openOn(this._map);
    },
  });

  /* ---------------------------------------------------------------------- */
  /* Map                                                                     */
  /* ---------------------------------------------------------------------- */

  function initMap() {
    var maxWorldBounds = L.latLngBounds(L.latLng(-85, -180), L.latLng(85, 180));

    map = L.map('map', {
      zoomControl: true,
      attributionControl: false,
      minZoom: 2,
      maxZoom: 18,
      maxBounds: maxWorldBounds,
      maxBoundsViscosity: 1.0,
      preferCanvas: true,
    }).setView([20, 0], 3);

    // Esri World Imagery — free, no API key, no referrer restrictions.
    L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        minZoom: 2,
        maxZoom: 18,
        maxNativeZoom: 18,
        noWrap: true,
        bounds: maxWorldBounds,
        attribution: 'Tiles © Esri, Maxar, Earthstar Geographics',
      }
    ).addTo(map);

    // Esri's terms require visible credit, so keep the control but tuck it away.
    L.control.attribution({ position: 'bottomright', prefix: false }).addTo(map);

    canvasLayer = new CanvasLayer();
    canvasLayer.addTo(map);
  }

  /* ---------------------------------------------------------------------- */
  /* Data                                                                    */
  /* ---------------------------------------------------------------------- */

  async function loadFull(bust) {
    if (fullInFlight) return;
    fullInFlight = true;
    showInitialLoading('Loading map pins…');

    try {
      var res = await fetch(METRICS_URL, bust ? { cache: 'no-store' } : undefined);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      applyPayload(await res.json());
    } catch (err) {
      console.error('Failed to load map pins:', err);
      fullInFlight = false;
      if (!hasIndexedOnce) {
        showError('Could not load map pins. The next refresh will retry.');
      }
    }
  }

  function applyPayload(data) {
    categoryLookup = data.categories || [];
    stagedMaxId = typeof data.maxId === 'number' ? data.maxId : null;

    if (typeof data.total === 'number') setStat('stat-total', data.total);
    if (typeof data.geocoded === 'number') setStat('stat-geocoded', data.geocoded);

    var pins = data.pins || [];
    var buf = new Float32Array(pins.length * 3);
    for (var i = 0; i < pins.length; i++) {
      // The API sends [lat, lng, catId]; GeoJSON (and therefore Supercluster) wants
      // [lng, lat]. Swap the first two lanes HERE so every consumer — the worker and
      // the main-thread fallback — can read coordinates in GeoJSON order straight
      // off the buffer. Getting this backwards silently drops pins outside ±85°
      // longitude and renders the rest in the wrong place.
      buf[i * 3] = pins[i][1];
      buf[i * 3 + 1] = pins[i][0];
      buf[i * 3 + 2] = pins[i][2];
    }
    lastPinData = buf;

    if (worker && workerState === 'ready') {
      sendLoad(buf, pins.length);
    } else if (worker && workerState === 'pending') {
      queuedLoad = { data: buf, count: pins.length };
      showInitialLoading('Loading map pins…');
    } else {
      buildFallback(buf, pins.length);
    }
  }

  async function checkForUpdates() {
    if (fullInFlight) return;

    var meta;
    try {
      var res = await fetch(METRICS_URL + '?meta=1', { cache: 'no-store' });
      if (!res.ok) return;
      meta = await res.json();
    } catch (err) {
      return; // transient — the next tick tries again
    }

    var changed = typeof meta.maxId === 'number' && meta.maxId !== lastMaxId;
    var elapsed = Date.now() - lastFullAt;

    if ((changed && elapsed >= MIN_FULL_REFRESH_MS) || elapsed >= MAX_FULL_REFRESH_MS) {
      loadFull(true);
    }
  }

  function setStat(id, value) {
    var el = document.getElementById(id);
    if (el) el.innerText = Number(value).toLocaleString();
  }

  /* ---------------------------------------------------------------------- */
  /* Loading overlay                                                         */
  /* ---------------------------------------------------------------------- */

  function overlay() {
    return document.getElementById('map-overlay');
  }

  function showLoading(text) {
    var el = overlay();
    if (!el) return;
    el.classList.remove('is-hidden', 'is-error');
    var label = document.getElementById('map-overlay-text');
    if (label) label.textContent = text;
  }

  // Only ever shown for the very first load. A background refresh swaps the index
  // behind a map that is already on screen, so covering it would just be a flash.
  function showInitialLoading(text) {
    if (hasIndexedOnce) return;
    showLoading(text);
  }

  function showError(text) {
    var el = overlay();
    if (!el) return;
    el.classList.remove('is-hidden');
    el.classList.add('is-error');
    var label = document.getElementById('map-overlay-text');
    if (label) label.textContent = text;
  }

  function hideLoading() {
    var el = overlay();
    if (el) el.classList.add('is-hidden');
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }

  /* ---------------------------------------------------------------------- */

  document.addEventListener('DOMContentLoaded', function () {
    initMap();
    initWorker();
    loadFull(false);
    setInterval(checkForUpdates, META_POLL_MS);
  });
})();
