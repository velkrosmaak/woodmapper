# WoodMapper

WoodMapper is a small, installable Android PWA that shows a full-screen map and records a breadcrumb trail of the roads you've driven. The goal is simple: see where you've been, so you can spot the roads and lanes you haven't explored yet.

## Features

- **Full-screen map** with two base layers:
  - **Street map** (OpenStreetMap)
  - **Satellite** (Esri World Imagery, free to use, no API key)
- **Live GPS position** with accuracy circle and follow mode
- **Breadcrumb trail** drawn on the map as you drive (saved on the device)
- **Pause/resume recording** (so you can stop recording without losing your trail)
- **Wood hotspots**: mark fallen-tree/firewood spots with a note and optional photo (saved locally, shown on map + list)
- **Screen wake lock** while recording (keeps the screen on on supported Android browsers)
- **Export** trail as **GPX** or **GeoJSON** (includes hotspots)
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
  index.html                # App shell
  css/style.css             # UI styles
  js/app.js                 # Map, GPS tracking, trail storage, import/export
  js/config.example.js      # Example config (commit this)
  js/config.js              # Local config (gitignored; create from example)
  manifest.webmanifest      # PWA manifest
  service-worker.js         # Offline app shell + tile caching
  icons/                    # PWA icons
  vendor/leaflet/           # Self-hosted Leaflet (no CDN at runtime)
  Dockerfile                # Caddy-based static web container
  docker/Caddyfile          # Web server config
  docker-compose.yml        # Web + optional cloudflared profiles
  cloudflared/config.example.yml  # Example named-tunnel config (commit this)
  .env.example              # Example compose env (commit this)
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

`js/config.js` is loaded by `index.html` if present. This is where you can set your own tile server URLs, default center/zoom, etc. Keep real/local credentials or private endpoints in `js/config.js` (or in local `.env`) — they are ignored by git.

Docker/deploy local files (also gitignored):
- `.env` (from `.env.example`) – local port overrides + `CLOUDFLARE_TUNNEL_TOKEN`
- `cloudflared/config.yml` (from `cloudflared/config.example.yml`) – named tunnel config (advanced/config-file mode)
- `cloudflared/*.json` credentials/cert files – tunnel credentials (advanced/config-file mode)

## Run with Docker (recommended)

This runs a small Caddy web server container. The compose file bind-mounts the source, so you can develop with a simple git-pull + restart workflow.

### 1) Local config (optional)

```bash
cp js/config.example.js js/config.js
cp .env.example .env   # optional
```

### 2) Start the web app

```bash
docker compose up -d --build
```

Open: `http://localhost:8080` (or your `WOODMAPPER_PORT`).

### Update after a git pull

```bash
git pull
docker compose up -d --build
```

Because the source is bind-mounted, static changes are usually picked up immediately; the rebuild keeps the image in sync too.

## Quick HTTPS testing on your phone (Cloudflare Quick Tunnel)

Geolocation/PWA install on Android requires HTTPS (or localhost). The easiest way to test on a real phone is a Cloudflare quick tunnel (no account needed):

```bash
docker compose --profile quicktunnel up -d --build
docker compose logs cloudflared-quick 2>&1 | grep -o 'https://[^ ]*trycloudflare.com'
```

Open the printed `https://*.trycloudflare.com` URL on your phone. Stop it with:

```bash
docker compose --profile quicktunnel down
```

## Stable hostname via named Cloudflare Tunnel (Cloudflare UI)

This gives you a permanent HTTPS URL (e.g. `https://woodmapper.yourdomain.com`) on your home server.

### Option A (recommended): token from Cloudflare UI

1. **Log in to Cloudflare Zero Trust**
   - Go to https://one.dash.cloudflare.com/
   - Open your account.

2. **Create a tunnel**
   - Go to **Networks** → **Connectors** (or **Tunnels**) → **Create a tunnel**.
   - Choose **Cloudflared** as the connector type.
   - Name it (e.g. `woodmapper`) and save.

3. **Connect the connector (required before the UI will let you continue)**
   - The Cloudflare UI will show an install/run step and the **Next/Continue** button may be grayed out until a connector connects.
   - On the install page, choose the **Docker** environment and copy the token (the long value after `--token`).
   - On the machine hosting WoodMapper, create your local `.env` and start the tunnel:
     ```bash
     cd /path/to/woodmapper
     cp .env.example .env
     # edit .env and set:
     # CLOUDFLARE_TUNNEL_TOKEN=<your-token>
     docker compose --profile tunnel up -d --build
     docker compose logs -f cloudflared
     ```
   - Wait for logs showing a registered/connected tunnel (e.g. `Registered tunnel connection`). Back in the Cloudflare UI the connector should show as connected and **Continue/Next** will become available.
   - Keep the token secret (treat it like a password; `.env` is gitignored).

4. **Add a Public Hostname (route your domain to the container)**
   - In the tunnel setup, open the **Public Hostname** / **Published application routes** tab.
   - Click **Add a public hostname**.
   - **Hostname**: `woodmapper` (subdomain) + your domain (e.g. `example.com`).
   - **Service**:
     - Type: `HTTP`
     - URL: `woodmapper:8080`  *(this is the Docker service name + port; works because cloudflared runs in the same compose network)*
   - Save.

5. **Verify**
   - Make sure the stack is running:
     ```bash
     docker compose --profile tunnel up -d --build
     ```
   - Open `https://woodmapper.yourdomain.com` on your phone.

**Troubleshooting:**
- `error parsing tunnel ID... origin cert` / `Cannot determine default origin certificate path... cert.pem` means cloudflared did **not** get a valid token.
- Make sure `.env` exists in the same folder as `docker-compose.yml` and contains **only the token value**:
  ```env
  CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...   # token only
  ```
- Common mistake: pasting the whole `docker run ... --token ...` command into `.env`. Use only the part after `--token`.
- No quotes, no spaces around `=`, one line.
- After fixing `.env`, restart:
  ```bash
  docker compose --profile tunnel down
  docker compose --profile tunnel up -d --build
  docker compose logs -f cloudflared
  ```
- If you’re on an older copy of this repo, run `git pull` first (the compose file now passes the token via `TUNNEL_TOKEN` and fails fast when missing).

6. **(Recommended) Restrict access**
   - WoodMapper is a personal app but the URL is public unless protected.
   - In Cloudflare Zero Trust, add an **Access** application/policy for the hostname (e.g. allow only your email via One-Time PIN).

**To update later:** `git pull && docker compose --profile tunnel up -d --build`

### Option B: local config file + credentials (advanced)

Use this if you prefer managing the tunnel via `cloudflared/config.yml`.

1. Create a tunnel in the Cloudflare UI (same as above).
2. Copy the example config and edit it:
   ```bash
   cp cloudflared/config.example.yml cloudflared/config.yml
   ```
   Set `tunnel`, `credentials-file`, and your `hostname`.
3. Place the tunnel credentials JSON in `./cloudflared/` (gitignored). Make sure `credentials-file` in the config points to `/etc/cloudflared/<your-file>.json`.
4. Run:
   ```bash
   docker compose --profile tunnel-config up -d --build
   ```

The named-tunnel config/credentials live locally (`cloudflared/config.yml`, `cloudflared/*.json`) and are gitignored. The example stays in git.

## Hosting without Docker (plain static files)

This is a static site. Any static web server works.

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
}
```

**Caddy**:
```
woodmapper.example.com {
    root * /var/www/woodmapper
    file_server
}
```

For Cloudflare, point DNS to your server (proxied) and use HTTPS (“Full” / “Full (strict)”). HTTPS is required for geolocation on Android/Chrome.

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

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080`. (Geolocation works on `localhost` in most browsers; for a real phone over the network you’ll need HTTPS — use the quick tunnel above.)

## License / credits

- Map library: [Leaflet](https://leafletjs.com/) (BSD-2-Clause), vendored in `vendor/leaflet/`.
- Street map data: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- Satellite imagery: Tiles © Esri (World Imagery). See Esri’s terms for usage details.
