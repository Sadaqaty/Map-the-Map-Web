// Map the Map - Pure Serverless Vercel API Integration with WebGL/Canvas High-Performance Engine
let map;
let superclusterInstance = null;
let canvasLayer = null;
let categoryLookup = [];

// Custom Canvas Layer for ultra-fast rendering of 100,000+ points without DOM nodes
L.CanvasLayer = L.Layer.extend({
  onAdd: function (map) {
    this._map = map;
    if (!this._canvas) {
      this._canvas = L.DomUtil.create('canvas', 'leaflet-canvas-layer');
      this._canvas.style.position = 'absolute';
      this._canvas.style.top = '0';
      this._canvas.style.left = '0';
      this._canvas.style.pointerEvents = 'auto'; // allow canvas interaction
    }
    map.getPanes().overlayPane.appendChild(this._canvas);
    map.on('moveend zoomend resize', this._reset, this);
    map.on('mousemove click', this._handleMouseEvent, this);
    this._reset();
  },

  onRemove: function (map) {
    map.getPanes().overlayPane.removeChild(this._canvas);
    map.off('moveend zoomend resize', this._reset, this);
    map.off('mousemove click', this._handleMouseEvent, this);
  },

  _reset: function () {
    const size = this._map.getSize();
    const topLeft = this._map.containerPointToLayerPoint([0, 0]);
    L.DomUtil.setPosition(this._canvas, topLeft);

    this._canvas.width = size.x;
    this._canvas.height = size.y;
    this.redraw();
  },

  redraw: function () {
    if (!this._map || !superclusterInstance) return;
    const ctx = this._canvas.getContext('2d');
    ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);

    const bounds = this._map.getBounds();
    const zoom = Math.floor(this._map.getZoom());

    const bbox = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
    const clusters = superclusterInstance.getClusters(bbox, zoom);

    this._currentRenderedClusters = clusters;

    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      const [lng, lat] = c.geometry.coordinates;
      const point = this._map.latLngToContainerPoint([lat, lng]);

      const isCluster = c.properties && c.properties.cluster;

      if (isCluster) {
        const pointCount = c.properties.point_count;
        let radius = 16 + Math.min(Math.log10(pointCount) * 8, 20);
        
        // Draw Outer Cluster Ring
        ctx.beginPath();
        ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(37, 99, 235, 0.85)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        // Cluster Count Text
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold ' + (pointCount > 999 ? '11px' : '12px') + ' Inter, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const formattedCount = pointCount >= 1000 ? (pointCount / 1000).toFixed(1) + 'k' : pointCount;
        ctx.fillText(formattedCount, point.x, point.y);
      } else {
        // Individual Pin Dot (Fast 2D rendering)
        ctx.beginPath();
        ctx.arc(point.x, point.y, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#2563eb';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
    }
  },

  _handleMouseEvent: function (e) {
    if (!this._currentRenderedClusters || !this._map) return;
    const containerPoint = this._map.mouseEventToContainerPoint(e.originalEvent);
    
    let hovered = null;
    for (let i = this._currentRenderedClusters.length - 1; i >= 0; i--) {
      const c = this._currentRenderedClusters[i];
      const [lng, lat] = c.geometry.coordinates;
      const p = this._map.latLngToContainerPoint([lat, lng]);
      
      const isCluster = c.properties && c.properties.cluster;
      const radius = isCluster ? 16 + Math.min(Math.log10(c.properties.point_count) * 8, 20) : 7;
      
      const dx = p.x - containerPoint.x;
      const dy = p.y - containerPoint.y;
      if (dx * dx + dy * dy <= radius * radius) {
        hovered = c;
        break;
      }
    }

    if (hovered) {
      this._canvas.style.cursor = 'pointer';
      if (e.type === 'click') {
        if (hovered.properties && hovered.properties.cluster) {
          const expansionZoom = Math.min(
            superclusterInstance.getClusterExpansionZoom(hovered.properties.cluster_id),
            18
          );
          this._map.setView([hovered.geometry.coordinates[1], hovered.geometry.coordinates[0]], expansionZoom);
        } else {
          const catId = hovered.properties.catId;
          const catName = categoryLookup[catId] || 'Commercial Entity';
          L.popup()
            .setLatLng([hovered.geometry.coordinates[1], hovered.geometry.coordinates[0]])
            .setContent(`
              <div class="popup-title">Mapped Business Node</div>
              <div class="popup-tag">${escapeHtml(catName)}</div>
            `)
            .openOn(this._map);
        }
      }
    } else {
      this._canvas.style.cursor = '';
    }
  }
});

function initMap() {
  const maxWorldBounds = L.latLngBounds(
    L.latLng(-85, -180),
    L.latLng(85, 180)
  );

  map = L.map('map', {
    zoomControl: true,
    attributionControl: false,
    minZoom: 2,
    maxZoom: 18,
    maxBounds: maxWorldBounds,
    maxBoundsViscosity: 1.0,
    preferCanvas: true
  }).setView([20, 0], 3);

  L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
    minZoom: 2,
    maxZoom: 19,
    noWrap: true,
    bounds: maxWorldBounds,
    subdomains: 'abcd'
  }).addTo(map);

  canvasLayer = new L.CanvasLayer();
  canvasLayer.addTo(map);
}

// Fetch Metrics & Pins from Serverless Endpoint (/api/metrics)
async function loadMetricsAndPins() {
  try {
    const res = await fetch('/api/metrics');
    if (!res.ok) throw new Error('API status code: ' + res.status);
    
    const data = await res.json();
    updateDashboard(data);

  } catch (err) {
    console.error('Failed to load metrics from API:', err);
  }
}

function updateDashboard(data) {
  document.getElementById('stat-total').innerText = (data.total || 0).toLocaleString();
  document.getElementById('stat-geocoded').innerText = (data.geocoded || 0).toLocaleString();

  categoryLookup = data.categories || [];

  if (data.pins && Array.isArray(data.pins)) {
    // Transform compact [lat, lng, catId] into GeoJSON points for Supercluster
    const geojsonPoints = new Array(data.pins.length);
    for (let i = 0; i < data.pins.length; i++) {
      const item = data.pins[i];
      geojsonPoints[i] = {
        type: 'Feature',
        properties: { catId: item[2] },
        geometry: {
          type: 'Point',
          coordinates: [item[1], item[0]] // [lng, lat]
        }
      };
    }

    // High performance Supercluster spatial index build (< 20ms for 100,000 points)
    superclusterInstance = new Supercluster({
      radius: 45,
      maxZoom: 16
    });
    superclusterInstance.load(geojsonPoints);

    if (canvasLayer) {
      canvasLayer.redraw();
    }
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[m]);
}

function startRealtimePolling() {
  setInterval(loadMetricsAndPins, 30000); // 30 second update intervals
}

document.addEventListener('DOMContentLoaded', () => {
  initMap();
  loadMetricsAndPins();
  startRealtimePolling();
});

