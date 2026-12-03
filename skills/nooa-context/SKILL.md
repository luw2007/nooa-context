---
name: nooa-context
description: Cache-safe model-driven context management for Antigravity IDE (inspired by NVIDIA NOOA, arXiv:2611.34147). Inspect live context tokens and Prompt Cache hit rates, archive milestone summaries with raw pointers, retrieve archived facts on demand, and save structured checkpoints for clean relay or /compact.
---

# NOOA Context (`nooa-context`)

`nooa-context` adapts NVIDIA's model-driven context management paradigm (`NVIDIA-NeMo/labs-OO-Agents`, `arXiv:2611.34147`) to cloud prefix-cached agents without sacrificing Prompt Cache hit rates.

## Tools (`nooa-context_nooa`)

1. **`nooa_status`**: Returns live `activeContextTokens`, `variableTokens` / `ΔN_var`, live physical `regime`, `idleSecondsNow`, break-even turns `K*`, `latestCacheHitRate`, `sessionWarmHitRate`, detected `cacheBreaks`, compliance rate (`acked/sent`), archived tags, and latest checkpoint.
2. **`nooa_archive`**: Stores a dense milestone summary plus `raw_pointers` (`file:L1-L50`, child conversation IDs) under a semantic `tag` in SQLite FTS5, and acknowledges pending signals while refreshing the `ΔN_var` anchor.
3. **`nooa_retrieve`**: Retrieves archived milestones by exact `tag`, `query` (FTS5 BM25 + `LIKE` fallback), or lists recent archives (`all_sessions: true` supported).
4. **`nooa_checkpoint`**: Automatically merges all chronological session `archives` (LSM High-Recall Ledger) with tail state (`goal`, `verified_invariants`, `ruled_out`, `changed_files`, `archive_tags`, `next_action`), saves to SQLite, optionally writes `<artifact_dir>/scratch/nooa-context-checkpoint.md`, and optionally starts a fresh conversation via `ConversationService/CreateConversation` when `relay: true`.

## Configuration Environment Variables (or Sidecar UI Settings)

- `NOOA_CTX_MIN_ACTIVE_TOKENS`: Minimum active context tokens required before `incremental_archive` or `cold_window_piggyback` governance signals can fire (default: `250000`; set `0` to disable floor).
- `NOOA_CTX_ENVELOPE_TOKENS`: Configurable non-blocking soft reminder line in tokens (default: `350000` for `500K`-class models; set `0` to disable; never hard-blocks).
- `NOOA_CTX_MODEL_WINDOW`: Nominal model context window in tokens (default: `500000`).
- `NOOA_CTX_DELTA_VAR_TOKENS`: Incremental variable-context archive cadence (default: `50000`).
- `NOOA_CTX_TOOL_VELOCITY_TOKENS`: 5-turn average tool-output velocity threshold in tokens/turn (default: `12000`; `0` to disable).
- `NOOA_CTX_DUP_RECLAIM_TOKENS`: Overlapping duplicate `read_file` reclaimable threshold in tokens (default: `8000`; `0` to disable).
- `NOOA_CTX_MIN_COLD_RECLAIM_TOKENS`: Minimum reclaimable tokens for cold-window piggyback (default: `30000`).
- `NOOA_CTX_TTL_SECONDS`: Prompt cache TTL threshold in seconds (default: `300`).
- `NOOA_CTX_COOLDOWN_TURNS`: Silent backoff turns after an unacknowledged signal (default: `8`).
- `NOOA_CTX_DB_PATH`: Override SQLite database path (default: `$PLUGIN_DATA/nooa-context.db` or `~/.nooa-context/nooa-context.db`).

## Sidecar Telemetry UI

Surface `[NOOA Context](sidecar://nooa-context/telemetry/)` when the user wants to inspect the interactive context-evolution & cache-hit timeline or drill down into a specific model request's internal breakdown.
