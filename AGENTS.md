# AGENTS.md

Instructions for coding agents (and humans) working on TelemetryKit Replay.

## Commits
- Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `ci:`, `build:`, `chore:`; `!` for breaking).
- **No `Co-Authored-By` or other trailers** in commit messages, whatever a tool's default is.
- Keep commits focused.

## Code
- Plain Node.js ES modules (`>= 20`), zero runtime dependencies other than `rrweb-player` (pinned exact version in `package.json`).
- Nothing app-specific in this repository: realms/issuers, allowed clients/origins, static brand assets, and `assets.json` overrides come from environment variables and `REPLAY_ASSETS_DIR`.
- Privacy first: keep the server-side chunk tripwires (`checkChunk` in `lib.js`) failing closed against JWTs, base64 raster images, video/audio data URIs, and plugin/custom events. Never weaken CSP or path-traversal checks.

## Checks
- `node --check server.js && node --check lib.js && node --check public/player.js && node --check grafana-plugin/module.js`
- `npm test` must pass with 0 failures.
