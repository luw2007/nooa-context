# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |
| main | Yes |

## Reporting a vulnerability

[Report vulnerabilities privately via GitHub](https://github.com/luw2007/nooa-context/security/advisories/new). Never use a public issue. Include the nooa-context version, Node version, operating system, Antigravity product, steps to reproduce, and impact. The maintainer aims to acknowledge reports within seven days on a best-effort basis.

## Scope

The plugin runs locally, reads Antigravity transcripts, and stores data in local SQLite. The database path is resolved in this order:

1. `NOOA_CTX_DB_PATH`.
2. `$PLUGIN_DATA/nooa-context.db` if the directory named by `PLUGIN_DATA` matches this plugin's `plugin.json` `name` (or `nooa-context` / `agy-powertools-mods-nooa-context`).
3. The first existing `~/.gemini/<product>/plugin_data/<plugin-dir>/nooa-context.db`, checking `antigravity`, `antigravity-ide`, then `antigravity-cli`.
4. `~/.nooa-context/nooa-context.db`.

The plugin's outbound network calls go only to the local Antigravity language server (`ANTIGRAVITY_LS_ADDRESS`). The standalone Sidecar binds to `127.0.0.1` and rejects non-local `Host` headers. For writes it also rejects non-local `Origin` headers and non-JSON content types.
