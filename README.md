# nooa-context (NOOA Context)

English | [简体中文](./README.zh-CN.md)

A zero-dependency, cache-safe model-driven context management and quantifiable telemetry plugin for **Google Antigravity IDE / Antigravity 2.0**, inspired by NVIDIA's **NOOA** (`NVIDIA-NeMo/labs-OO-Agents`) and *"Letting Models Manage Their Own Context: Where We Stand"* (`arXiv:2611.34147`).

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

Environment variables: `NOOA_CTX_MIN_ACTIVE_TOKENS`, `NOOA_CTX_ENVELOPE_TOKENS`, `NOOA_CTX_MODEL_WINDOW`, `NOOA_CTX_DELTA_VAR_TOKENS`, `NOOA_CTX_TOOL_VELOCITY_TOKENS`, `NOOA_CTX_DUP_RECLAIM_TOKENS`, `NOOA_CTX_MIN_COLD_RECLAIM_TOKENS`, `NOOA_CTX_TTL_SECONDS` (`auto` or seconds), `NOOA_CTX_COOLDOWN_TURNS`, `NOOA_CTX_MAX_RETRIES`, `NOOA_CTX_CACHE_HIT_WATERMARK_PCT`, `NOOA_CTX_PAUSED`, `NOOA_CTX_LANG`, `NOOA_CTX_DB_PATH`.

## Acknowledgements

- **NVIDIA NOOA & Paper (`arXiv:2611.34147`)**: [NVIDIA-NeMo/labs-OO-Agents](https://github.com/NVIDIA-NeMo/labs-OO-Agents) — *"Letting Models Manage Their Own Context: Where We Stand"* inspired the model-driven watermark, milestone archive/retrieve, and clean checkpoint relay architecture.
- **Antigravity-Context-Window-Monitor (MIT)**: [AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor) — The quantifiable telemetry layer (`lib/breakdown.mjs` & `sidecars/telemetry/`) adapts and trims its MIT-licensed Turn Diagnostics (`cold/partial/warm` & additive Antigravity token semantics), Context Window Breakdown model, and Antigravity Sidecar pattern, while intentionally omitting quota polling, CDP overlays, VSIX, Swarm tracking, and global rules editors to stay minimal and conflict-free alongside `agy-powertools`. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Installation

Requires **Node.js `>= 22.13.0`** (uses built-in unflagged `node:sqlite`).

### Option A: Clone directly into Antigravity Plugins (macOS / Linux / Windows)

```bash
git clone https://github.com/luw2007/nooa-context.git ~/.gemini/config/plugins/nooa-context
```

### Option B: Symlink from a local working copy (macOS / Linux)

```bash
git clone https://github.com/luw2007/nooa-context.git
ln -sfn "$(pwd)/nooa-context" ~/.gemini/config/plugins/nooa-context
```

### Verify

```bash
cd ~/.gemini/config/plugins/nooa-context
npm test
```

Once installed, Antigravity automatically loads the MCP tools (`nooa-context_nooa`), `PreInvocation` hook, skill (`/nooa-context`), and right-pane telemetry Sidecar (`NOOA Context` in the Auxiliary Pane).

## License

[MIT](./LICENSE)
