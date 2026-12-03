# Third-Party Notices

This plugin incorporates trimmed, zero-dependency adaptations of modules from the following open-source project:

## Antigravity-Context-Window-Monitor

- **Repository**: https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor
- **License**: MIT License
- **Adapted Components**:
  - `lib/breakdown.mjs`: Additive Antigravity token accounting (`total = input_tokens + cache_read_tokens`), per-turn `cold` / `partial` / `warm` Prompt Cache classification, compaction drop detection, and normalized 5-category context breakdown (adapted & trimmed from `src/turn-diagnostics.ts` and `src/context-breakdown.ts`).
  - `sidecars/telemetry/`: Antigravity Sidecar (`SIDECAR_UI_ENTRYPOINT_AUX_PANE` / `SIDECAR_UI_ENTRYPOINT_SIDEBAR`) architecture and standalone HTTP fallback pattern.

```text
MIT License

Copyright (c) 2026 agi-is-coming

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
