FROM caddy:2-alpine

# Static WoodMapper site
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY index.html /srv/woodmapper/index.html
COPY manifest.webmanifest /srv/woodmapper/manifest.webmanifest
COPY service-worker.js /srv/woodmapper/service-worker.js
COPY css /srv/woodmapper/css
COPY js /srv/woodmapper/js
COPY icons /srv/woodmapper/icons
COPY vendor /srv/woodmapper/vendor

# js/config.js is gitignored (local-only). If present in build context it will be copied
# by the js/ copy above; otherwise the app falls back to defaults.
# For container deployments, prefer mounting your local config:
#   ./js/config.js:/srv/woodmapper/js/config.js:ro

EXPOSE 8080

# Default port can be overridden via WEB_PORT env
ENV WEB_PORT=8080
