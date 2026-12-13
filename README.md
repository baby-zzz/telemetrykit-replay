# TelemetryKit Replay

Self-hosted, privacy-first `rrweb` v2 session replay ingest service, player UI, and zero-build Grafana App Plugin—designed as the companion backend for [TelemetryKit Android](https://github.com/baby-zzz/telemetrykit-android), [TelemetryKit Swift](https://github.com/baby-zzz/telemetrykit-swift), and web `@rrweb/record` clients.

## Features
- **Zero external database:** Stores gzipped `rrweb` v2 chunks on disk with automatic retention sweeps and optional per-session Keep/Unkeep (with a configurable kept-bytes budget).
- **Authenticated ingest:** Verifies RS256 OIDC/Keycloak Bearer tokens once per session (`POST /ingest/session`), issues short-lived HMAC-SHA256 upload tokens, and accepts gzipped chunks at `POST /ingest/chunk?seq=N`.
- **Fail-closed privacy tripwires:** Rejects chunks containing JWTs, base64 raster images, video/audio data URIs, or custom/plugin events.
- **Per-issuer sample rates:** Supports `REPLAY_SAMPLE_RATE` plus per-issuer overrides (`REPLAY_SAMPLE_RATES=<issuer>=<rate>`) keyed by the verified JWT `iss`, plus `REPLAY_ALWAYS_RECORD` for testers.
- **Mobile & web player UI (`public/`):**
  - Paginated session browser (newest first) with date range (`From`/`To` + `24h`/`7d`/`All`), platform, environment, user, and kept filters.
  - Translucent fingertip touch indicators, CSS phone frame for `ios`/`android` sessions, dynamic portrait ↔ landscape switching, and instant inactive-gap skipping.
  - Built-in 24×24 SVG icon rendering for `data-tk-icon` plus configurable server-side `assets.json` logo/icon/style overrides (`REPLAY_ASSETS_DIR`) so clients never send image bytes.
- **Grafana App Plugin (`grafana-plugin/`):** Zero-build Grafana 13+ App Plugin (`telemetrykit-replay-app`) adding a **Session Replay** entry to Grafana's main sidebar that embeds `/replay/` on the same origin.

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

## Grafana App Plugin

Copy `grafana-plugin/` to `/var/lib/grafana/plugins/telemetrykit-replay-app/`, enable it in `grafana.ini`:

```ini
[plugins]
allow_loading_unsigned_plugins = telemetrykit-replay-app
```

and provision it using `grafana-plugin/provisioning.example.yaml` in `/etc/grafana/provisioning/plugins/`.

## Development & Tests

```sh
npm ci
npm test
```
