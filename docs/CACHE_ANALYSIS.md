# Does Agent Self-Managed Context Degrade Prompt Cache Hit Rate?

**Short answer:** Yes—**if** implemented naively by mutating early prefixes or deleting/rewriting middle turns on cloud APIs without inference-engine Suffix KV Cache Reuse. **No**—when implemented via **Forward Scoped Collapse + Append-Only Discrete Watermarks + External Archive/Retrieve** (`nooa-context`), where main-session warm cache hit rates remain `>=95%`.

---

## 1. Empirical Telemetry Semantics in Antigravity IDE

Measured directly from Antigravity's `transcript.jsonl` (`PLANNER_RESPONSE` records):

- `input_tokens` = uncached input tokens billed at full prefill rate
- `cache_read_tokens` = prefix-matched cached tokens
- `active_context_tokens = input_tokens + cache_read_tokens`
- `hit_rate = cache_read_tokens / (input_tokens + cache_read_tokens)`

Live trajectory measurements from a real Antigravity session (`gemini-4-carbon-high` -> `gemini-4-neon-high`):

| Step | Model | `input_tokens` (Uncached) | `cache_read_tokens` (Cached) | Active Context | Hit Rate | Event |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| 2 | `gemini-4-carbon-high` | 24,027 | 0 | 24,027 | `0.0%` | Cold start (system + tools + rules) |
| 9 | `gemini-4-carbon-high` | 8,625 | 24,028 | 32,653 | `73.6%` | Append-only turn 2 |
| 30 | `gemini-4-carbon-high` | 6,304 | 53,548 | 59,852 | `89.5%` | Append-only turn 5 |
| 56 | `gemini-4-carbon-high` | 3,229 | 97,856 | 101,085 | `96.8%` | Append-only steady state |
| 61 | `gemini-4-carbon-high` | 2,606 | 105,464 | 108,070 | **`97.6%`** | Peak warm hit rate |
| 64 | `gemini-4-neon-high` | 107,863 | 0 | 107,863 | **`0.0%`** | 2h idle TTL + model switch break |
| 71 | `gemini-4-neon-high` | 9,295 | 107,564 | 116,859 | `92.0%` | Cache rebuilt |
| 76 | `gemini-4-neon-high` | 4,601 | 116,857 | 121,458 | **`96.2%`** | Warm steady state restored |

---

## 2. Four-Topology Mathematical Analysis

Let:
- $S$: static prefix tokens (system prompt + tool schemas + always-on rules, e.g. $24\text{K}$)
- $c \in [0.10, 0.25]$: cached-to-uncached token price ratio (typical `0.10` on Gemini/Anthropic, `0.25` on some tiers)
- $D$: tokens removed by compaction/collapse
- $U$: suffix tokens *after* the edit point that must be re-prefilled when prefix-only caching invalidates
- $K$: remaining turns in the session

### Topology A: In-Place Mid-History Deletion/Collapse (`collapse(step_i..step_j)`)
Without inference-engine **Suffix KV Cache Reuse** (as studied in `arXiv:2611.34147` using `SGLang`), editing the middle of the history invalidates the entire suffix $U$:
- **One-time penalty**: $(1 - c) \cdot U$
- **Per-turn savings**: $c \cdot D$
- **Break-even condition**:

$$K > \frac{1 - c}{c} \cdot \frac{U}{D}$$

At $c = 0.10$, removing $D = 10\text{K}$ behind $U = 40\text{K}$ requires **$K > 36$ remaining turns** just to break even on input cost—while also suffering cold-prefill TTFT spikes on the edit turn. Frequent mid-stream edits cause **cache thrashing** (strictly worse cost and latency than doing nothing).

*Exception*: **Tail-immediate pruning** ($U \approx 0$, e.g., `antigravity-cli #1429` replacing the just-returned tool output before the next turn) has $\approx 0$ suffix invalidation penalty.

### Topology B: Dynamic System Prompt / Early-Prefix Mutation
Injecting a per-turn token counter or dynamic state into the system prompt (similar to `mksglu/context-mode #1431`) mutates byte 0 of the prefix every turn:
- **$U \approx$ entire active context** every turn.
- **Result**: **`0%` cache hit rate on every single turn**—catastrophic cost and TTFT degradation.

### Topology C: Model-Initiated Clean Checkpoint & Relay (`new_context` / `/compact`)
Resetting a bloated `145K` context down to a clean `2K` checkpoint (plus $S = 24\text{K}$ cold system prefix):
- **One-time cold-start cost**: $(1 - c) \cdot (24\text{K} + 2\text{K}) = 23.4\text{K}$ uncached-equivalent tokens (at $c = 0.10$).
- **Per-turn savings**: $c \cdot (145\text{K} - 2\text{K}) = 14.3\text{K}$ per turn.
- **Break-even**: **$K > 1.64$ turns** (pays for itself in **< 2 turns**), while escaping the `>150K` TTFT cliff and context rot.
- **Failure mode**: Only loses if triggered too early ("Context Anxiety").

### Topology D: Forward Scoped Collapse (`nooa-context`)
1. Main trajectory remains **100% append-only** across the active task window (no mid-history pruning or dynamic system-prompt counter mutations).
2. `PreInvocation` hook stays **silent (`{}`)** below the configurable governance floor (`minActiveTokens`, default `250K`) and during cooldowns; it appends non-blocking tail `<nooa_context_signal>` notices only on TTL-expired cold windows (`cold_window_piggyback`, using dynamic PAV per-model TTL estimation) or configurable soft-envelope crossings (`envelope_notice`, default `350K`).
3. Heavy exploration runs inside isolated `invoke_subagent` / `run_workflow` contexts; completed milestones persist externally in SQLite FTS5 (`nooa_archive`) and merge automatically on `nooa_checkpoint` or zero-token `/nooa-context` relay.
4. **Result**: **Zero main-session prefix invalidation (`>=95%` warm hit rate preserved)**, while subagent waste never enters the main trajectory.
