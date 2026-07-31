// Map the Map - Strict Coordinates & Category API Integration
let map, markersCluster;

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
    maxBoundsViscosity: 1.0  // Rigid bounds lock to single world view
  }).setView([20, 0], 3);

  L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
    minZoom: 2,
    maxZoom: 19,
    noWrap: true,          // Prevents world map from repeating horizontally
    bounds: maxWorldBounds,
    subdomains: 'abcd'
  }).addTo(map);

  markersCluster = L.markerClusterGroup({
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    zoomToBoundsOnClick: true,
    maxClusterRadius: 40
  });

  map.addLayer(markersCluster);
}

// Fetch Metrics & Pins
async function loadMetricsAndPins() {
  try {
    let res = await fetch('/api/metrics');
    if (!res.ok) throw new Error('API status code: ' + res.status);
    
    const data = await res.json();
    updateDashboard(data);

  } catch (err) {
    console.error('Failed to load metrics from API:', err);
  }
}

function updateDashboard(data) {
  // Update DOM Metric Counter Numbers
  document.getElementById('stat-total').innerText = (data.total || 0).toLocaleString();
  document.getElementById('stat-geocoded').innerText = (data.geocoded || 0).toLocaleString();

  markersCluster.clearLayers();

  const customIcon = L.divIcon({
    className: 'custom-map-pin',
    html: `<div style="width:12px; height:12px; background:#2563eb; border:2px solid #ffffff; border-radius:50%; box-shadow:0 2px 6px rgba(37,99,235,0.4);"></div>`,
    iconSize: [12, 12]
  });

  // Render Map Pins
  if (data.pins && Array.isArray(data.pins)) {
    data.pins.forEach(pin => {
      const popupContent = `
        <div class="popup-title">Mapped Business Node</div>
        <div class="popup-tag">${escapeHtml(pin.cat || 'Commercial Entity')}</div>
      `;

      const marker = L.marker([pin.lat, pin.lng], { icon: customIcon }).bindPopup(popupContent);
      markersCluster.addLayer(marker);
    });
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[m]);
}

function startRealtimePolling() {
  setInterval(loadMetricsAndPins, 15000);
}

document.addEventListener('DOMContentLoaded', () => {
  initMap();
  loadMetricsAndPins();
  startRealtimePolling();
});
