# TelemetryKit Replay

Self-hosted, privacy-first `rrweb` v2 session replay ingest service, player UI, and zero-build Grafana App Plugin—designed as the companion backend for [TelemetryKit Android](https://github.com/baby-zzz/telemetrykit-android), [TelemetryKit Swift](https://github.com/baby-zzz/telemetrykit-swift), and web `@rrweb/record` clients.

Made by [Baby Zzz's](https://babyzzz.app/open-source).

## Features
- **Zero external database:** Stores gzipped `rrweb` v2 chunks on disk with automatic retention sweeps and optional per-session Keep/Unkeep (with a configurable kept-bytes budget).
- **Authenticated ingest:** Verifies RS256 OIDC/Keycloak Bearer tokens once per session (`POST /ingest/session`), issues short-lived HMAC-SHA256 upload tokens, and accepts gzipped chunks at `POST /ingest/chunk?seq=N`.
- **Fail-closed privacy tripwires:** Rejects chunks containing JWTs, base64 raster images, video/audio data URIs, or custom/plugin events.
- **Per-issuer sample rates:** Supports `REPLAY_SAMPLE_RATE` plus per-issuer overrides (`REPLAY_SAMPLE_RATES=<issuer>=<rate>`) keyed by the verified JWT `iss`, plus `REPLAY_ALWAYS_RECORD` for testers.
- **Mobile & web player UI (`public/`):**
  - Paginated session browser (newest first) with date range (`From`/`To` + `24h`/`7d`/`All`), platform, environment, user, and kept filters. Like a Grafana dashboard it can refresh itself: the refresh button reloads the list now, and the interval picker (Off, 5s to 1d, `?refresh=30s` in the URL) reloads it on a timer, never while a session plays and not while the page is hidden. The `TelemetryKit` column is the version of the library that recorded the session, from the optional `sdkName` and `sdkVersion` of its `POST /session` body; clients that do not send them show `–`. The `24h` and `7d` ranges are relative (`?from=now-24h`; also `now-15m`, `now-2w` and so on), so the list follows the clock.
  - Translucent fingertip touch indicators, CSS phone frame for `ios`/`android` sessions, dynamic portrait ↔ landscape switching, and instant inactive-gap skipping.
  - The device's own buttons on the drawn frame, from the session's `device_button` log events (sent by the TelemetryKit libraries): the tap dot over the volume or watch button that was pressed, held for a long press, and moving ridges over a crown that was turned. The logs panel shows them in words, and `app_left` as well. A button the system does not report to apps (power, side button, Home) is never shown.
  - Gestures: a tap is a dot that fades; a swipe or drag is a dot that moves with a trail, several fingers are several dots, and a long press is a dot that turns blue while it is held. They follow the replay clock, so they can be paused and scrubbed. Recordings without finger paths (made by older library versions) show a straight line from where the finger came down to where it was lifted.
  - Device frames: a phone frame for native recordings, a round or square watch frame for sessions whose `POST /session` body carries `formFactor: "watch"` (optional `screenShape: "round"|"square"`; `formFactor` may also be `phone`, `tablet` or `desktop`, and unknown values are ignored).
  - Built-in 24×24 SVG icon rendering for `data-tk-icon` plus configurable server-side `assets.json` logo/icon/style overrides (`REPLAY_ASSETS_DIR`) so clients never send image bytes. An entry may carry `light` and `dark` overrides (icon and styles) that apply to recordings of that theme (`data-tk-theme`, else the snapshot's background). An entry may instead point at an https `url` (a CDN), which also replaces fonts and images in the recording's own CSS that a browser cannot load, and may list CSS `classes` that match blocked elements of recordings made before the app tagged them. Icons are drawn on blocked images too (see "Brand assets").
  - Session logs panel beside the replay: the session's Faro logs from Loki (through Grafana's data source proxy, with the viewer's own Grafana session; Loki data source uid `loki`, lines labelled `source="faro"`), highlighted in sync with playback, with details, hot keys, and a shareable URL.
- **Grafana App Plugin (`grafana-plugin/`):** Zero-build Grafana 13+ App Plugin (`telemetrykit-replay-app`) adding a **TelemetryKit Replay** entry to Grafana's main sidebar. Grafana signs viewers in and proxies the replay server through the plugin's routes (shared secret, Viewer and Admin roles), so the player needs no reverse-proxy sign-in of its own. The player opens inside Grafana's page with its state in Grafana's URL. A **Configuration** page connects the replay server and the Loki data source, and an **Assets** page manages the brand assets (see "Brand assets").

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
| `REPLAY_GRAFANA_SECRET` | *(empty)* | Shared secret of the Grafana app plugin (at least 16 characters). Set: the player and its API answer only requests from the plugin's proxy routes, and brand assets can be managed in Grafana. Empty: they trust the reverse proxy in front of them, and assets are read-only |
| `REPLAY_MAX_ASSET_FILE_BYTES` / `REPLAY_MAX_ASSET_FILES` / `REPLAY_MAX_ASSET_BYTES` | `256 KB` / `100` / `10 MB` | Limits of the brand asset files uploaded from Grafana (stored in `REPLAY_DATA_DIR/assets`) |

## Installation

Requires **Node.js 20+** on the service host and **Grafana 13+** if installing the Grafana App Plugin.

### 1. Download and verify the release artifacts

<!-- x-release-please-start-version -->
```sh
VERSION=0.10.0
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
# The Grafana app plugin's shared secret (openssl rand -hex 32); the same value goes on the plugin's Configuration page
REPLAY_GRAFANA_SECRET=<random-secret>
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

Optional: to customize wireframe logos, icons, or button styling in the player UI without clients sending image bytes, create `REPLAY_ASSETS_DIR` with static `.svg`/`.png`/`.webp` files and an `assets.json` manifest keyed by the `data-tk-asset` (or `data-tk-id`) of an element; "Brand assets" below lists every field:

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

Only regular `.svg`, `.png`, and `.webp` files in `REPLAY_ASSETS_DIR` (no subdirectories, hidden files, `..`, or symlinks) are served at `/static-assets/<file>`. An entry with a `url` instead of a `file` needs no file here: viewers' browsers load it from that address.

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

Keep `telemetrykit-replay` bound to `127.0.0.1:12350`. Only the apps' uploads need a public route: expose `/replay/ingest/*` (rate-limited, small request bodies) and keep `/replay/admin/*` restricted to your backend's IP (if `REPLAY_ADMIN_SECRET` is configured). Viewers reach the player through Grafana (step 6), which signs them in and proxies the replay server, so the player needs no route of its own.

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

# Not needed with the Grafana app plugin. Only for the standalone player without REPLAY_GRAFANA_SECRET: the player UI
# and session API behind the Grafana sign-in (auth_request)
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

Allow loading the unsigned plugin in `/etc/grafana/grafana.ini`, then restart Grafana (`sudo systemctl restart grafana-server`):

```ini
[plugins]
allow_loading_unsigned_plugins = telemetrykit-replay-app
```

The app enables itself. **TelemetryKit Replay** appears in Grafana's main sidebar at `/a/telemetrykit-replay-app` and asks an organization admin to connect it.

### 7. Connect the plugin to the replay server

In Grafana, open **Administration → Plugins and data → Plugins → TelemetryKit Replay → Configuration**:

- **Replay server URL:** where the Grafana server reaches the replay server, e.g. `http://127.0.0.1:12350`.
- **Shared secret:** the value of `REPLAY_GRAFANA_SECRET`. Grafana stores it encrypted.
- **Loki data source** and **Faro log selector** (default `{source="faro"}`): where the logs panel beside the replay reads the session's Faro logs. Viewers need access to that data source.

**Save and test** checks the connection. Grafana then proxies the player through the plugin's routes (`/api/plugin-proxy/telemetrykit-replay-app/player/...` for Viewers, `.../manage/...` for Admins), adding the shared secret, and the player opens inside Grafana's page. Its filters and the open session are in Grafana's URL, so links, refresh and Back/Forward work.

The same settings can be provisioned (`/etc/grafana/provisioning/plugins/telemetrykit-replay-app.yaml`, see [`grafana-plugin/provisioning.example.yaml`](grafana-plugin/provisioning.example.yaml)):

```yaml
apiVersion: 1

apps:
  - type: telemetrykit-replay-app
    org_id: 1
    disabled: false
    jsonData:
      replayUrl: http://127.0.0.1:12350
      lokiUid: <loki-datasource-uid>
      logSelector: '{source="faro"}'
    secureJsonData:
      replaySecret: $__file{/etc/grafana/telemetrykit-replay-secret}
```

As with any provisioned settings, Grafana writes them again every time it starts, so change them in the file rather than on the page.

### Brand assets

The player draws brand assets in place of the parts the apps leave out of a recording: logos, icon buttons and their colours. They come from two places on the replay server:

- **Defaults:** `REPLAY_ASSETS_DIR` (`assets.json` and its files), read-only, typically kept in your configuration repository.
- **Managed in Grafana:** organization admins upload files and edit entries under **Plugins → TelemetryKit Replay → Assets** (needs `REPLAY_GRAFANA_SECRET`). They are stored in `REPLAY_DATA_DIR/assets`. An entry or file saved there replaces the default of the same key or name, and removing it brings the default back.

Because they live on the replay server, not in Grafana's plugin settings, provisioning never overwrites them. **Download assets.json** on the Assets page gives the entries in use, to move into `REPLAY_ASSETS_DIR`.

An entry's fields:

| Field | Meaning |
|-------|---------|
| `file`, `fit` | A picture from the replay server (`.svg`, `.png`, `.webp`) and how it fills the element (`contain`, `cover`, `fill`, `scale-down`, `none`) |
| `url`, `fit` | Instead of `file`: an https address, for example a CDN. On a blocked element it is the picture. It also replaces resources in the recording's own CSS that a browser cannot load, such as an Electron window's `url(app://bundle/assets/Icons-Regular-Db9RwDq_.woff2)`: those are looked up by their file name without the build hash (key `Icons-Regular`), and `{ext}` in the entry's `url` stands for the recorded extension. Pin the CDN version to the one the app ships |
| `icon`, `background`, `color`, `border`, `borderRadius` | An icon from the player's set and the element's styles. On an element that cannot hold a child (a blocked `<img>`) the icon is drawn as its background |
| `classes` | CSS class names. A blocked element that names no `data-tk-asset` / `data-tk-id` entry gets this one when it, or its parent, has one of these classes. Useful for recordings made before the app tagged its images |
| `motion` | `bounce`: the element (named by its `data-tk-id`) hops three times when it appears, for example an arrow that asks to scroll. A native recording is a series of still pictures and catches such a movement only by chance |
| `light`, `dark` | Icon and styles for recordings in that theme (not `file`, `url`, `motion` or `classes`) |

A `url` entry makes every viewer's browser load that address from its host when it plays a recording that uses it. The standalone player page's Content Security Policy admits only the origins that `url` entries name, for images and fonts; inside Grafana, Grafana's own policy applies. The Assets page names a `url` entry's host but does not load it.

```json
{
  "app-logo": { "file": "logo.svg", "fit": "contain", "classes": ["sidebar-logo", "login-logo"] },
  "user-avatar": { "icon": "profile", "borderRadius": "50%", "classes": ["user-icon"] },
  "Framework7Icons-Regular": { "url": "https://cdn.jsdelivr.net/npm/framework7-icons@5.0.5/fonts/Framework7Icons-Regular.{ext}" }
}
```

### Native wireframe defaults

A native (Android, iOS) wireframe recording carries its own generic stylesheet. The player appends Material 3 defaults to it (`ReplayWireframe` in `public/session-logs.js`), in the recording's theme (`data-tk-theme`, else the background): a checkbox or radio row gets its indicator (outlined, filled with a check or dot when `tk-checked` / `tk-selected`), a narrow one is a filter chip with none, switches are M3 switches, `tk-btn-light` buttons are the filled pill (yellow container, dark text; dimmed when `tk-disabled`), other buttons are tonal, and a tall narrow card (a drawer) is opaque. Anything the recording styles inline wins. A button's icon goes beside its label, before it (after it for `chevron-right`), and alone when there is no label. They match only `.tk-*` nodes, so web recordings are unchanged.

Also, from the node's own style: a full-screen button (a drawer's dismiss target) is a transparent layer, or the translucent scrim when it records an inline rgba background, never a large icon; an icon in a button takes the node's inline `color`, else white on a dark and dark on a light background; a light page below a dark root colour whose title or buttons are light gets the dark app-bar band the recording does not carry (down to its scroll area); a button with no icon, no captured background and no filled `tk-btn-*` style (`tk-btn-light` aside) is a plain text button; and the theme is read from the innermost full-screen opaque container (the page), not the root's app-bar colour.

Built-in icon names (24×24 line icons; `data-tk-icon` or `icon` in `assets.json`): `back`, `close`, `add`, `add-circle`, `profile` (person in a circle), `person`, `settings`, `settings-filled`, `camera`, `monitor`, `delete`, `people`, `info`, `help`, `document`, `bug`, `globe`, `shield`, `speaker`, `lock`, `bell`, `bell-filled`, `check`, `chevron-right`, `menu`, `wifi`, `spinner`, `progress-ring` (the same ring standing still), `play-circle`, `photo-camera` (alias `camera-photo`), `smartphone` (alias `phone`), `film`, `sparkles`, `headphones`, `picture-in-picture`, `flashlight`, `flashlight-off`, `lightbulb`, `more-vert`, `minus`, `warning`, `chart`, `battery-alert`, `block`, `camera-switch`, `camera-off`, `gift`, `credit-card`, `moon`, `moon-filled`, `do-not-disturb`, `fullscreen`, `fullscreen-exit`, `grid`, `hearing`, `person-check`, `person-off`, `image`, `chevron-down`, `chevron-up`, `chevron-left`, `link`, `link-off`, `mail`, `mic`, `mic-off`, `music`, `bell-off`, `move`, `pause`, `play`, `refresh`, `stop`, `thermometer`, `volume-up`, `volume-down`, `volume-off`, `lock-open`, `eye`, `eye-off`, `zoom-in`, `zoom-out`, `logout`, and `signal-0` to `signal-4` (connection quality, in its own colours). An icon key the player has no glyph for is drawn as a soft grey disc (never an outline, which would look like a checkbox). Native libraries name an icon with one of these (`help` for How it works, `document` for legal information, `bug` for Report a problem, `globe` for language, `shield` for privacy and security).

## Development & Tests

```sh
npm ci
node --check server.js && node --check lib.js && node --check public/player.js && node --check public/session-logs.js && node --check grafana-plugin/module.js
npm test
```

## Releases

Releases are cut from the maintainers' Forgejo repository by Baby Zzz's Jenkins (`Libraries - Release`, `LIBRARY=replay`) using Conventional Commits since the last `vX.Y.Z` tag, updating `CHANGELOG.md`, `package.json`, `package-lock.json`, `grafana-plugin/plugin.json`, and `README.md`, then pushing the tag and creating the GitHub Release; GitHub Actions builds and attaches the release tarball, Grafana plugin zip, and `SHA256SUMS`.

## License

[ISC](LICENSE), Copyright (c) 2026 Baby Zzz's LLC.
