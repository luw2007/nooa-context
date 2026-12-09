function renderHero() {
  const s = state.session?.summary || {};
  const nooa = state.session?.nooa || {};
  const turns = state.session?.turns || [];
  const last = turns[turns.length - 1];
  const thresholds = state.session?.thresholds || {
    modelWindowTokens: 500000,
    minActiveTokens: 250000,
    envelopeTokens: 350000,
    deltaVarTokens: 25000,
    minColdReclaimTokens: 30000,
    ttlSeconds: 300,
    ttftCliff: 150000
  };
  const diag = state.request?.diagnostics;
  const active = s.activeContextTokens || 0;
  const envTok = Number(thresholds.envelopeTokens) || 0;
  const ttlSeconds = Number(thresholds.ttlSeconds) || 300;

  const coldTargetLast = s.sessionMode === "orchestrator" && s.incomingTrack?.lastCreatedAt
    ? { createdAt: s.incomingTrack.lastCreatedAt }
    : last;
  const liveIdleSec = coldTargetLast?.createdAt
    ? Math.max(0, Math.floor((Date.now() - new Date(coldTargetLast.createdAt).getTime()) / 1000))
    : (s.idleSecondsNow || 0);
  const coldTargetActive = s.incomingTrack?.activeTokens || active;
  const liveColdByTtl = coldTargetActive > 0 && liveIdleSec >= ttlSeconds;

  const reg = s.regime || {
    key: "cruise",
    labelZh: "热缓存巡航",
    severity: "healthy",
    deltaVarTokens: 0,
    envelopeExceeded: false,
    unackedOverEnvelope: false
  };

  const minActiveFloor = Number(thresholds.minActiveTokens) || 0;
  const minColdReclaim = Number(thresholds.minColdReclaimTokens) || 0;
  const liveActiveFloorMet = minActiveFloor <= 0 || coldTargetActive >= minActiveFloor;
  const liveReclaimable = diag?.reclaimableTokens ?? 0;
  const effectiveColdOpportunity = Boolean(
    reg.isColdOpportunity ||
    (liveColdByTtl && liveActiveFloorMet && liveReclaimable >= minColdReclaim)
  );
  const effectiveRegimeKey = reg.unackedOverEnvelope
    ? "envelope_notice"
    : effectiveColdOpportunity
      ? "cold"
      : reg.key;
  const effectiveRegimeLabel = reg.unackedOverEnvelope
    ? t("超提醒线未履约", "Over Notice (Unacked)")
    : effectiveColdOpportunity
      ? t("零成本冷窗", "Zero-Cost Cold Window")
      : (state.lang === "en" ? (reg.labelEn || "Warm Cruise") : (reg.labelZh || "热缓存巡航"));
  const regimePillCls =
    effectiveRegimeKey === "envelope_notice"
      ? "pill-danger"
      : effectiveRegimeKey === "cold"
        ? "pill-cold-win"
        : effectiveRegimeKey === "storm"
          ? "pill-partial"
          : "pill-warm";

  const cap = Math.max(envTok > 0 ? envTok * 1.12 : 200000, active * 1.08, 200000);
  const cached = last ? last.cacheReadTokens : 0;
  const uncached = last ? last.uncachedTokens : 0;
  const cacheW = Math.min(100, (cached / cap) * 100).toFixed(1);
  const uncachedW = Math.min(100 - Number(cacheW), (uncached / cap) * 100).toFixed(1);
  const ttftPos = Math.min(96, (150000 / cap) * 100).toFixed(1);
  const envPos = envTok > 0 ? Math.min(98, (envTok / cap) * 100).toFixed(1) : null;
  const runway = s.runway || {};
  const burnRate = runway.burnRatePerTurn || 0;

  const cfgObj = nooa.config || {};
  const ac = nooa.autoCompact || null;
  const acCircuitOpen = Boolean(ac?.circuitOpen);
  const acCircuitReasonText = ac?.circuitReason === "max_count"
    ? t(`已达自动压缩上限（${ac.totalAutoCount}/${ac.maxCount} 次），为防空转已熔断`, `Auto-compact cap reached (${ac.totalAutoCount}/${ac.maxCount}); circuit open to prevent loops`)
    : ac?.circuitReason === "low_reduction"
      ? t("上次自动压缩降幅不足 20%，上下文已难继续压缩，建议新开对话", "Last auto-compact reduced <20%; context saturated, Relay recommended")
      : t(`自动压缩连续失败（${ac?.consecutiveFailures || 0} 次），已熔断转人工`, `Auto-compact failed repeatedly (${ac?.consecutiveFailures || 0}x); manual check required`);
  const acStatusPill = ac?.enabled && !acCircuitOpen
    ? (ac.state === "warm_window"
      ? `<span class="switch-badge" style="border-color:rgba(245,158,11,0.5);color:var(--nc-amber);" title="${t(`热窗待压 · 热度 ${ac.warmthScore}% · 窗 ${fmtTtlShort(ac.triggerIdleSec)}-${fmtTtlShort(ac.coldCutoffSec)}`, `Warm window · warmth ${ac.warmthScore}% · ${fmtTtlShort(ac.triggerIdleSec)}-${fmtTtlShort(ac.coldCutoffSec)}`)}">${t("热窗待压", "Warm Auto")}</span>`
      : `<span class="switch-badge" title="${t(`自动压缩已开 (${ac.totalAutoCount}/${ac.maxCount}) · 状态 ${ac.state} (${ac.reason}) · 热度 ${ac.warmthScore}%`, `Auto-compact on (${ac.totalAutoCount}/${ac.maxCount}) · ${ac.state} (${ac.reason}) · warmth ${ac.warmthScore}%`)}">${t("自动", "Auto")} ${esc(ac.totalAutoCount)}/${esc(ac.maxCount)}</span>`)
    : "";
  const isPaused = Boolean(cfgObj.paused);
  const staticPrefix = Number(s.staticPrefixTokens) || 0;
  const prefixPb = s.prefixBreakdown || null;
  const staticPrefixPct = active > 0 && staticPrefix > 0 ? Math.min(100, Math.round((staticPrefix / active) * 100)) : 0;
  const prefixSplitTip = prefixPb
    ? t(
        `（用户规则 ~${fmtK(prefixPb.rulesTokens)} + 技能摘要 ~${fmtK(prefixPb.skillsTokens)} + 宿主与工具残差 ~${fmtK(prefixPb.platformResidualTokens)}）`,
        ` (Rules ~${fmtK(prefixPb.rulesTokens)} + Skills ~${fmtK(prefixPb.skillsTokens)} + Host/MCP ~${fmtK(prefixPb.platformResidualTokens)})`
      )
    : "";
  const activePreset = cfgObj.preset || thresholds.preset || "balanced";
  const hasSessionOverride = Boolean(cfgObj.hasSessionOverride);
  const presetMap = getStrategyPresetMap();
  const presetBadgeLabel = presetMap[activePreset] ? presetMap[activePreset].label : t("自定义", "Custom");
  const curHitWatermark = Math.max(1, Math.min(100, Number(cfgObj.cacheHitWatermarkPct ?? thresholds.cacheHitWatermarkPct ?? 90) || 90));

  const isOrchestrator = s.sessionMode === "orchestrator";
  const tracks = s.tracks || [];
  const missTip = isOrchestrator
    ? ["single", "planner", "executor"].map((role) => ({ role, track: tracks.find((track) => track.role === role) }))
      .filter(({ role, track }) => role === "planner" || role === "executor" || (track && track.totalMissTokens > 0))
      .map(({ role, track }) => `${roleName(role)} ${fmtK(track?.totalMissTokens || 0)}`).join(" + ")
    : t("累计未命中令牌", "Total uncached tokens");
  const prefixUnknown = s.sessionMode && s.sessionMode !== "single" && s.staticPrefixTokens == null;
  const compactCmd = nooa.compactCommand?.[state.lang];

  const plainStatusMap = {
    cruise: t("热缓存巡航", "Warm Cruise"),
    storm: t("增长较快", "Fast Growth"),
    cold: t("冷窗可接力", "Cold Relay Ready"),
    envelope_notice: t("已超提醒线", "Over Notice")
  };
  const displayRegimeLabel = plainStatusMap[effectiveRegimeKey] || effectiveRegimeLabel;
  const warmHitVal = Number(s.warmCacheHitPct) > 0 ? Number(s.warmCacheHitPct) : (Number(s.sessionCacheHitPct) || 0);
  const warmHitColor = hitRateColor(warmHitVal, curHitWatermark, { zeroIsMuted: (s.totalTurns || 0) < 2 });
  const warmHitTip = isOrchestrator
    ? (() => {
        const planTr = tracks.find((tr) => tr.role === "planner");
        const execTr = tracks.find((tr) => tr.role === "executor");
        const parts = [`${t("稳态命中", "Warm hit")} ${warmHitVal}%`, `${t("全程", "All")} ${s.sessionCacheHitPct ?? 0}%`];
        if (planTr) parts.push(`${roleName("planner")} ${planTr.warmHitPct ?? "--"}%`);
        if (execTr) parts.push(`${roleName("executor")} ${execTr.warmHitPct ?? "--"}%`);
        return parts.join(" · ");
      })()
    : t(
        `稳态命中 ${warmHitVal}% · 全程 ${s.sessionCacheHitPct ?? 0}% · 累计复用 ${fmtK(s.totalCacheReadTokens || 0)}`,
        `Warm hit ${warmHitVal}% · All ${s.sessionCacheHitPct ?? 0}% · Reused ${fmtK(s.totalCacheReadTokens || 0)}`
      );
  const missTotal = Number(s.totalMissTokens) || 0;
  const missColor = missTokensColor(missTotal, { neutral: "var(--nc-text)" });
  const ctxColor = contextPressureColor(active, envTok, { unacked: reg.unackedOverEnvelope });
  const hitVal = liveColdByTtl ? 0 : (s.lastTurnCacheHitPct ?? 0);
  const hitColor = liveColdByTtl
    ? "var(--nc-muted)"
    : hitRateColor(hitVal, curHitWatermark);

  const ICON_COPY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.4"/><path d="M10.5 5.5V3.7A1.2 1.2 0 0 0 9.3 2.5H3.7A1.2 1.2 0 0 0 2.5 3.7v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8"/></svg>`;
  const ICON_RELAY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3"/></svg>`;
  const ICON_EXPORT = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9 2.5v3.5h3.5M5.5 9h5M5.5 11.5h3.5"/></svg>`;

  const relayRec = Boolean(effectiveColdOpportunity || reg.unackedOverEnvelope || reg.envelopeExceeded);
  const compactRec = !relayRec && Boolean(diag && diag.issueCount > 0 && effectiveRegimeKey === "storm");
  const relayCls = relayRec ? "btn-rec" : "";
  const compactCls = compactRec ? "btn-rec" : "";

  document.getElementById("hero-card").innerHTML = `
    <div class="section-head" id="hero-card-head" style="margin-bottom:5px;">
      <span class="section-title" style="display:inline-flex;align-items:center;gap:6px;">
        <span>${t("当前上下文", "Context")}</span>
        ${acStatusPill}
        ${s.sessionMode === "model_switch" ? `<span class="switch-badge" title="${esc(last?.model || "")}">${esc(shortModelName(last?.model))} · ⇄ ${esc(s.manualSwitchCount || 0)}</span>` : ""}
        ${(s.cacheBreakCount || 0) > 0 ? `<button id="jump-break-btn" class="env-preset-btn" style="border-color:rgba(244,63,94,0.45);color:var(--nc-red);" title="${t("点击跳转到最近一次缓存中断", "Jump to latest cache break")}">${t("中断", "Breaks")} ${esc(s.cacheBreakCount)}</button>` : ""}
      </span>
      <span style="display:inline-flex;gap:4px;align-items:center;">
        <button id="toggle-pause-btn" class="env-preset-btn" style="${isPaused ? "border-color:var(--nc-amber);color:var(--nc-amber);" : ""}" title="${isPaused ? t("恢复提醒", "Resume signals") : t("暂停提醒", "Pause signals")}">${isPaused ? t("已静音", "Paused") : t("静音", "Mute")}</button>
        <button id="open-settings-btn" class="policy-status-btn" type="button" title="${t("点击打开设置", "Open settings")}">${esc(presetBadgeLabel)}${hasSessionOverride ? "*" : ""}</button>
      </span>
    </div>
    <div id="hero-card-body" class="card-body-wrap hero-compact-body">
      ${acCircuitOpen ? `
        <div class="ac-circuit-banner" role="alert">
          <div class="ac-circuit-text">
            <strong>${t("需人工介入 · 自动压缩已熔断", "Manual Check · Auto-Compact Circuit Open")}</strong>
            <span>${esc(acCircuitReasonText)}</span>
          </div>
          <div class="ac-circuit-actions">
            <button type="button" id="ac-banner-relay-btn" class="env-preset-btn">${t("新开对话", "Relay")}</button>
            <button type="button" id="ac-banner-reset-btn" class="env-preset-btn">${t("人工重置", "Reset")}</button>
          </div>
        </div>
      ` : ""}
      <div class="hero-main-grid">
        <div class="hero-primary-col">
          <div class="kpi-row">
            <span><span class="kpi-val mono" style="color:${ctxColor};">${esc(fmtK(active))}</span> <span class="muted mono" style="font-size:10.5px;">/ ${esc(fmtK(Math.round(cap)))}</span></span>
            <span class="mono" style="font-size:15px;font-weight:700;color:${hitColor};" title="${t(`缓存命中率水位线: ${curHitWatermark}%（5 级色阶平滑过渡）`, `Cache hit watermark: ${curHitWatermark}% (5-tier scale)`)}">${esc(hitVal)}% <span style="font-size:9.5px;font-weight:400;color:var(--nc-muted);">${t("命中", "Hit")}</span></span>
          </div>
          <div class="budget-wrap">
            <div style="width:${cacheW}%;background:var(--nc-green)"></div>
            <div style="width:${uncachedW}%;background:var(--nc-amber)"></div>
            <div class="budget-tick" style="left:${ttftPos}%" title="${t("150K 拐点", "150K Cliff")}"></div>
            ${envPos ? `<div class="budget-tick" style="left:${envPos}%;background:var(--nc-red)" title="${t(`提醒线: ${esc(fmtK(envTok))}`, `Notice: ${esc(fmtK(envTok))}`)}"></div>` : ""}
          </div>
          <div class="budget-labels mono">
            <span>0</span>
            <span>${t("150K 拐点", "150K Cliff")}</span>
            ${envTok > 0 ? `<span style="color:var(--nc-red)">${t("提醒", "Notice")} ${esc(fmtK(envTok))}</span>` : `<span>${t("提醒关", "Notice Off")}</span>`}
            <span>${esc(fmtK(Math.round(cap)))}</span>
          </div>
        </div>
        <div class="hero-side-col">
          <div class="micro-grid hero-micro-grid">
            <div class="micro-box" title="${esc(warmHitTip)}">
              <div class="micro-k">${t("缓存命中率", "Cache Hit")}</div>
              <div class="micro-v" style="color:${warmHitColor}">${esc(warmHitVal)}%</div>
            </div>
            <div class="micro-box" title="${esc(missTip)}">
              <div class="micro-k">${t("累计未命中", "Total Miss")}</div>
              <div class="micro-v" style="color:${missColor}">${esc(fmtK(missTotal))}</div>
            </div>
            <div class="micro-box" title="${t(`静态前缀 ${staticPrefixPct}%${prefixSplitTip}`, `Static prefix ${staticPrefixPct}%${prefixSplitTip}`)}">
              <div class="micro-k">${t("静态前缀", "Prefix")}</div>
              <div class="micro-v">${prefixUnknown ? "—" : `${esc(fmtK(staticPrefix))}`} <span style="font-size:9.5px;font-weight:400;color:var(--nc-muted);">${prefixUnknown ? "" : `(${staticPrefixPct}%)`}</span></div>
            </div>
            <div class="micro-box" title="${t("步均增量", "Avg growth/turn")}">
              <div class="micro-k">${t("步均增长", "Avg/Turn")}</div>
              <div class="micro-v">+${esc(fmtK(burnRate))}</div>
            </div>
          </div>
          <div class="action-strip">
            <button id="hero-relay-btn" class="${relayCls}" title="${t("基于当前进度新开干净对话 (/nooa-context new)", "Start clean relay session (/nooa-context new)")}">${ICON_RELAY}<span class="btn-label">${t("新开对话", "Relay")}</span></button>
            <button id="hero-compact-btn" class="${compactCls}" title="${t("以用户身份执行原生 /compact 压缩（不可用时复制指令）(/nooa-context compact)", "Run native /compact as user (falls back to copy) (/nooa-context compact)")}">${ICON_COPY}<span class="btn-label">/compact</span></button>
            <button id="action-view-pack" class="btn-ghost" title="${t("导出零推理交接摘要 (/nooa-context export)", "Export handoff pack (/nooa-context export)")}">${ICON_EXPORT}<span class="btn-label">${t("导出", "Export")}</span></button>
          </div>
        </div>
      </div>
    </div>
  `;

  const jumpBtn = document.getElementById("jump-break-btn");
  if (jumpBtn) {
    jumpBtn.addEventListener("click", () => {
      const brk = [...turns].reverse().find((t) => t.isCacheBreak);
      if (brk) selectTurn(brk.turnIndex);
    });
  }
  const actionViewPackBtn = document.getElementById("action-view-pack");
  if (actionViewPackBtn) {
    actionViewPackBtn.addEventListener("click", async () => {
      try {
        const pack = await fetchJson(`/api/recovery-pack?conversationId=${encodeURIComponent(state.conversationId)}`);
        openStaticTextModal({
          title: t(
            `会话交接摘要（已合并 ${pack.archiveCount} 条归档 · 零令牌开销）`,
            `Session Handoff Pack (${pack.archiveCount} archives merged · 0 tokens)`
          ),
          meta: t(
            `会话 ${state.conversationId.slice(0, 8)} · 本地生成`,
            `Session ${state.conversationId.slice(0, 8)} · generated locally`
          ),
          fullText: pack.markdown || ""
        });
      } catch {}
    });
  }
  const heroCompactBtn = document.getElementById("hero-compact-btn");
  if (heroCompactBtn) {
    heroCompactBtn.disabled = !compactCmd;
    heroCompactBtn.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (window.sidecar && window.sidecar.fetch && state.conversationId && state.conversationId !== "default") {
        const anchorCid = getAnchorCurrentCid();
        const viewingOther = Boolean(anchorCid && state.conversationId !== anchorCid);
        const curMeta = state.conversations.find((c) => c.conversationId === state.conversationId);
        if (viewingOther) {
          const label = curMeta?.title || state.conversationId.slice(0, 8);
          const ok = await openConfirmModal({
            title: t("确认压缩非当前会话？", "Compact non-current session?"),
            message: t(
              `当前正在查看历史/其他会话「${label}」(${state.conversationId.slice(0, 8)})，而非当前活跃会话。确定要向该会话发送原生 /compact 吗？`,
              `You are viewing "${label}" (${state.conversationId.slice(0, 8)}), not the active session. Send native /compact to it?`
            ),
            confirmText: t("确认压缩", "Confirm Compact"),
            cancelText: t("取消", "Cancel")
          });
          if (!ok) return;
        }
        const labelEl = btn.querySelector(".btn-label") || btn;
        const origLabel = labelEl.textContent;
        btn.disabled = true;
        labelEl.textContent = t("发送中...", "Sending...");
        try {
          const res = await postJson("/api/auto-compact/trigger", {
            conversationId: state.conversationId,
            lang: state.lang
          });
          if (res?.ok) {
            labelEl.textContent = t("已触发 /compact", "Sent /compact");
            setTimeout(() => {
              labelEl.textContent = origLabel;
              btn.disabled = false;
            }, 1800);
            return;
          }
        } catch {}
        labelEl.textContent = origLabel;
        btn.disabled = false;
      }
      copyTextWithFeedback(btn, compactCmd, t("已复制 /compact", "Copied /compact"));
    });
  }
  const heroRelayBtn = document.getElementById("hero-relay-btn");
  if (heroRelayBtn) {
    heroRelayBtn.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const anchorCid = getAnchorCurrentCid();
      const viewingOther = Boolean(anchorCid && state.conversationId && state.conversationId !== anchorCid);
      const curMeta = state.conversations.find((c) => c.conversationId === state.conversationId);
      if (viewingOther) {
        const label = curMeta?.title || state.conversationId.slice(0, 8);
        const ok = await openConfirmModal({
          title: t("确认基于非当前会话新开对话？", "Relay from non-current session?"),
          message: t(
            `当前正在查看历史/其他会话「${label}」(${state.conversationId.slice(0, 8)})，而非当前活跃会话。确定要基于该会话创建新对话吗？`,
            `You are viewing "${label}" (${state.conversationId.slice(0, 8)}), not the active session. Create a new relay conversation from it?`
          ),
          confirmText: t("确认新开", "Confirm Relay"),
          cancelText: t("取消", "Cancel")
        });
        if (!ok) return;
      }
      const labelEl = btn.querySelector(".btn-label") || btn;
      btn.disabled = true;
      labelEl.textContent = t("拼装接力中...", "Relaying...");
      try {
        const res = await postJson("/api/relay", {
          conversationId: state.conversationId,
          title: curMeta?.title || ""
        });
        if (res.ok && res.conversationId) {
          labelEl.textContent = t(`已新开 ${res.conversationId.slice(0, 8)}`, `Started ${res.conversationId.slice(0, 8)}`);
          if (window.sidecar?.ui?.toggleConversation) {
            await window.sidecar.ui.toggleConversation(res.conversationId);
          }
        } else if (res.markdown) {
          await copyTextWithFeedback(btn, res.markdown, t("已复制交接摘要", "Copied Handoff"));
        } else {
          labelEl.textContent = t("新开对话失败", "Relay Failed");
        }
      } catch {
        labelEl.textContent = t("新开对话失败", "Relay Failed");
      } finally {
        btn.disabled = false;
      }
    });
  }
  const togglePauseBtn = document.getElementById("toggle-pause-btn");
  if (togglePauseBtn) {
    togglePauseBtn.addEventListener("click", () => {
      saveNooaConfigPatch({ scope: "session", paused: !isPaused }, false);
    });
  }
  const openSettingsBtn = document.getElementById("open-settings-btn");
  if (openSettingsBtn) {
    openSettingsBtn.addEventListener("click", () => {
      openSettingsModal();
    });
  }
  const acBannerRelayBtn = document.getElementById("ac-banner-relay-btn");
  if (acBannerRelayBtn) {
    acBannerRelayBtn.addEventListener("click", () => {
      document.getElementById("hero-relay-btn")?.click();
    });
  }
  const acBannerResetBtn = document.getElementById("ac-banner-reset-btn");
  if (acBannerResetBtn) {
    acBannerResetBtn.addEventListener("click", async () => {
      acBannerResetBtn.disabled = true;
      try {
        await postJson("/api/auto-compact/reset", { conversationId: state.conversationId });
        await loadSession();
        await loadConversations();
      } catch {
        acBannerResetBtn.disabled = false;
      }
    });
  }
  syncAllCardStates();
}
