# Changelog

This changelog follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1]

### Companion Registry Review

- Adopted `agy-powertools-mods-nooa-context` as the plugin ID and replaced unsafe UI HTML sinks with safe DOM APIs.
- All language-server calls now validate literal loopback addresses, pin `localhost` to `127.0.0.1`, reject redirects, and use bounded request timeouts.
- Added regression tests for rejected hosts, redirect/CSRF leakage prevention, and guarded backend call sites.
- Corrected bilingual runtime and uninstall documentation: caller-specified transcript paths are not sandboxed, global rules and skills are read, custom DB paths and checkpoint/export artifact writes may live outside plugin data, and clipboard writes are disclosed.

### Added

- Warm-Window Compact Hint with `auto` (aggressive, balanced, or conservative profiles derived from cache TTL) and `manual` modes, plus closed-loop feedback in the Global view.
- Optional auto-archive of the source conversation after a Sidecar relay (`autoArchiveOnRelay`).
- Relay bridge from `/nooa-context new` in the PreInvocation hook to the running Sidecar, with automatic switching to the new conversation.
- The NOOA panel opens automatically on compact or relay.
- Redesigned Sidecar settings modal with optimistic UI and global scope.
- Compaction usage tracking.
- Community health files, issue and pull request templates, Dependabot, and EditorConfig.

### Changed

- Unified compaction prompts across the hook and Sidecar and improved relay handoffs.
- Auto-compact no longer sends messages; it only surfaces warm-window hints.
- Streamlined `rules/AGENTS.md`.
- MCP `serverInfo.version` is read from `package.json`.
- CI pins actions by SHA, uses a read-only token, and adds Windows runners, coverage thresholds, and `npm pack --dry-run`.

### Fixed

- The compact command uses the Antigravity slashCommand pill prefix.
- `/nc` subcommands accept an optional slash or pill prefix.
- Relay titles read `annotations.title` with `(1)..(n)` numbering and the post-error slash guard.
- Checkpoints preserve `ruled_out`.
- Aligned the Hero cold-window policy.

### Security

- The standalone Sidecar sends `X-Content-Type-Options`, `X-Frame-Options`, and `Content-Security-Policy`, rejects non-local `Host` headers (403), and returns 400 for malformed JSON bodies.

### Documentation

- Documented the six `NOOA_CTX_AUTO_*` variables and the database path resolution order.

## [0.1.0] - 2026-12-06

### Added

- Initial public release with MCP tools `nooa_status`, `nooa_archive`, `nooa_retrieve`, and `nooa_checkpoint`.
- Non-blocking PreInvocation governance hook (`envelope_notice` and `cold_window_piggyback`).
- Zero-token `/nooa-context` and `/nc` subcommands: `new`, `compact`, and `export`.
- Right-pane telemetry Sidecar with timeline, cache TTL pill, request anatomy, palettes, and English/Chinese UI.
- Per-model dynamic cache TTL estimation.
- `node:sqlite` FTS5 archive store with `LIKE` fallback.
- `tight`, `balanced`, and `relaxed` presets.

[Unreleased]: https://github.com/luw2007/nooa-context/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/luw2007/nooa-context/releases/tag/v0.1.0
