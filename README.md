# nooa-context (NOOA Context)

[![CI](https://github.com/luw2007/nooa-context/actions/workflows/ci.yml/badge.svg)](https://github.com/luw2007/nooa-context/actions/workflows/ci.yml) ![Node](https://img.shields.io/badge/node-%3E%3D22.13.0-339933?logo=node.js&logoColor=white) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE) ![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

English | [简体中文](./README.zh-CN.md)

A zero-dependency, cache-safe model-driven context management and quantifiable telemetry plugin for **Google Antigravity IDE / Antigravity 2.0**, inspired by NVIDIA's **NOOA** (`NVIDIA-NeMo/labs-OO-Agents`) and *"Letting Models Manage Their Own Context: Where We Stand"* (`arXiv:2611.34147`).

<table>
  <tr>
    <td align="center"><img src="./assets/sidecar-session.png" alt="NOOA Context Session Telemetry Sidecar" width="320" /><br /><sub>Session Budget, Cache Trend &amp; 100-Cell Request Anatomy</sub></td>
    <td align="center"><img src="./assets/sidecar-global.png" alt="NOOA Context Global Cache ROI View" width="320" /><br /><sub>Global Cache Hit ROI &amp; Cross-Session Overview</sub></td>
  </tr>
</table>

## Core Philosophy & Lineage

- **Model-Driven over Harness-Driven (NVIDIA NOOA Paradigm)**: Instead of rigid harness rules that blindly truncate tool outputs or force compaction on fixed schedules, `nooa-context` hands context governance back to the model via a lightweight Context API (`nooa_status`, `nooa_archive`, `nooa_retrieve`, `nooa_checkpoint`) paired with objective, non-blocking physical signals and full **semantic veto** authority.
- **Translated for Cloud Prefix Caching**: Original NOOA mid-history edits rely on local inference-engine Suffix KV Cache Reuse (e.g., SGLang). Cloud APIs only support prefix caching, where mutating middle turns causes cache thrashing. `nooa-context` translates NOOA into **strictly append-only trajectories** (`>=95%` warm hit rate), externalized SQLite FTS5 working memory, and high-ROI clean resets (`/compact` or Zero-Inference Recovery Pack relay). See [docs/CACHE_ANALYSIS.md](./docs/CACHE_ANALYSIS.md).
- **Clear Ecosystem Boundary (Session Lifecycle, Not Tool-Call Interception)**:
  - Upstream search (`agy-fast`, `argo`), `PreToolUse` I/O guards (`context-mode`, `agy-tune`), and shell compressors (`rtk`) constrain *single-step* I/O bloat.
  - `nooa-context` stays strictly out of `PreToolUse` interception and owns **session-level lifecycle & Prompt Cache economics**: real `transcript.jsonl` bill attribution, milestone memory, and deciding *when* to continue, archive, or relay cleanly.

## Why `nooa-context`?

- **Composable & Conflict-Free**: Leaves `context-mode`, `agy-powertools`, `agy-fast`, and `rtk` untouched. Pair single-step I/O guards with `nooa-context` for session-level budget awareness, milestone archiving, clean checkpoint relay, and quantifiable per-request context drill-down.
- **Zero Prompt Cache Thrashing**: Keeps the main conversation strictly append-only (`>=95%` warm cache hit rate) and stays silent (`{}`) below the active-token floor and during cooldowns.

## Architecture

```mermaid
flowchart LR
  IDE["Antigravity IDE"] -->|"PreInvocation"| Hook["hooks/pre-invocation.mjs"]
  IDE -->|"MCP stdio"| MCP["server.mjs"]
  IDE -->|"Aux pane"| Sidecar["sidecars/telemetry/server.mjs"]
  Hook --> Lib["lib/*.mjs engines"]
  MCP --> Lib
  Sidecar --> Lib
  Lib -->|"read-only"| Transcript[("transcript.jsonl")]
  Lib --> Store[("nooa-context.db + settings.json")]
  Hook -.->|"relay"| LS["Local Antigravity language server"]
  MCP -.->|"relay"| LS
  Sidecar -.->|"relay"| LS
```

1. **Telemetry, Multi-Track & Dynamic TTL Engine (`lib/transcript.mjs`, `lib/breakdown.mjs`, `lib/ttl-estimator.mjs`)**: Reads `transcript.jsonl` / `transcript_full.jsonl` to compute exact `activeContextTokens = input_tokens + cache_read_tokens`, per-track Orchestrator (`Plan` / `Exec`) and model-switch attribution, empirical per-model Prompt Cache TTL via recency-weighted PAV survival regression, range-aware duplicate `read_file` detection, and 5-category + per-tool request breakdown scaled against the model window.
2. **Quantifiable History Sidecar (`sidecars/telemetry/`)**: Zero-dependency Antigravity Sidecar living exclusively in the Right Auxiliary Pane (`AUX_PANE`, keeping the left sidebar clean), rendering a Budget Hero Card, live Cache TTL countdown pill, dual-axis interactive SVG timeline (`Active Context` + `Cache Hit %`), 100-cell window dot matrix, localized English / Chinese UI with automatic locale detection, 5 MIT color palettes with host theme auto-sync, global/per-session strategy presets, and click-to-drill-down Request Anatomy.
3. **Configurable Non-Blocking Governance Hook (`hooks/pre-invocation.mjs`, `lib/config.mjs`)**: Stays silent (`{}`) below `minActiveTokens` and during cooldowns; emits non-blocking `<nooa_context_signal>` notices only on configurable soft-envelope crossings (`envelope_notice`) or TTL-expired cold windows with reclaimable bloat (`cold_window_piggyback`), with full semantic veto rules, retry caps, and zero-inference offline recovery packs.
4. **SQLite FTS5 Archive & Checkpoint Store (`lib/store.mjs`)**: Zero-dependency `node:sqlite` WAL store for signal compliance state, FTS5-indexed milestone summaries (with automatic multi-token `LIKE` fallback on Node builds without FTS5), and LSM-merged checkpoints.
5. **MCP Server (`server.mjs`)**: Exposes `nooa_status`, `nooa_archive`, `nooa_retrieve`, and `nooa_checkpoint`.

## Slash Subcommands

Trigger the three Sidecar Hero actions directly from chat at **0 model tokens** via `PreInvocation` interception (supports `/nooa-context`, short alias `/nc`, and Antigravity slash-pill syntax; `compact` and `export` auto-copy to the system clipboard on macOS, Windows, and Linux when clipboard utilities are present).

| Command | Short Alias | Sidecar Button | Action |
| :--- | :--- | :--- | :--- |
| `/nooa-context new` | `/nc new` | `Relay` | Build zero-inference recovery pack and start a clean new conversation via `ConversationService/CreateConversation` |
| `/nooa-context compact` | `/nc compact` | `/compact` | Copy a host `/compact` command with handoff priorities and available NOOA references |
| `/nooa-context export` | `/nc export` | `Export` | Save and auto-copy the full LSM-merged markdown handoff pack |

The slash hook and Sidecar copy button share one set of summary instructions, and the optional Warm-Window Compact Hint surfaces timely copy/relay banners in the Sidecar without auto-sending messages. Antigravity still owns compression; NOOA only supplies guidance. Relay and export are generated locally without inference: recent user quotes and recorded results point back to the transcript, while checkpoints and archives are historical evidence, not new authorization.

## Strategy Presets & Configuration

Configurable via Sidecar UI (`POST /api/config`, global or per-session override), `settings.json`, or `NOOA_CTX_*` environment variables:

| Preset | Governance Floor (`minActiveTokens`) | Soft Reminder (`envelopeTokens`) | Archive Step (`deltaVarTokens`) | Tool Velocity / Dup Read / Cooldown / Cold Reclaim |
| :--- | :--- | :--- | :--- | :--- |
| `tight` | `120K` | `180K` | `30K` | `8K/turn` · `4K` · `5 turns` · `18K` |
| `balanced` (default) | `250K` | `350K` | `50K` | `12K/turn` · `8K` · `8 turns` · `30K` |
| `relaxed` | `300K` | `460K` | `80K` | `20K/turn` · `15K` · `12 turns` · `50K` |

Environment variables: `NOOA_CTX_MIN_ACTIVE_TOKENS`, `NOOA_CTX_ENVELOPE_TOKENS`, `NOOA_CTX_MODEL_WINDOW`, `NOOA_CTX_DELTA_VAR_TOKENS`, `NOOA_CTX_TOOL_VELOCITY_TOKENS`, `NOOA_CTX_DUP_RECLAIM_TOKENS`, `NOOA_CTX_MIN_COLD_RECLAIM_TOKENS`, `NOOA_CTX_TTL_SECONDS` (`auto` or seconds), `NOOA_CTX_COOLDOWN_TURNS`, `NOOA_CTX_MAX_RETRIES`, `NOOA_CTX_CACHE_HIT_WATERMARK_PCT`, `NOOA_CTX_PAUSED`, `NOOA_CTX_LANG`, `NOOA_CTX_DB_PATH`, `NOOA_CTX_AUTO_ARCHIVE_ON_RELAY`, `NOOA_CTX_AUTO_COMPACT`, `NOOA_CTX_AUTO_COMPACT_MODE`, `NOOA_CTX_AUTO_COMPACT_PROFILE`, `NOOA_CTX_AUTO_COMPACT_MIN_TURNS`, `NOOA_CTX_AUTO_COMPACT_MAX_IDLE_SEC`.

Environment variables override Sidecar / `settings.json` values (precedence: env > per-session override > global `settings.json` > defaults).

- `NOOA_CTX_AUTO_ARCHIVE_ON_RELAY`: Boolean, default `false`; archive the source conversation after a successful Sidecar relay (global only).
- `NOOA_CTX_AUTO_COMPACT`: Boolean, default `false`; enable the Warm-Window Compact Hint (never sends messages).
- `NOOA_CTX_AUTO_COMPACT_MODE`: `auto` (default) or `manual`.
- `NOOA_CTX_AUTO_COMPACT_PROFILE`: `aggressive`, `balanced` (default), or `conservative`; `auto` mode only. Thresholds are derived from the cache TTL.
- `NOOA_CTX_AUTO_COMPACT_MIN_TURNS`: Minimum turns since the last compaction in `manual` mode only: `1`–`100`, default `6`.
- `NOOA_CTX_AUTO_COMPACT_MAX_IDLE_SEC`: Maximum idle time still treated as warm in `manual` mode only: `60`–`86400` seconds, default `1800`.

Booleans accept `true/false/1/0/yes/no/on/off`.

`NOOA_CTX_DB_PATH` sets the SQLite database path. If unset, the plugin uses `$PLUGIN_DATA/nooa-context.db` when the basename of `PLUGIN_DATA` matches this plugin's manifest `name` (or `nooa-context` / `agy-powertools-mods-nooa-context`). Otherwise it uses the first existing `~/.gemini/<product>/plugin_data/<plugin-dir>/nooa-context.db`, checking `antigravity`, `antigravity-ide`, then `antigravity-cli`. If none exists, it uses `~/.nooa-context/nooa-context.db`.

## Acknowledgements

- **NVIDIA NOOA & Paper (`arXiv:2611.34147`)**: [NVIDIA-NeMo/labs-OO-Agents](https://github.com/NVIDIA-NeMo/labs-OO-Agents) — *"Letting Models Manage Their Own Context: Where We Stand"* inspired the model-driven watermark, milestone archive/retrieve, and clean checkpoint relay architecture.
- **Antigravity-Context-Window-Monitor (MIT)**: [AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor) — The quantifiable telemetry layer (`lib/breakdown.mjs` & `sidecars/telemetry/`) adapts and trims its MIT-licensed Turn Diagnostics (`cold/partial/warm` & additive Antigravity token semantics), Context Window Breakdown model, and Antigravity Sidecar pattern, while intentionally omitting quota polling, CDP overlays, VSIX, Swarm tracking, and global rules editors to stay minimal and conflict-free alongside `agy-powertools`. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Installation

Requires **Node.js `>= 22.13.0`** (uses built-in unflagged `node:sqlite`).

### Option A: Install from GitHub Release tarball (recommended, verified SHA-256)

Download `nooa-context-<version>.tgz` and `SHA256SUMS` from [Releases](https://github.com/luw2007/nooa-context/releases), verify the checksum, and extract into the sibling plugin directory (never into `agy-powertools/`):

```bash
shasum -a 256 -c SHA256SUMS
mkdir -p ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
tar -xzf nooa-context-<version>.tgz --strip-components=1 -C ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
```

### Option B: Clone directly into Antigravity Plugins (macOS / Linux / Windows — Agy Powertools Companion compatible)

```bash
git clone https://github.com/luw2007/nooa-context.git ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
```

### Option C: Symlink from a local working copy (macOS / Linux local development only)

> Note: Agy Powertools' companion scanner skips symlinks by design; use Option A or Option B (a regular directory) for Powertools companion discovery.

```bash
git clone https://github.com/luw2007/nooa-context.git
ln -sfn "$(pwd)/nooa-context" ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
```

### Verify (git clone installs)

Release tarballs omit `tests/` to stay lightweight; run the full test suite from a `git clone` install:

```bash
cd ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
npm test
```

Once installed, Antigravity automatically loads the MCP tools (`agy-powertools-mods-nooa-context_nooa`), `PreInvocation` hook, skill (`/nooa-context`), and right-pane telemetry Sidecar (`NOOA Context` in the Auxiliary Pane).

## Troubleshooting

- If `node:sqlite` is unavailable, check `node --version`. Node 22.13.0 or later is required.
- `ExperimentalWarning: SQLite is an experimental feature` is expected on Node 22.
- Without FTS5, archive searches automatically use `LIKE`.
- The hook stays silent below `minActiveTokens`, during cooldown, or when `NOOA_CTX_PAUSED=true`.
- If a Sidecar setting does not stick, check for an environment variable overriding it.
- Clipboard support on Linux requires `wl-copy`, `xclip`, or `xsel`.
- To debug the UI in a browser, run `node sidecars/telemetry/server.mjs` and open http://127.0.0.1:8766. Set `PORT` to change the port. Only `127.0.0.1` and `localhost` Host headers with that port are accepted.
- To locate the data directory, follow the `NOOA_CTX_DB_PATH` resolution order in [configuration](#strategy-presets--configuration); state is stored beside the database.

## Runtime Scope, Permissions & Network

- **Registered Components**:
  - **MCP Server**: `agy-powertools-mods-nooa-context_nooa` (`server.mjs`, stdio).
  - **Hook**: `PreInvocation` (`hooks/pre-invocation.mjs`).
  - **Sidecar**: Right Auxiliary Pane (`AUX_PANE`) telemetry panel (`sidecars/telemetry/server.mjs`), rendered with safe DOM APIs (no `innerHTML` / `eval`).
  - **Skill & Rules**: `/nooa-context` (`skills/nooa-context/SKILL.md`) and `rules/AGENTS.md`.
- **Local Paths Read (Read-Only)**:
  - Antigravity session transcripts (`~/.gemini/<product>/brain/<conversation-id>/.system_generated/logs/transcript*.jsonl`, respecting `AGY_HOME` and `ANTIGRAVITY_APP_DATA_DIR`). Explicit `nooa_status.transcript_path`, hook `transcriptPath`, and `conversationId` resolution are strictly sandboxed to Antigravity `brain/` directories, accepting only `transcript.jsonl` or `transcript_full.jsonl` and rejecting path traversal or symlink escapes (preferring a sibling `transcript_full.jsonl` inside the same directory if present).
  - Global and workspace rules (`~/AGENTS.md`, `~/.gemini/GEMINI.md`, workspace `AGENTS.md` / `GEMINI.md`, installed plugins' `rules/`) and skill files (`~/.agents/skills`, `~/.gemini/skills`, `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, workspace `.agents/skills`, installed plugins' `skills/`). Skill files are read to extract frontmatter for static prefix attribution. `AGY_HOME` / `AGY_AGENTS_HOME` can override the global roots.
  - Workspace Git status: when building zero-inference recovery packs, if transcript file paths resolve to a single local Git repository, the plugin runs read-only `git --no-optional-locks -c core.fsmonitor=false -C <repoRoot> status --short --branch`.
  - Never modifies `app.asar`, Antigravity installation binaries, `agy-powertools/` files, or OS keyrings / OAuth tokens.
- **Local Paths Written**:
  - State is stored beside the database (`$PLUGIN_DATA`, `~/.gemini/<product>/plugin_data/<plugin-id>/`, or `~/.nooa-context/`): `nooa-context.db` (including SQLite WAL/SHM files), `settings.json`, `ttl-history-cache.json`, `slash-dedup.json`, `recovery/`, and `relay-bridge/`. `NOOA_CTX_DB_PATH` may select a directory outside these defaults.
  - **External writes (sandboxed to `brain/`)**: `nooa_checkpoint.artifact_dir` writes `<artifact_dir>/scratch/nooa-context-checkpoint.md`; `/nc export` and `/nc new` fallback write `<artifactDirectoryPath>/scratch/nooa-context-export.md` when the host supplies a valid `brain/` artifact directory, otherwise they fall back to `recovery/<conversation-id>.md` beside the database. Paths or symlinks outside Antigravity `brain/` directories are rejected (`nooa_checkpoint` returns an error; hook export/fallback falls back to `recovery/`). These files contain conversation-derived content, may overwrite matching names, and are not automatically removed on uninstall.
  - Slash commands may copy export/recovery text or a compact command to the OS clipboard using `pbcopy`, `clip`, `wl-copy`, `xclip`, or `xsel`.
- **Network Requests**:
  - **Zero external / internet outbound requests** and no remote code fetching.
  - All language-server calls connect directly via `node:http` sockets (`agent: false`) to literal loopback authorities (`127.x.x.x`, `[::1]`, or `localhost` pinned to `127.0.0.1`), bypassing `HTTP_PROXY` / `NODE_USE_ENV_PROXY`, allowlisting only the four `ConversationService` RPCs, enforcing bounded timeouts, and rejecting redirects. Invalid destinations fail before any request or CSRF header is sent. Calls to `ANTIGRAVITY_LS_ADDRESS` list/read conversations, create relay conversations, or optionally archive the source; host-provided CSRF tokens remain in memory. Relay creation hands context to the host, whose own model/network behavior is outside this plugin's zero-outbound claim.
  - The standalone Sidecar binds only to `127.0.0.1` and enforces local `Host` / `Origin` checks.

## Uninstall

1. Remove `~/.gemini/config/plugins/agy-powertools-mods-nooa-context` (or legacy `~/.gemini/config/plugins/nooa-context`).
2. To also remove stored data, optionally delete the directory containing `nooa-context.db` (see [configuration](#strategy-presets--configuration)). It also holds `settings.json`, `ttl-history-cache.json`, `slash-dedup.json`, `recovery/`, and `relay-bridge/`.
3. Optionally remove only the plugin-generated `scratch/nooa-context-checkpoint.md` and `scratch/nooa-context-export.md` files from artifact directories you used; deleting the plugin/data directory does not remove them. Review or back them up first, and do not delete unrelated artifacts. Clear the clipboard if it contains sensitive exported text.
4. Restart Antigravity.

[Contributing](./CONTRIBUTING.md) / [Security](./SECURITY.md) / [Changelog](./CHANGELOG.md)

## License

[MIT](./LICENSE)
