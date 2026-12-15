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
- `node --check server.js && node --check lib.js && node --check public/player.js && node --check public/session-logs.js && node --check public/asset-config.js && node --check grafana-plugin/module.js`
- `npm test` must pass with 0 failures.
- CI: GitHub Actions (`.github/workflows/ci.yml`).

## Releases
- Development happens on the maintainers' own Git server; GitHub is the public mirror. Releases are cut there by a
  release job, never on GitHub: it derives the next version from the Conventional Commits since the last `vX.Y.Z` tag
  (`feat` bumps the minor version, `fix`/`perf` the patch; before 1.0 a breaking `!` bumps the minor), writes the
  `CHANGELOG.md` section and updates the versions in `package.json`, `package-lock.json`, `grafana-plugin/plugin.json`,
  and any version strings marked `x-release-please-version` / `x-release-please-start-version`, commits
  `chore(release): vX.Y.Z [skip ci]`, tags, runs the tests and, after an approval, pushes to GitHub and creates the
  GitHub Release with the notes.
- On GitHub, `.github/workflows/release.yml` runs on the published release, verifies the manifest versions and tests,
  and attaches `telemetrykit-replay-vX.Y.Z.tar.gz`, `telemetrykit-replay-grafana-plugin-vX.Y.Z.zip`, and `SHA256SUMS`.
- Don't edit versions or the changelog by hand, and keep the version markers.
- Contributions on GitHub are welcome as pull requests; maintainers bring merged changes into the main repository.
