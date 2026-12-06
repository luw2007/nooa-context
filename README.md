# nooa-context (NOOA Context)

A zero-dependency, cache-safe model-driven context management & quantifiable telemetry plugin for **Google Antigravity IDE / Antigravity 2.0**, paying tribute to NVIDIA's **NOOA** (`NVIDIA-NeMo/labs-OO-Agents`) and *"Letting Models Manage Their Own Context: Where We Stand"* (`arXiv:2611.34147`).

## Core Philosophy & Lineage

- **Model-Driven over Harness-Driven (NVIDIA NOOA Paradigm)**: Rather than relying on rigid harness rules that blindly truncate tool outputs or force compaction on fixed schedules, `nooa-context` hands context governance back to the model via a lightweight Context API (`nooa_status`, `nooa_archive`, `nooa_retrieve`, `nooa_checkpoint`) paired with objective, non-blocking physical signals and full **semantic veto** authority.
- **Translated for Cloud Prefix Caching**: Original NOOA mid-history edits rely on local inference-engine Suffix KV Cache Reuse (e.g., SGLang). Cloud APIs only support prefix caching, where mutating middle turns causes cache thrashing. `nooa-context` translates NOOA into **strictly append-only trajectories** (`>=95%` warm hit rate), externalized SQLite FTS5 working memory, and high-ROI clean resets (`/compact` or Zero-Inference Recovery Pack relay). See [docs/CACHE_ANALYSIS.md](./docs/CACHE_ANALYSIS.md).
- **Clear Ecosystem Boundary (Session Lifecycle, Not Tool-Call Interception)**:
  - Upstream search (`agy-fast`, `argo`), `PreToolUse` I/O guards (`context-mode`, `agy-tune`), and shell compressors (`rtk`) constrain *single-step* I/O bloat.
  - `nooa-context` stays strictly out of `PreToolUse` interception and owns **session-level lifecycle & Prompt Cache economics**: real `transcript.jsonl` bill attribution, milestone memory, and deciding *when* to continue, archive, or relay cleanly.

## Why `nooa-context`?

- **Composable & Conflict-Free**: Leaves `context-mode`, `agy-powertools`, `agy-fast`, and `rtk` untouched. Pair single-step I/O guards with `nooa-context` for session-level budget awareness, milestone archiving, clean checkpoint relay, and quantifiable per-request context drill-down.
- **Zero Prompt Cache Thrashing**: Keeps the main conversation strictly append-only (`>=95%` warm cache hit rate) and stays silent (`{}`) below the active-token floor and during cooldowns.

## Architecture

1. **Telemetry & Breakdown Engine (`lib/transcript.mjs`, `lib/breakdown.mjs`)**: Reads `transcript.jsonl` / `transcript_full.jsonl` to compute exact `activeContextTokens = input_tokens + cache_read_tokens`, per-turn `cold / partial / warm` cache classification, cache invalidation breaks, range-aware duplicate `read_file` detection, and per-request 5-category + per-tool internal attribution.
2. **Quantifiable History Sidecar (`sidecars/telemetry/`)**: Zero-dependency Antigravity Sidecar living exclusively in the Right Auxiliary Pane (`AUX_PANE`, keeping the left sidebar clean), rendering a Budget Hero Card, Cache TTL pill, dual-axis SVG timeline (`Active Context` + `Cache Hit %`), global/per-session strategy presets & fine-grained threshold controls, and click-to-drill-down Request Anatomy.
3. **Configurable Multi-Modal Governance Hook (`hooks/pre-invocation.mjs`, `lib/config.mjs`)**: Emits non-blocking `<nooa_context_signal>` notices only above the configurable active-context floor (`minActiveTokens`) with semantic veto rules, cooldown backoff, and zero-inference offline recovery packs. Silent (`{}`) below the floor and during cooldown.
4. **SQLite FTS5 Archive & Checkpoint Store (`lib/store.mjs`)**: Zero-dependency `node:sqlite` store for signal state, tagged milestone summaries, and LSM-merged checkpoints.
5. **MCP Server (`server.mjs`)**: Exposes `nooa_status`, `nooa_archive`, `nooa_retrieve`, and `nooa_checkpoint`.

## Slash Subcommands

Trigger the three Sidecar Hero actions directly from chat at **0 tokens / 0 reads** via `PreInvocation` interception (supports both `/nooa-context` and the short alias `/nc`; `compact` and `export` auto-copy to clipboard on macOS). When context crosses high-water or cold-window thresholds, `PostInvocation` also renders a 1-line zero-token status bar (`systemMessage: ""`) right above the input box.

| Command | Short Alias | Sidecar Button | Action |
| :--- | :--- | :--- | :--- |
| `/nooa-context new` | `/nc new` | 新开对话 (`Relay`) | Build zero-inference recovery pack and start a clean new conversation via `ConversationService/CreateConversation` |
| `/nooa-context compact` | `/nc compact` | `/compact` | Generate & auto-copy a ready-to-run `/compact` command anchored on NOOA archives and duplicate-read diagnostics |
| `/nooa-context export` | `/nc export` | 导出 (`Export`) | Save & auto-copy the full LSM-merged markdown handoff pack |

## Strategy Presets & Configuration

Configurable via Sidecar UI (`POST /api/config`, global or per-session override), `settings.json`, or `NOOA_CTX_*` environment variables:

| Preset | Governance Floor (`minActiveTokens`) | Soft Reminder (`envelopeTokens`) | Archive Step (`deltaVarTokens`) | Tool Velocity / Dup Read / Cooldown / Cold Reclaim |
| :--- | :--- | :--- | :--- | :--- |
| `tight` | `120K` | `180K` | `30K` | `8K/turn` · `4K` · `5 turns` · `18K` |
| `balanced` (default) | `250K` | `350K` | `50K` | `12K/turn` · `8K` · `8 turns` · `30K` |
| `relaxed` | `300K` | `460K` | `80K` | `20K/turn` · `15K` · `12 turns` · `50K` |

Environment variables: `NOOA_CTX_MIN_ACTIVE_TOKENS`, `NOOA_CTX_ENVELOPE_TOKENS`, `NOOA_CTX_MODEL_WINDOW`, `NOOA_CTX_DELTA_VAR_TOKENS`, `NOOA_CTX_TOOL_VELOCITY_TOKENS`, `NOOA_CTX_DUP_RECLAIM_TOKENS`, `NOOA_CTX_MIN_COLD_RECLAIM_TOKENS`, `NOOA_CTX_TTL_SECONDS`, `NOOA_CTX_COOLDOWN_TURNS`, `NOOA_CTX_DB_PATH`.

## Acknowledgements & Tribute（致敬与开源鸣谢）

- **NVIDIA NOOA & Paper (`arXiv:2611.34147`)**: [NVIDIA-NeMo/labs-OO-Agents](https://github.com/NVIDIA-NeMo/labs-OO-Agents) — *"Letting Models Manage Their Own Context: Where We Stand"* inspired the model-driven watermark, milestone archive/retrieve, and clean checkpoint relay architecture.
- **Antigravity-Context-Window-Monitor (MIT)**: [AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor) — The quantifiable telemetry layer (`lib/breakdown.mjs` & `sidecars/telemetry/`) directly adapts and trims its MIT-licensed Turn Diagnostics (`cold/partial/warm` & additive Antigravity token semantics), Context Window Breakdown model, and Antigravity Sidecar pattern, while intentionally omitting quota polling, CDP overlays, VSIX, Swarm tracking, and global rules editors to stay minimal and conflict-free alongside `agy-powertools`. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Installation (Symlink into Antigravity Plugins)

```bash
git clone https://github.com/<your-username>/nooa-context.git
ln -sfn "$(pwd)/nooa-context" ~/.gemini/config/plugins/nooa-context
```

Requires Node.js `>= 22.0.0` (uses built-in `node:sqlite`).

## License

[MIT](./LICENSE)
