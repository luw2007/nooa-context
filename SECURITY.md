# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |
| main | Yes |

## Reporting a vulnerability

[Report vulnerabilities privately via GitHub](https://github.com/luw2007/nooa-context/security/advisories/new). Never use a public issue. Include the nooa-context version, Node version, operating system, Antigravity product, steps to reproduce, and impact. The maintainer aims to acknowledge reports within seven days on a best-effort basis.

## Scope

The plugin runs locally, reads Antigravity session data, and stores state in local SQLite.

### Local reads and subprocesses

- **Session transcripts (sandboxed)**: Transcript reads (`nooa_status.transcript_path`, hook `transcriptPath`, and `conversationId` resolution) are strictly confined to Antigravity `brain/` directories (`~/.gemini/<product>/brain/`, `AGY_HOME`, or `ANTIGRAVITY_APP_DATA_DIR`), accepting only `transcript.jsonl` or `transcript_full.jsonl` files and rejecting path traversal or symlink escapes.
- **Rules and skills**: Static prefix attribution reads global/workspace rule files (`~/AGENTS.md`, `~/.gemini/GEMINI.md`, workspace `AGENTS.md` / `GEMINI.md`, installed plugins' `rules/`) and skill frontmatter (`~/.agents/skills`, `~/.gemini/skills`, `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, workspace `.agents/skills`, installed plugins' `skills/`), respecting `AGY_HOME` / `AGY_AGENTS_HOME`.
- **Workspace Git status**: Zero-inference recovery pack generation runs read-only `git --no-optional-locks -c core.fsmonitor=false -C <repoRoot> status --short --branch` when transcript file paths resolve to a single local Git repository.
- **OS clipboard**: Slash commands may copy exported handoff packs or `/compact` commands to the system clipboard via `pbcopy`, `clip`, `wl-copy`, `xclip`, or `xsel`.

### Local writes

State is stored beside `nooa-context.db`, resolved in this order:

1. `NOOA_CTX_DB_PATH`.
2. `$PLUGIN_DATA/nooa-context.db` if the directory named by `PLUGIN_DATA` matches this plugin's `plugin.json` `name` (or `nooa-context` / `agy-powertools-mods-nooa-context`).
3. The first existing `~/.gemini/<product>/plugin_data/<plugin-dir>/nooa-context.db`, checking `antigravity`, `antigravity-ide`, then `antigravity-cli`.
4. `~/.nooa-context/nooa-context.db`.

External scratch writes (`nooa_checkpoint.artifact_dir` -> `scratch/nooa-context-checkpoint.md`; `/nc export` and `/nc new` fallback -> `scratch/nooa-context-export.md`) are strictly sandboxed to Antigravity `brain/` directories (rejecting paths or symlinks escaping `brain/`; hook export/fallback writes to `recovery/<conversation-id>.md` beside the DB if outside `brain/`). Because these files live inside conversation artifact directories rather than plugin data, they are not automatically removed on uninstall.

### Network and UI boundaries

- The plugin makes zero internet requests and never downloads remote code.
- All backend calls to `ANTIGRAVITY_LS_ADDRESS` use direct loopback `node:http` sockets (`127.x.x.x`, `[::1]`, or `localhost` pinned to `127.0.0.1`, `agent: false`), bypass `HTTP_PROXY` / `NODE_USE_ENV_PROXY`, allowlist the four `ConversationService` RPCs, enforce bounded timeouts, and reject redirects before any CSRF token can leave loopback. Host-provided CSRF tokens stay in memory. Subsequent host model/network calls after relay creation are outside the plugin's network boundary.
- The standalone Sidecar binds only to `127.0.0.1`, sends `X-Content-Type-Options`, `X-Frame-Options`, and `Content-Security-Policy`, rejects non-local `Host` headers, and for POST writes rejects non-local `Origin` headers, non-JSON content types, oversized payloads, and malformed/aborted bodies.
- All Sidecar UI scripts use safe DOM APIs with zero `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval` / `Function` / `document.write` sinks and zero inline scripts or event handlers.
