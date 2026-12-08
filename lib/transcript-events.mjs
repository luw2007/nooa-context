const round1 = (n) => Math.round(n * 10) / 10;

export function applyTranscriptTtl(turns, { ttlMs = 300000, resolveTtlMs = null } = {}) {
  return turns.map((t) => {
    const rawTtl = typeof resolveTtlMs === "function" ? resolveTtlMs(t.model, t) : ttlMs;
    const effectiveTtlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : ttlMs;
    const breakReason = t.isCacheBreak && t.prevSameTrackRowSeq >= 0
      ? (t.trackIdleMs !== null && t.trackIdleMs >= effectiveTtlMs ? 'ttl_expired' : 'prefix_or_ttl_invalidation')
      : t.breakReason;
    return { ...t, breakReason, handoffTtlExpired: Boolean(t.transition === 'orchestrator_handoff' && breakReason === 'ttl_expired') };
  });
}

export function parseTranscriptEvents(rawText, options) {
  return reduceTranscriptTurns(rawText.split('\n'), options);
}

export function reduceTranscriptTurns(rows, { ttlMs = 300000, resolveTtlMs = null } = {}) {
  const turns = [];
  const compactionEvents = [];
  let epochId = 0, userTurnSeq = 0, pendingUserModelChange = false;
  let inPlanningPhase = false;
  let inExecutionPhase = false, pendingPhase = null, seenExecutor = false;
  let orchestratorDetected = false, pendingCompaction = null;
  for (let rowSeq = 0; rowSeq < rows.length; rowSeq++) {
    let row = rows[rowSeq];
    if (typeof row === 'string') { try { row = JSON.parse(row); } catch { continue; } }
    if (!row || typeof row !== 'object') continue;
    const stepIndex = Number.isFinite(Number(row.step_index)) ? Number(row.step_index) : rowSeq;
    const content = typeof row.content === 'string' ? row.content : '';
    if (row.type === 'USER_INPUT') {
      if (/The user changed setting `Model Selection` from ([^`]+?) to ([^.]+)\./.test(content)) { epochId++; pendingUserModelChange = true; inPlanningPhase = false; }
      userTurnSeq++;
      if (inExecutionPhase) { inExecutionPhase = false; pendingPhase = 'planner'; }
    } else if (row.type === 'SYSTEM_MESSAGE' && (row.source === 'SYSTEM' || !row.source)) {
      if (content.includes('Plan mode is off: this turn runs on the execution model')) {
        orchestratorDetected = true; inPlanningPhase = false; inExecutionPhase = true; pendingPhase = 'executor';
      } else if (content.includes('[plan review]') || content.includes('Plan mode is on: this turn runs on the planning model')) {
        orchestratorDetected = true; inPlanningPhase = true; inExecutionPhase = false; pendingPhase = 'planner';
      }
    } else if (row.type === 'CHECKPOINT') {
      pendingCompaction = { rowSeq, stepIndex };
      const hasInput = row.input_tokens != null && Number.isFinite(Number(row.input_tokens));
      const hasCache = row.cache_read_tokens != null && Number.isFinite(Number(row.cache_read_tokens));
      const hasOutput = row.output_tokens != null && Number.isFinite(Number(row.output_tokens));
      const uncachedTokens = hasInput ? Math.max(0, Number(row.input_tokens)) : 0;
      const cacheReadTokens = hasCache ? Math.max(0, Number(row.cache_read_tokens)) : 0;
      const outputTokens = hasOutput ? Math.max(0, Number(row.output_tokens)) : 0;
      const totalInputTokens = uncachedTokens + cacheReadTokens;
      compactionEvents.push({
        rowSeq,
        stepIndex,
        createdAt: row.created_at || row.createdAt || row.timestamp || null,
        hasUsage: hasInput || hasCache || hasOutput,
        uncachedTokens,
        cacheReadTokens,
        outputTokens,
        totalInputTokens,
        hitPct: totalInputTokens > 0 ? round1((cacheReadTokens / totalInputTokens) * 100) : 0
      });
    }
    else if (row.type === 'PLANNER_RESPONSE') {
      const model = typeof row.model === 'string' && row.model ? row.model : null;
      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      let role;
      if (calls.some((c) => c?.name === 'exit_plan_mode')) {
        orchestratorDetected = true; inPlanningPhase = true; role = 'planner';
        for (const t of turns) if (t.epochId === epochId && t.userTurnSeq === userTurnSeq && t.model === model && t.role === 'single') t.role = 'planner';
      } else if (calls.some((c) => c?.name === 'enter_plan_mode')) { orchestratorDetected = true; role = 'executor'; }
      else if (pendingPhase) { role = pendingPhase; pendingPhase = null; }
      else if (inExecutionPhase) role = 'executor';
      else if (inPlanningPhase || (seenExecutor && !pendingUserModelChange)) role = 'planner';
      else role = 'single';
      if (role === 'executor') seenExecutor = true;
      if (row.input_tokens == null || !Number.isFinite(Number(row.input_tokens))) continue;
      const uncachedTokens = Number(row.input_tokens);
      const cacheReadTokens = Number.isFinite(Number(row.cache_read_tokens)) ? Number(row.cache_read_tokens) : 0;
      const activeTokens = uncachedTokens + cacheReadTokens;
      const hitPct = activeTokens > 0 ? round1(cacheReadTokens / activeTokens * 100) : 0;
      turns.push({ turnIndex: turns.length + 1, rowSeq, stepIndex, epochId, userTurnSeq, role, model,
        createdAt: row.created_at || row.createdAt || row.timestamp || null,
        uncachedTokens, cacheReadTokens, activeTokens,
        outputTokens: Number.isFinite(Number(row.output_tokens)) ? Number(row.output_tokens) : 0,
        hitPct, startKind: cacheReadTokens === 0 || hitPct < 10 ? 'cold' : hitPct < 80 ? 'partial' : 'warm',
        hasUserModelChange: pendingUserModelChange, checkpoint: pendingCompaction });
      pendingUserModelChange = false; pendingCompaction = null;
    }
  }
  const prevByTrack = new Map(), prevByModel = new Map(), prevRoleModel = new Map();
  let prevAnyTurn = null, windowStartRowSeq = 0, windowStartStep = 0;
  let manualSwitchCount = 0, orchestratorHandoffCount = 0;
  for (const t of turns) {
    const { role, model, activeTokens: active, cacheReadTokens: cacheRead } = t;
    t.trackKey = role === 'single' ? (model || 'unknown') : `${role}:${model || 'unknown'}`;
    let prev = prevByTrack.get(t.trackKey);
    t.isCompactionDrop = false; t.compactionSource = null; t.compactionSavedTokens = null;
    if (t.checkpoint) {
      windowStartRowSeq = t.checkpoint.rowSeq; windowStartStep = t.checkpoint.stepIndex;
      const sameModel = prevByModel.get(model);
      t.compactionSavedTokens = sameModel ? Math.max(0, sameModel.activeTokens - active) : null;
      t.isCompactionDrop = true; t.compactionSource = 'checkpoint'; prevByTrack.clear(); prev = null;
    } else if (prev && prev.activeTokens >= 16000 && active - prev.activeTokens <= -8000 && active <= prev.activeTokens * 0.7) {
      windowStartRowSeq = t.rowSeq; windowStartStep = t.stepIndex;
      t.compactionSavedTokens = prev.activeTokens - active;
      t.isCompactionDrop = true; t.compactionSource = 'heuristic'; prevByTrack.clear(); prev = null;
    }
    delete t.checkpoint;
    t.transition = null; t.handoffDirection = null;
    if (prevAnyTurn && (prevAnyTurn.model !== model || prevAnyTurn.role !== role)) {
      if (t.hasUserModelChange && prevAnyTurn.model !== model) { t.transition = 'manual_model_switch'; manualSwitchCount++; }
      else if ((prevAnyTurn.role === 'planner' && role === 'executor') || (prevAnyTurn.role === 'executor' && role === 'planner')) {
        t.transition = 'orchestrator_handoff'; t.handoffDirection = role === 'executor' ? 'plan_to_exec' : (prevAnyTurn.role === 'executor' ? 'exec_to_plan' : null); orchestratorHandoffCount++;
      } else if (role === 'executor' && prevRoleModel.get(role) && prevRoleModel.get(role) !== model) t.transition = 'executor_model_change';
      else if (prevAnyTurn.model !== model) t.transition = 'implicit_model_switch';
    }
    t.prefixRetentionPct = prev?.activeTokens > 0 ? round1(Math.min(100, cacheRead / prev.activeTokens * 100)) : null;
    const idle = prev?.createdAt && t.createdAt ? Math.max(0, Date.parse(t.createdAt) - Date.parse(prev.createdAt)) : null;
    t.trackIdleMs = Number.isFinite(idle) ? idle : null;
    t.isTrackFirstTurn = !prev; t.isCacheBreak = false; t.breakReason = null; t.isOrchestratorColdStart = false;
    if (!(t.isCompactionDrop && t.compactionSource === 'checkpoint')) {
      if (prev) {
        t.isCacheBreak = prev.activeTokens >= 8000 && cacheRead < prev.activeTokens * 0.5;
        if (t.isCacheBreak) {
          const rawTtl = typeof resolveTtlMs === "function" ? resolveTtlMs(t.model, t) : ttlMs;
          const effectiveTtlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : ttlMs;
          t.breakReason = t.trackIdleMs !== null && t.trackIdleMs >= effectiveTtlMs ? 'ttl_expired' : 'prefix_or_ttl_invalidation';
        }
      } else if (t.turnIndex !== 1 && !t.isCompactionDrop) {
        if (t.transition === 'orchestrator_handoff') t.isOrchestratorColdStart = true;
        else if (prevAnyTurn?.activeTokens >= 8000 && cacheRead < prevAnyTurn.activeTokens * 0.5) { t.isCacheBreak = true; t.breakReason = 'model_switch'; }
      }
    }
    t.handoffTtlExpired = t.transition === 'orchestrator_handoff' && t.breakReason === 'ttl_expired';
    t.trackDeltaTokens = prev ? active - prev.activeTokens : active;
    t.deltaTokens = prevAnyTurn?.trackKey === t.trackKey ? active - prevAnyTurn.activeTokens : t.trackDeltaTokens;
    t.prevSameTrackRowSeq = prev?.rowSeq ?? -1; t.prevSameTrackStepIndex = prev?.stepIndex ?? -1; t.prevSameTrackTurnIndex = prev?.turnIndex ?? null;
    t.prevTurnRowSeq = prevAnyTurn?.rowSeq ?? -1; t.prevTurnStepIndex = prevAnyTurn?.stepIndex ?? -1;
    t.windowStartRowSeq = windowStartRowSeq; t.windowStartStep = windowStartStep;
    prevByTrack.set(t.trackKey, t); prevByModel.set(model, t); prevRoleModel.set(role, model); prevAnyTurn = t;
  }
  const modelsUsed = [...new Set(turns.map((t) => t.model).filter(Boolean))];
  const roles = new Set(turns.map((t) => t.role));
  const compUncached = compactionEvents.reduce((n, e) => n + e.uncachedTokens, 0);
  const compCacheRead = compactionEvents.reduce((n, e) => n + e.cacheReadTokens, 0);
  const compOutput = compactionEvents.reduce((n, e) => n + e.outputTokens, 0);
  const compTotalIn = compUncached + compCacheRead;
  const compactionUsage = {
    count: compactionEvents.length,
    reportedCount: compactionEvents.filter((e) => e.hasUsage).length,
    uncachedInputTokens: compUncached,
    cacheReadTokens: compCacheRead,
    outputTokens: compOutput,
    hitPct: compTotalIn > 0 ? round1((compCacheRead / compTotalIn) * 100) : 0
  };
  return { turns, sessionMode: roles.has('planner') && roles.has('executor') ? 'orchestrator' : modelsUsed.length >= 2 ? 'model_switch' : 'single', modelsUsed, manualSwitchCount, orchestratorHandoffCount, orchestratorDetected, hasTrailingCheckpoint: Boolean(pendingCompaction), compactionEvents, compactionUsage };
}
