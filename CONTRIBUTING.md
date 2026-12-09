# Contributing

## Local development

Use Node.js 22.13.0 or newer. No `npm install` is needed: the project has zero dependencies. New runtime or development dependencies require maintainer approval.

On macOS or Linux, follow [README Option B](./README.md#option-b-symlink-from-a-local-working-copy-macos--linux) to symlink your working copy into Antigravity's plugin directory. From the repository root, run:

```sh
npm test
npm run test:coverage
```

To debug the UI outside Antigravity, run `node sidecars/telemetry/server.mjs` and open http://127.0.0.1:8766. Set `PORT` to change the default port of 8766.

## Submitting changes

- Use Conventional Commits with a scope where relevant, for example `feat(sidecar):`, `fix(relay):`, or `docs:`.
- Keep `README.md`, `skills/nooa-context/SKILL.md`, `plugin.json`, `rules/AGENTS.md`, and `docs/CACHE_ANALYSIS.md` in English, without CJK characters except for the Chinese-language link in `README.md`. Keep the English link in `README.zh-CN.md`. Tests enforce these rules and the `rules/AGENTS.md` size limit (under 2048 bytes).
- When adding or changing a `NOOA_CTX_*` variable, update `lib/config.mjs`, `README.md`, `README.zh-CN.md`, and `skills/nooa-context/SKILL.md` together.
- Add a line under `[Unreleased]` in [CHANGELOG.md](./CHANGELOG.md).

## Release

Bump `version` in both `package.json` and `plugin.json`; the tests require them to match. Move the `[Unreleased]` entries to the new version and tag the release `vX.Y.Z`.

See the [security policy](./SECURITY.md) for private reporting and the [code of conduct](./CODE_OF_CONDUCT.md) for community expectations.
