# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.10.0] - 2026-12-31

### Added
- the session list and the player show the TelemetryKit version that recorded
- an element can hop when it appears (motion: bounce in assets.json)

### Fixed
- Apple recordings without made-up outlines and discs, wrapped texts, filled bell and moon, no mouse pointer
- Apple buttons without made-up colours, an icon before the button's text, symbols in their recorded size

## [0.9.1] - 2026-12-31

### Fixed
- the round watch always has its button above the crown, and a ring that stands still
- volume-down, lock-open, chevron-left and connection quality icons, and no disc behind an icon

## [0.9.0] - 2026-12-30

### Added
- draw swipes, drags, pinches and holds

## [0.8.0] - 2026-12-30

### Added
- presses of the device's own buttons on the drawn phone or watch

## [0.7.1] - 2026-12-30

### Fixed
- Grafana's header and menu when the player's address is opened directly

## [0.7.0] - 2026-12-30

### Added
- round and square watch frames

## [0.6.3] - 2026-12-28

### Fixed
- unknown icons no longer look like checkboxes, and a readable control bar

## [0.6.2] - 2026-12-17

### Fixed
- icons for every glyph the native apps use, outlined square for unknown keys

## [0.6.1] - 2026-12-17

### Fixed
- scrims, icon contrast, text buttons and the theme of native recordings

## [0.6.0] - 2026-12-17

### Added
- native wireframe defaults for checkboxes, radios, switches and buttons

## [0.5.0] - 2026-12-17

### Added
- auto refresh and relative time ranges for the session list, as on a Grafana dashboard

## [0.4.0] - 2026-12-17

### Added
- CDN url and class matching for brand assets; icons on blocked images

## [0.3.0] - 2026-12-15

### Changed
- Grafana proxies the player; connection settings and brand assets on the replay server (breaking)

### Fixed
- route patterns player/* and manage/*, load the player page as index.html

## [0.2.0] - 2026-12-15

### Added
- mirror the player's navigation into Grafana's URL
- session logs panel, light/dark brand assets and an Assets configuration page in Grafana

## [0.1.1] - 2026-12-14

Maintenance release.

## [0.1.0] - 2026-12-13

### Added
- Self-hosted `rrweb` v2 session replay ingest service (`server.js`, `lib.js`) with OIDC/Keycloak RS256 session handshake, HMAC-SHA256 upload tokens, gzip chunk storage, retention sweeps, Keep/Unkeep, per-issuer sample rates (`REPLAY_SAMPLE_RATES`), and fail-closed privacy tripwires.
- Paginated session replay browser and player (`public/`) with date/platform/environment filters, translucent fingertip touch indicators, CSS phone frame for mobile sessions, dynamic portrait ↔ landscape switching, instant `skipInactive`, built-in `data-tk-icon` SVGs, and server-side `assets.json` overrides (`REPLAY_ASSETS_DIR`).
- Zero-build Grafana 13+ App Plugin (`grafana-plugin/`, `telemetrykit-replay-app`).
- GitHub Actions CI and release artifact packaging workflows.
