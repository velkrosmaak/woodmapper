# WoodMapper

WoodMapper is a small, installable Android PWA that shows a full-screen map and records a breadcrumb trail of the roads you've driven. The goal is simple: see where you've been, so you can spot the roads and lanes you haven't explored yet.

## Features

- **Full-screen map** with two base layers:
  - **Street map** (OpenStreetMap)
  - **Satellite** (Esri World Imagery, free to use, no API key)
- **Live GPS position** with accuracy circle and follow mode
- **Breadcrumb trail** drawn on the map as you drive (saved on the device)
- **Pause/resume recording** (so you can stop recording without losing your trail)
- **Export** trail as **GPX** or **GeoJSON**
- **Import** a previously exported GPX/GeoJSON trail
- **Works as a PWA**: installable on Android ("Add to Home screen")
- **Offline-friendly app shell**: the app itself loads offline; map tiles need a connection (tiles you’ve viewed may be cached by the service worker)

## How it works

- The app uses the browser Geolocation API (`watchPosition`) to track your position.
- Points are filtered to reduce GPS jitter (small moves and low-accuracy fixes are ignored).
- The trail is stored locally on your device (IndexedDB, with localStorage fallback). **No data is uploaded to a server.**
- Export GPX/GeoJSON to back up your trail or move it to another device.

## Project structure

```
woodmapper/
  index.html              # App shell
  css/style.css           # UI styles
  js/app.js               # Map, GPS tracking, trail storage, import/export
  js/config.example.js    # Example config (commit this)
  js/config.js            # Local config (gitignored; create from example)
  manifest.webmanifest    # PWA manifest
  service-worker.js       # Offline app shell + tile caching
  icons/                  # PWA icons
  vendor/leaflet/         # Self-hosted Leaflet (no CDN at runtime)
```

All runtime resources are hosted locally (no third-party CDNs). Map tiles are fetched from:
- `tile.openstreetmap.org` (street map)
- `server.arcgisonline.com` / `services.arcgisonline.com` (Esri satellite/labels)

If you want *zero* third-party tile requests, point the tile URLs at your own tile server via config (see below).

## Configuration (local vs. committed)

Config is split so personal/local settings are not committed:

- `js/config.example.js` – **committed** example config.
- `js/config.js` – **local only** (gitignored). Create it by copying the example:

```bash
cp js/config.example.js js/config.js
```

`js/config.js` is loaded by `index.html` if present. This is where you can set your own tile server URLs, default center/zoom, etc. Keep real/local credentials or private endpoints in `js/config.js` (or in other `.env`-style local files) — they are ignored by git.

## Hosting on your own home server (behind Cloudflare)

This is a static site. Any static web server works.

### 1) Copy the files
Put the contents of this folder on your server, for example:
```
/var/www/woodmapper/
```

### 2) Serve it (examples)

**Nginx** (example):
```nginx
server {
    listen 80;
    server_name woodmapper.example.com;
    root /var/www/woodmapper;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # Cache static assets (optional)
    location ~* \.(css|js|png|webmanifest)$ {
        add_header Cache-Control "public, max-age=604800";
    }
}
```

**Caddy** (very simple):
```
woodmapper.example.com {
    root * /var/www/woodmapper
    file_server
}
```

### 3) Put it behind Cloudflare
- Point your DNS record (e.g. `woodmapper.example.com`) to your home server via Cloudflare (proxied).
- **HTTPS is required for geolocation** on Android/Chrome. Cloudflare’s HTTPS termination satisfies this (use “Full” or “Full (strict)” and a valid origin cert if possible).
- The app will be available at `https://woodmapper.example.com/`.

### Notes for Cloudflare
- The service worker and manifest are static files; default caching is fine. If you update the app, bump `CACHE_VERSION` in `service-worker.js` so clients pick up the new shell.
- `js/config.js` is intentionally not committed. Copy `js/config.example.js` to `js/config.js` on the server and edit it there for your deployment.
- Geolocation runs in the browser; no special Cloudflare settings are needed.

## Using it on Android

1. Open the site in Chrome on Android (over HTTPS).
2. Allow location access when prompted.
3. Tap the browser menu → **Add to Home screen** (or “Install app”).
4. Drive. The orange line shows where you’ve been. Use the layer control (top right of the map) to switch to **Satellite**.

### Tips
- **Follow** keeps the map centered on you. Drag the map to look around; tap **Follow** or the locate button to re-center.
- **Pause** recording when you’re not exploring (the trail stays saved).
- Use **Export GPX** occasionally as a backup.
- The stat shows total recorded distance/points stored on this device.

## Privacy

WoodMapper stores your trail locally in your browser storage on the device. It does not send your location to your server. (Map tiles are requested from the tile providers you configure; by default OSM/Esri.)

## Development / local testing

Because it’s a static site, you can test locally with any static server, e.g.:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080`. (Geolocation works on `localhost` in most browsers; for a real phone over the network you’ll need HTTPS.)

## License / credits

- Map library: [Leaflet](https://leafletjs.com/) (BSD-2-Clause), vendored in `vendor/leaflet/`.
- Street map data: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- Satellite imagery: Tiles © Esri (World Imagery). See Esri’s terms for usage details.
