# TelemetryKit Replay

Self-hosted, privacy-first `rrweb` v2 session replay ingest service, player UI, and zero-build Grafana App Plugin—designed as the companion backend for [TelemetryKit Android](https://github.com/baby-zzz/telemetrykit-android), [TelemetryKit Swift](https://github.com/baby-zzz/telemetrykit-swift), and web `@rrweb/record` clients.

Made by [Baby Zzz's](https://babyzzz.app/open-source).

## Features
- **Zero external database:** Stores gzipped `rrweb` v2 chunks on disk with automatic retention sweeps and optional per-session Keep/Unkeep (with a configurable kept-bytes budget).
- **Authenticated ingest:** Verifies RS256 OIDC/Keycloak Bearer tokens once per session (`POST /ingest/session`), issues short-lived HMAC-SHA256 upload tokens, and accepts gzipped chunks at `POST /ingest/chunk?seq=N`.
- **Fail-closed privacy tripwires:** Rejects chunks containing JWTs, base64 raster images, video/audio data URIs, or custom/plugin events.
- **Per-issuer sample rates:** Supports `REPLAY_SAMPLE_RATE` plus per-issuer overrides (`REPLAY_SAMPLE_RATES=<issuer>=<rate>`) keyed by the verified JWT `iss`, plus `REPLAY_ALWAYS_RECORD` for testers.
- **Mobile & web player UI (`public/`):**
  - Paginated session browser (newest first) with date range (`From`/`To` + `24h`/`7d`/`All`), platform, environment, user, and kept filters.
  - Translucent fingertip touch indicators, CSS phone frame for `ios`/`android` sessions, dynamic portrait ↔ landscape switching, and instant inactive-gap skipping.
  - Built-in 24×24 SVG icon rendering for `data-tk-icon` plus configurable server-side `assets.json` logo/icon/style overrides (`REPLAY_ASSETS_DIR`) so clients never send image bytes. An entry may carry `light` and `dark` overrides (icon and styles) that apply to recordings of that theme (`data-tk-theme`, else the snapshot's background).
  - Session logs panel beside the replay: the session's Faro logs from Loki (through Grafana's data source proxy, with the viewer's own Grafana session; Loki data source uid `loki`, lines labelled `source="faro"`), highlighted in sync with playback, with details, hot keys, and a shareable URL.
- **Grafana App Plugin (`grafana-plugin/`):** Zero-build Grafana 13+ App Plugin (`telemetrykit-replay-app`) adding a **TelemetryKit Replay** entry to Grafana's main sidebar that embeds `/replay/` on the same origin. The player's navigation is mirrored into Grafana's URL (refresh, links, Back/Forward). Its **Assets** configuration page edits the brand assets in Grafana (see "Brand assets in Grafana").

## Configuration

| Variable | Default | Description |
|---|---|---|
| `REPLAY_LISTEN_HOST` / `REPLAY_PORT` | `127.0.0.1` / `12350` | Bind address |
| `REPLAY_DATA_DIR` | `/var/lib/telemetrykit-replay` | Session storage directory |
| `REPLAY_ASSETS_DIR` | `./static-assets/` | Optional directory with `assets.json` and static SVG/PNG/WebP files |
| `REPLAY_ISSUERS` | *(empty)* | Comma-separated accepted OIDC/Keycloak issuer URLs |
| `REPLAY_ALLOWED_CLIENTS` | *(empty)* | Comma-separated accepted `azp` client IDs |
| `REPLAY_ALLOWED_ORIGINS` | *(empty)* | Comma-separated CORS origins for ingest |
| `REPLAY_SAMPLE_RATE` | `1` | Default deterministic sampling rate (`0..1`) |
| `REPLAY_SAMPLE_RATES` | *(empty)* | Optional `<issuer>=<rate>` per-issuer overrides |
| `REPLAY_ALWAYS_RECORD` | *(empty)* | Comma-separated `sub` IDs recorded regardless of sample rate |
| `REPLAY_RETENTION_DAYS` | `7` | Days after last upload before automatic deletion |
| `REPLAY_MAX_KEEP_DAYS` / `REPLAY_MAX_KEPT_BYTES` | `90` / `500 MB` | Maximum keep duration and kept storage budget |
| `REPLAY_ADMIN_SECRET` | *(empty)* | Bearer secret for `/admin/users/<sub>` and `/admin/sessions/<sid>/keep` (off when empty) |

## Installation

Requires **Node.js 20+** on the service host and **Grafana 13+** if installing the Grafana App Plugin.

### 1. Download and verify the release artifacts

<!-- x-release-please-start-version -->
```sh
VERSION=0.1.1
curl -fsSLO "https://github.com/baby-zzz/telemetrykit-replay/releases/download/v${VERSION}/telemetrykit-replay-v${VERSION}.tar.gz"
curl -fsSLO "https://github.com/baby-zzz/telemetrykit-replay/releases/download/v${VERSION}/telemetrykit-replay-grafana-plugin-v${VERSION}.zip"
curl -fsSLO "https://github.com/baby-zzz/telemetrykit-replay/releases/download/v${VERSION}/SHA256SUMS"
sha256sum -c SHA256SUMS
```
<!-- x-release-please-end -->

### 2. Install the replay service

Extract the service archive and install only its production dependencies (`rrweb-player`):

```sh
sudo mkdir -p /opt/telemetrykit-replay
sudo tar -xzf "telemetrykit-replay-v${VERSION}.tar.gz" --strip-components=1 -C /opt/telemetrykit-replay
cd /opt/telemetrykit-replay
sudo npm ci --omit=dev --ignore-scripts
sudo chown -R root:root /opt/telemetrykit-replay
```

### 3. Configure environment variables and `REPLAY_ASSETS_DIR`

Create `/etc/telemetrykit-replay/env` (`0600`, readable by root/systemd):

```sh
sudo install -d -m 0750 /etc/telemetrykit-replay
sudo install -m 0600 /dev/null /etc/telemetrykit-replay/env
```

Populate `/etc/telemetrykit-replay/env` for your OIDC issuer(s) and allowed clients:

```ini
NODE_ENV=production
REPLAY_LISTEN_HOST=127.0.0.1
REPLAY_PORT=12350
REPLAY_DATA_DIR=/var/lib/telemetrykit-replay
REPLAY_ASSETS_DIR=/etc/telemetrykit-replay/assets
REPLAY_ISSUERS=https://auth.example.com/realms/my-app
REPLAY_ALLOWED_CLIENTS=my-app-mobile,my-app-web
REPLAY_ALLOWED_ORIGINS=https://app.example.com
REPLAY_SAMPLE_RATE=0.1
REPLAY_RETENTION_DAYS=7
# Optional: comma-separated per-issuer overrides and tester sub IDs
# REPLAY_SAMPLE_RATES=https://auth-dev.example.com/realms/my-app=1
# REPLAY_ALWAYS_RECORD=<oidc-sub-1>,<oidc-sub-2>
# Optional: enable /admin/* endpoints with a strong random secret
# REPLAY_ADMIN_SECRET=<random-secret>
```

Optional: to customize wireframe logos, icons, or button styling in the player UI without clients sending image bytes, create `REPLAY_ASSETS_DIR` with static `.svg`/`.png`/`.webp` files and an `assets.json` manifest keyed by `data-tk-asset` (or `data-tk-icon`):

```sh
sudo install -d -m 0755 /etc/telemetrykit-replay/assets
```

Example `/etc/telemetrykit-replay/assets/assets.json`:

```json
{
  "brand-logo": { "file": "logo.svg", "fit": "contain" },
  "primary-action": {
    "icon": "chevron-right",
    "background": "#15803d",
    "color": "#ffffff",
    "borderRadius": "12px",
    "border": "none"
  }
}
```

Only regular `.svg`, `.png`, and `.webp` files in `REPLAY_ASSETS_DIR` (no subdirectories, hidden files, `..`, or symlinks) are served at `/static-assets/<file>`.

### 4. Run with systemd

Create `/etc/systemd/system/telemetrykit-replay.service`:

```ini
[Unit]
Description=TelemetryKit Replay ingest and player service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
StateDirectory=telemetrykit-replay
StateDirectoryMode=0700
WorkingDirectory=/opt/telemetrykit-replay
EnvironmentFile=/etc/telemetrykit-replay/env
ExecStart=/usr/bin/node --max-old-space-size=192 /opt/telemetrykit-replay/server.js
Restart=always
RestartSec=5
MemoryMax=384M
CPUQuota=50%
TasksMax=64

NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
UMask=0077

[Install]
WantedBy=multi-user.target
```

Enable, start, and verify on loopback:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now telemetrykit-replay
curl -fsS http://127.0.0.1:12350/healthz
```

Note: the HMAC key for short-lived upload tokens is generated in memory on startup, so restarting the service invalidates outstanding upload tokens (clients automatically negotiate a fresh token on retry).

### 5. Expose behind a reverse proxy (nginx)

Keep `telemetrykit-replay` bound to `127.0.0.1:12350` and terminate TLS/auth in your reverse proxy on the same host as Grafana. Expose `/replay/ingest/*` publicly (rate-limited, small request bodies), keep `/replay/admin/*` restricted to your backend's IP (if `REPLAY_ADMIN_SECRET` is configured), and gate `/replay/` behind Grafana authentication (`auth_request`):

```nginx
# Add rate-limit zones in http {}:
# limit_req_zone $binary_remote_addr zone=replay_session:10m rate=10r/m;
# limit_req_zone $binary_remote_addr zone=replay_chunk:10m rate=120r/m;

location = /replay/ingest/session {
    limit_req zone=replay_session burst=5 nodelay;
    limit_req_status 429;
    client_max_body_size 8k;
    proxy_pass http://127.0.0.1:12350/ingest/session;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 30s;
}

location = /replay/ingest/chunk {
    limit_req zone=replay_chunk burst=30 nodelay;
    limit_req_status 429;
    client_max_body_size 300k;
    proxy_pass http://127.0.0.1:12350/ingest/chunk$is_args$args;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 30s;
}

location ^~ /replay/ingest/ {
    return 404;
}

# Optional admin endpoints (requires REPLAY_ADMIN_SECRET)
location ^~ /replay/admin/ {
    allow 127.0.0.1;
    # allow <your-backend-ip>;
    deny all;
    client_max_body_size 2k;
    proxy_pass http://127.0.0.1:12350/admin/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 15s;
}

# Player UI and session API: authenticated via Grafana session
location ^~ /replay/ {
    auth_request /_replay_grafana_auth;
    error_page 401 = @replay_login;

    proxy_pass http://127.0.0.1:12350/;
    proxy_set_header Host $host;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    add_header Cache-Control "no-store" always;
}

location = /replay {
    return 301 /replay/;
}

location = /_replay_grafana_auth {
    internal;
    proxy_pass http://127.0.0.1:3000/api/user;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location @replay_login {
    return 302 /login?redirectTo=$request_uri;
}
```

### 6. Install the Grafana App Plugin

Unpack `telemetrykit-replay-grafana-plugin-v${VERSION}.zip` into `/var/lib/grafana/plugins/` (which creates `/var/lib/grafana/plugins/telemetrykit-replay-app/`):

```sh
sudo install -d -o grafana -g grafana -m 0755 /var/lib/grafana/plugins
sudo unzip -oq "telemetrykit-replay-grafana-plugin-v${VERSION}.zip" -d /var/lib/grafana/plugins/
sudo chown -R grafana:grafana /var/lib/grafana/plugins/telemetrykit-replay-app
```

Allow loading the unsigned plugin in `/etc/grafana/grafana.ini`:

```ini
[plugins]
allow_loading_unsigned_plugins = telemetrykit-replay-app
```

Enable the plugin via provisioning (`/etc/grafana/provisioning/plugins/telemetrykit-replay-app.yaml`, matching [`grafana-plugin/provisioning.example.yaml`](grafana-plugin/provisioning.example.yaml)):

```yaml
apiVersion: 1

apps:
  - type: telemetrykit-replay-app
    org_id: 1
    disabled: false
```

Then restart Grafana (`sudo systemctl restart grafana-server`). **TelemetryKit Replay** appears in Grafana's main sidebar at `/a/telemetrykit-replay-app`.

### Brand assets in Grafana

Grafana org admins can edit the player's brand assets under **Administration → Plugins and data → Plugins → TelemetryKit Replay → Assets**, instead of (or on top of) `REPLAY_ASSETS_DIR`:

- **Files:** upload SVG, PNG or WebP files (at most 256 KB each, 2 MB and 50 files in all). They are stored as data URIs in the plugin's settings (`jsonData.files`) in Grafana's database.
- **Entries:** the same entries as `assets.json` (`file`, `fit`, `icon`, `background`, `color`, `border`, `borderRadius`, `light`, `dark`), edited as JSON with a preview, in `jsonData.assets`.
- **Import and export:** import the replay server's manifest and files (to start from `REPLAY_ASSETS_DIR`) or a JSON export; export as JSON, or as a provisioning file with these settings.

The player reads the plugin settings with the viewer's Grafana session (`GET /api/plugins/telemetrykit-replay-app/settings`) and merges them over the replay server's manifest: an entry or file saved in Grafana replaces the server's of the same key or name, the rest still come from the server. It validates every value again before using it. Outside Grafana the server's manifest alone applies.

A provisioning file that configures the app makes Grafana write its `jsonData` over the saved settings every time Grafana starts, so edits made on the page are lost at the next restart. Either keep the settings in the provisioning file (**Download provisioning file** on the page gives one with the current settings), or rely on the plugin's `autoEnabled` and remove the provisioning file.

## Development & Tests

```sh
npm ci
node --check server.js && node --check lib.js && node --check public/player.js && node --check public/session-logs.js && node --check public/asset-config.js && node --check grafana-plugin/module.js
npm test
```

## Releases

Releases are cut from the maintainers' Forgejo repository by Baby Zzz's Jenkins (`Libraries - Release`, `LIBRARY=replay`) using Conventional Commits since the last `vX.Y.Z` tag, updating `CHANGELOG.md`, `package.json`, `package-lock.json`, `grafana-plugin/plugin.json`, and `README.md`, then pushing the tag and creating the GitHub Release; GitHub Actions builds and attaches the release tarball, Grafana plugin zip, and `SHA256SUMS`.

## License

[ISC](LICENSE), Copyright (c) 2026 Baby Zzz's LLC.
