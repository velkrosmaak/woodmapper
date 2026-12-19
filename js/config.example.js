/**
 * WoodMapper local config (EXAMPLE).
 *
 * Copy this file to `js/config.js` for your local/personal deployment.
 * `js/config.js` is gitignored and will not be committed.
 *
 * The app works without js/config.js (defaults are used).
 */
window.WOODMAPPER_CONFIG = {
  // Map tile sources. You can point these at your own tile server.
  // Street (OSM-style) tiles:
  streetTileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  streetAttribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',

  // Satellite tiles (Esri World Imagery by default). Set to '' to hide the satellite layer.
  satelliteTileUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  satelliteAttribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',

  // Optional labels overlay for satellite view. Set to '' to disable.
  satelliteLabelsUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
  satelliteLabelsAttribution: '',

  // Default map view (used before GPS lock / when no trail exists)
  defaultCenter: [51.5074, -0.1278],
  defaultZoom: 15
};
