// The map: one layer per answer (numbered pins, outlines), filters, and marking a box or a point to ask about.
/* global L */
import { esc } from './render.js';

const KEEP_LAYERS = 5;
const CLUSTER_FROM = 40;   // more places than this are grouped into clusters until you zoom in

export class MapView {
  constructor(el, legendEl, hintEl, handlers) {
    this.handlers = handlers;   // { onAskPlace(number, label), onSource(pointer, label) }
    this.legendEl = legendEl;
    this.hintEl = hintEl;
    // no tile fade: with it, the see-through label tiles of the zoom the map left stayed on screen, stretched
    this.map = L.map(el, { worldCopyJump: true, zoomControl: true, fadeAnimation: false }).setView([48.6, 33.5], 5);
    // Esri's dark gray canvas: free without a key (CARTO's dark tiles now need one); labels come as a second layer
    const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas';
    L.tileLayer(`${esri}/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
      maxZoom: 16, attribution: 'Tiles &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    }).addTo(this.map);
    const labels = this.map.createPane('labels');   // place names above the answer outlines, below the pins
    labels.style.zIndex = 450;
    labels.style.pointerEvents = 'none';
    L.tileLayer(`${esri}/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 16, pane: 'labels' }).addTo(this.map);
    this.layers = [];   // newest last: { id, label, group, outlines, entries, visible }
    this.filters = { primary: true, context: true, uncertain: true };
    this.selection = null;
    this.drawing = null;
    this.renderLegend();
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.cancelDraw(); });
  }

  // --- answers on the map ----------------------------------------------------------------------------------

  showResult(result, label) {
    const places = (result.geo_locations || []).filter((g) => g.geometry?.type === 'Point');
    const outlines = L.layerGroup();
    for (const g of result.geo_locations || []) {
      if (g.shape) {
        L.geoJSON({ type: 'Feature', geometry: g.shape, properties: {} }, {
          style: { color: g.role === 'primary' ? '#f5b544' : '#60a5fa', weight: 1.5, fillOpacity: 0.06, interactive: false },
        }).addTo(outlines);
      }
    }
    const group = places.length > CLUSTER_FROM
      ? L.markerClusterGroup({
        maxClusterRadius: 42, showCoverageOnHover: false, disableClusteringAtZoom: 10, spiderfyOnMaxZoom: true,
        iconCreateFunction: (cluster) => {
          const primary = cluster.getAllChildMarkers().some((m) => m.options.role === 'primary');
          const n = cluster.getChildCount();
          const size = n < 10 ? 30 : n < 100 ? 36 : 42;
          return L.divIcon({ html: `<div class="cluster${primary ? ' has-primary' : ''}" style="width:${size}px;height:${size}px">${n}</div>`,
            className: 'pin-wrap', iconSize: [size, size] });
        },
      })
      : L.featureGroup();
    const entries = places.map((g) => ({ g, marker: this.marker(g) }));
    const layer = { id: Date.now() + Math.random(), label, group, outlines, entries, visible: true };
    for (const old of this.layers) this.setVisible(old, false);
    this.layers.push(layer);
    while (this.layers.length > KEEP_LAYERS) this.removeLayer(this.layers[0]);
    this.applyFilters(layer);
    this.setVisible(layer, true);
    this.fit(result);
    this.renderLegend();
    return layer.id;
  }

  layerOf(layerId) {
    return layerId === undefined ? this.layers.at(-1) : this.layers.find((x) => x.id === layerId);
  }

  /** Zoom to some of an answer's places (a region of a long list). */
  fitNumbers(numbers, layerId) {
    const layer = this.layerOf(layerId);
    if (!layer) return false;
    if (!layer.visible) this.setVisible(layer, true);
    const wanted = new Set(numbers.map(String));
    const markers = layer.entries.filter(({ g }) => wanted.has(String(g.number))).map((x) => x.marker);
    if (!markers.length) return false;
    this.map.fitBounds(L.featureGroup(markers).getBounds(), { padding: [40, 40], maxZoom: 10 });
    return true;
  }

  marker(g) {
    const [lon, lat] = g.geometry.coordinates;
    const primary = g.role === 'primary';
    const size = primary ? 26 : 18;
    const icon = L.divIcon({
      className: 'pin-wrap', iconSize: [size, size], iconAnchor: [size / 2, size / 2],
      html: `<span class="pin ${primary ? 'primary' : 'context'}${g.uncertain ? ' unc' : ''}" style="position:relative">${g.number}</span>`,
    });
    const m = L.marker([lat, lon], { icon, role: g.role, riseOnHover: true, zIndexOffset: primary ? 1000 : 0, title: `${g.number}. ${g.label}` });
    m.bindPopup(() => this.popup(g), { maxWidth: 300 });
    return m;
  }

  popup(g) {
    const div = document.createElement('div');
    div.innerHTML = `<h3>${esc(g.number)}. ${esc(g.label)}</h3>
      <p class="kind">${esc(g.kind || 'place')}${g.role === 'primary' ? ' · discussed in the answer' : ' · on the map for context'}</p>
      ${g.why ? `<p class="why">${esc(g.why)}</p>` : ''}
      ${g.uncertain ? `<p class="unc-note">? The point may be off: ${esc(g.uncertain)}</p>` : ''}
      <div class="pop-actions"></div>`;
    const actions = div.querySelector('.pop-actions');
    const ask = document.createElement('button');
    ask.className = 'btn primary';
    ask.textContent = 'Ask about this place';
    ask.onclick = () => { this.map.closePopup(); this.handlers.onAskPlace(g, this.layers.at(-1)?.entries.some((x) => x.g === g)); };
    actions.append(ask);
    (g.sources || []).slice(0, 3).forEach((pointer, i) => {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = `Source ${i + 1}`;
      b.onclick = () => this.handlers.onSource(pointer, g.label);
      actions.append(b);
    });
    return div;
  }

  fit(result) {
    const bbox = result.map?.bbox;
    if (Array.isArray(bbox) && bbox.length === 4) {
      const [w, s, e, n] = bbox;
      if (w === e && s === n) this.map.setView([s, w], 9);
      else this.map.fitBounds([[s, w], [n, e]], { padding: [30, 30], maxZoom: 11 });
      return;
    }
    const layer = this.layers.at(-1);
    if (layer && layer.entries.length) this.map.fitBounds(L.featureGroup(layer.entries.map((x) => x.marker)).getBounds(), { padding: [30, 30], maxZoom: 11 });
  }

  /** Find pin n of an answer (the newest by default): zoom to it and open it. */
  focusPin(n, layerId) {
    const layer = this.layerOf(layerId);
    const entry = layer?.entries.find((x) => String(x.g.number) === String(n));
    if (!entry) return false;
    if (!layer.visible) this.setVisible(layer, true);
    const open = () => {
      entry.marker.openPopup();
      entry.marker.getElement()?.querySelector('.pin')?.classList.add('flash');
      setTimeout(() => entry.marker.getElement()?.querySelector('.pin')?.classList.remove('flash'), 2200);
    };
    if (!layer.group.hasLayer(entry.marker)) { this.filters = { primary: true, context: true, uncertain: true }; this.applyFilters(layer); this.renderLegend(); }
    if (layer.group.zoomToShowLayer) layer.group.zoomToShowLayer(entry.marker, open);
    else { this.map.setView(entry.marker.getLatLng(), Math.max(this.map.getZoom(), 8)); open(); }
    return true;
  }

  applyFilters(layer) {
    layer.group.clearLayers();
    const show = layer.entries.filter(({ g }) => (g.uncertain ? this.filters.uncertain : true)
      && (g.role === 'primary' ? this.filters.primary : this.filters.context));
    if (layer.group.addLayers) layer.group.addLayers(show.map((x) => x.marker));
    else show.forEach((x) => layer.group.addLayer(x.marker));
  }

  setVisible(layer, on) {
    layer.visible = on;
    for (const part of [layer.outlines, layer.group]) {
      if (on) part.addTo(this.map); else this.map.removeLayer(part);
    }
  }

  removeLayer(layer) {
    this.setVisible(layer, false);
    this.layers = this.layers.filter((x) => x !== layer);
  }

  clear() {
    [...this.layers].forEach((x) => this.removeLayer(x));
    this.clearSelection();
    this.renderLegend();
  }

  renderLegend() {
    const f = this.filters;
    const counts = this.layers.at(-1)?.entries.reduce((c, { g }) => {
      c[g.uncertain ? 'uncertain' : g.role === 'primary' ? 'primary' : 'context'] += 1; return c;
    }, { primary: 0, context: 0, uncertain: 0 });
    const row = (key, color, text) => `<label><input type="checkbox" data-filter="${key}" ${f[key] ? 'checked' : ''}>
      <span class="sw" style="background:${color}"></span>${text}${counts ? ` <span style="color:var(--faint)">${counts[key]}</span>` : ''}</label>`;
    const layers = this.layers.slice().reverse().map((x, i) => `<label title="${esc(x.label)}"><input type="checkbox" data-layer="${x.id}" ${x.visible ? 'checked' : ''}>
      <span class="layer-name">${i === 0 ? 'Latest: ' : ''}${esc(x.label)}</span></label>`).join('');
    this.legendEl.innerHTML = `${row('primary', '#f5b544', 'In the answer')}${row('context', '#60a5fa', 'Context')}
      ${row('uncertain', '#94a3b8', 'Location may be off (?)')}${this.layers.length > 1 ? `<h4>Answers on the map</h4>${layers}` : ''}`;
    this.legendEl.querySelectorAll('[data-filter]').forEach((box) => {
      box.onchange = () => { this.filters[box.dataset.filter] = box.checked; this.layers.forEach((x) => this.applyFilters(x)); };
    });
    this.legendEl.querySelectorAll('[data-layer]').forEach((box) => {
      box.onchange = () => { const x = this.layers.find((l) => String(l.id) === box.dataset.layer); if (x) this.setVisible(x, box.checked); };
    });
  }

  // --- marking an area: two clicks or taps for a box, one for a point ----------------------------------

  startBox(done) {
    this.cancelDraw();
    this.clearSelection();
    this.showHint('Click or tap one corner of the area, then the opposite corner. Esc cancels.');
    let first = null;
    let rect = null;
    const move = (e) => { if (rect) rect.setBounds(L.latLngBounds(first, e.latlng)); };
    const click = (e) => {
      if (!first) {
        first = e.latlng;
        rect = L.rectangle([first, first], { color: '#2dd4bf', weight: 2, dashArray: '6 4', fillOpacity: 0.08, interactive: false }).addTo(this.map);
        this.showHint('Now the opposite corner.');
        return;
      }
      const b = L.latLngBounds(first, e.latlng);
      rect.setBounds(b);
      this.finishDraw();
      const sw = b.getSouthWest().wrap();
      const ne = b.getNorthEast().wrap();
      const [w, s, east, n] = [sw.lng, sw.lat, ne.lng, ne.lat].map((v) => Number(v.toFixed(5)));
      this.selection = { layer: rect, geo: { type: 'Polygon', coordinates: [[[w, s], [east, s], [east, n], [w, n], [w, s]]] }, kind: 'box' };
      done(this.selection);
    };
    this.drawing = { click, move, cleanup: () => { if (!this.selection && rect) this.map.removeLayer(rect); } };
    this.map.on('click', click);
    this.map.on('mousemove', move);
    this.map.getContainer().style.cursor = 'crosshair';
  }

  startPoint(done, radius = 1000) {
    this.cancelDraw();
    this.clearSelection();
    this.showHint('Click or tap the spot to ask about. Esc cancels.');
    const click = (e) => {
      this.finishDraw();
      const p = e.latlng.wrap();
      const layer = L.layerGroup([
        L.circle(p, { radius, color: '#2dd4bf', weight: 2, dashArray: '6 4', fillOpacity: 0.08, interactive: false }),
        L.circleMarker(p, { radius: 4, color: '#2dd4bf', fillOpacity: 1, interactive: false }),
      ]).addTo(this.map);
      this.selection = { layer, kind: 'point', geo: { type: 'Point', coordinates: [Number(p.lng.toFixed(5)), Number(p.lat.toFixed(5))], radius_m: radius } };
      done(this.selection);
    };
    this.drawing = { click, move: null, cleanup: () => {} };
    this.map.on('click', click);
    this.map.getContainer().style.cursor = 'crosshair';
  }

  setRadius(radius) {
    if (this.selection?.kind !== 'point') return;
    this.selection.geo.radius_m = radius;
    this.selection.layer.eachLayer((l) => { if (l instanceof L.Circle && !(l instanceof L.CircleMarker)) l.setRadius(radius); });
  }

  finishDraw() {
    if (!this.drawing) return;
    this.map.off('click', this.drawing.click);
    if (this.drawing.move) this.map.off('mousemove', this.drawing.move);
    this.drawing = null;
    this.map.getContainer().style.cursor = '';
    this.showHint(null);
  }

  cancelDraw() {
    if (!this.drawing) return;
    const { cleanup } = this.drawing;
    this.finishDraw();
    cleanup();
    this.handlers.onDrawCancel?.();
  }

  /** After a question: keep the marked area faintly visible, but don't send it again. */
  releaseSelection() {
    const layer = this.selection?.layer;
    if (!layer) return;
    const fade = (l) => l.setStyle?.({ opacity: 0.35, fillOpacity: 0.03 });
    if (layer.eachLayer) layer.eachLayer(fade); else fade(layer);
    if (this.faded) this.map.removeLayer(this.faded);
    this.faded = layer;
    this.selection = null;
  }

  clearSelection() {
    for (const layer of [this.selection?.layer, this.faded]) if (layer) this.map.removeLayer(layer);
    this.selection = null;
    this.faded = null;
  }

  showHint(text) {
    this.hintEl.hidden = !text;
    this.hintEl.textContent = text || '';
  }
}
