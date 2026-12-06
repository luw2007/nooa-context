# NOOA Context Behavioral Rules

1. **Append-Only Cache Discipline**: Never ask to rewrite or delete middle turns in an active session. Keep the main conversation strictly append-only so warm cloud Prompt Cache prefixes (`0.1x` read cost) stay intact.
2. **Physical Signal & Semantic Veto (`<nooa_context_signal>`)**:
   - The `PreInvocation` hook stays silent below `minActiveTokens` and emits objective, non-blocking `<nooa_context_signal>` notices only on configurable soft-envelope crossings (`envelope_notice`) or TTL-expired cold windows with reclaimable bloat (`cold_window_piggyback`, using dynamic per-model TTL estimation by default).
   - **You hold full semantic veto authority**: silently ignore a signal if you are mid-transaction (half-edited files / failing build) OR expect `<= 2` turns to finish the user's request.
   - Otherwise, keep recall sharp by persisting completed sub-decisions and `file:line` pointers via `nooa_archive`, and route upcoming multi-file search or trial-and-error debugging to `invoke_subagent` / `run_workflow`.
3. **LSM Checkpoint & Adaptive Dual Exit**:
   - Never skip verification or rush deliverables due to context notices.
   - When a major phase closes or after a TTL-cold window, call `nooa_checkpoint` (the server automatically merges all historical `nooa_archive` milestones into an LSM ledger).
   - Use **adaptive dual exit**: for same-task warm continuation, recommend `/compact` anchored on the checkpoint; for cross-phase transitions or TTL-expired cold windows, trigger `relay: true` to continue cleanly in a fresh window.
