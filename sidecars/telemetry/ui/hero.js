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
  const acWarmReady = Boolean(ac?.enabled && ac?.eligible && ac?.state === "warm_window");
  const acStatusPill = ac?.enabled
    ? (acWarmReady
      ? h(
        "span",
        {
          class: "switch-badge",
          style: "border-color:rgba(245,158,11,0.5);color:var(--nc-amber);",
          title: t(
            `热窗建议压缩 · 热度 ${ac.warmthScore}% · 余约 ${fmtTtlShort(ac.remainingWarmSec || 0)} · 窗 ${fmtTtlShort(ac.triggerIdleSec)}-${fmtTtlShort(ac.coldCutoffSec)}`,
            `Warm compact hint · warmth ${ac.warmthScore}% · ~${fmtTtlShort(ac.remainingWarmSec || 0)} left · ${fmtTtlShort(ac.triggerIdleSec)}-${fmtTtlShort(ac.coldCutoffSec)}`
          )
        },
        t("热窗建议压缩", "Warm Compact")
      )
      : h(
        "span",
        {
          class: "switch-badge",
          title: t(
            `热窗压缩建议已开 · 状态 ${ac.state} (${ac.reason}) · 热度 ${ac.warmthScore}%`,
            `Warm compact hint on · ${ac.state} (${ac.reason}) · warmth ${ac.warmthScore}%`
          )
        },
        t("热窗提示", "Warm Hint")
      ))
    : null;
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
  const compactCmd = nooa.compactCommand?.[state.lang] || nooa.compactCommand?.en || "";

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

  const makeCopyIcon = () => svgEl(
    "svg",
    { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("rect", { x: "5.5", y: "5.5", width: "8", height: "8", rx: "1.4" }),
    svgEl("path", { d: "M10.5 5.5V3.7A1.2 1.2 0 0 0 9.3 2.5H3.7A1.2 1.2 0 0 0 2.5 3.7v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8" })
  );
  const makeRelayIcon = () => svgEl(
    "svg",
    { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M9.5 2.5h4v4M13.5 2.5L7.5 8.5" }),
    svgEl("path", { d: "M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3" })
  );
  const makeExportIcon = () => svgEl(
    "svg",
    { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" }),
    svgEl("path", { d: "M9 2.5v3.5h3.5M5.5 9h5M5.5 11.5h3.5" })
  );

  const relayRec = Boolean(effectiveColdOpportunity || reg.unackedOverEnvelope || reg.envelopeExceeded);
  const compactRec = Boolean(acWarmReady || (!relayRec && diag && diag.issueCount > 0 && effectiveRegimeKey === "storm"));
  const relayCls = relayRec ? "btn-rec" : "";
  const compactCls = compactRec ? "btn-rec" : "";

  mount(
    document.getElementById("hero-card"),
    h(
      "div",
      { class: "section-head", id: "hero-card-head", style: "margin-bottom:5px;" },
      h(
        "span",
        { class: "section-title", style: "display:inline-flex;align-items:center;gap:6px;" },
        h("span", null, t("当前上下文", "Context")),
        acStatusPill,
        s.sessionMode === "model_switch"
          ? h("span", { class: "switch-badge", title: last?.model || "" }, `${shortModelName(last?.model)} · ⇄ ${s.manualSwitchCount || 0}`)
          : null,
        (s.cacheBreakCount || 0) > 0
          ? h(
            "button",
            {
              id: "jump-break-btn",
              class: "env-preset-btn",
              style: "border-color:rgba(244,63,94,0.45);color:var(--nc-red);",
              title: t("点击跳转到最近一次缓存中断", "Jump to latest cache break")
            },
            `${t("中断", "Breaks")} ${s.cacheBreakCount}`
          )
          : null
      ),
      h(
        "span",
        { style: "display:inline-flex;gap:4px;align-items:center;" },
        h(
          "button",
          {
            id: "toggle-pause-btn",
            class: "env-preset-btn",
            style: isPaused ? "border-color:var(--nc-amber);color:var(--nc-amber);" : null,
            title: isPaused ? t("恢复提醒", "Resume signals") : t("暂停提醒", "Pause signals")
          },
          isPaused ? t("已静音", "Paused") : t("静音", "Mute")
        ),
        h(
          "button",
          {
            id: "open-settings-btn",
            class: "policy-status-btn",
            type: "button",
            title: t("点击打开设置", "Open settings")
          },
          `${presetBadgeLabel}${hasSessionOverride ? "*" : ""}`
        )
      )
    ),
    h(
      "div",
      { id: "hero-card-body", class: "card-body-wrap hero-compact-body" },
      acWarmReady
        ? h(
          "div",
          { class: "ac-warm-banner", role: "status" },
          h(
            "div",
            { class: "ac-warm-text" },
            h("strong", null, t(`热窗建议压缩 · 缓存仍热（余约 ${fmtTtlShort(ac.remainingWarmSec || 0)}）`, `Warm Window Ready · Cache Hot (~${fmtTtlShort(ac.remainingWarmSec || 0)} left)`)),
            h("span", null, t(`当前 ${fmtK(ac.activeTokens)} · 已走 ${ac.turnsSinceLastCompact} 轮，趁热复制 /compact 粘贴执行，或直接新开对话`, `${fmtK(ac.activeTokens)} active · ${ac.turnsSinceLastCompact} turns since compact; copy /compact while warm or Relay`))
          ),
          h(
            "div",
            { class: "ac-warm-actions" },
            h("button", { type: "button", id: "ac-banner-compact-btn", class: "env-preset-btn", disabled: !compactCmd }, t("复制 /compact", "Copy /compact")),
            h("button", { type: "button", id: "ac-banner-relay-btn", class: "env-preset-btn" }, t("新开对话", "Relay"))
          )
        )
        : null,
      h(
        "div",
        { class: "hero-main-grid" },
        h(
          "div",
          { class: "hero-primary-col" },
          h(
            "div",
            { class: "kpi-row" },
            h(
              "span",
              null,
              h("span", { class: "kpi-val mono", style: `color:${ctxColor};` }, fmtK(active)),
              " ",
              h("span", { class: "muted mono", style: "font-size:10.5px;" }, `/ ${fmtK(Math.round(cap))}`)
            ),
            h(
              "span",
              {
                class: "mono",
                style: `font-size:15px;font-weight:700;color:${hitColor};`,
                title: t(`缓存命中率水位线: ${curHitWatermark}%（5 级色阶平滑过渡）`, `Cache hit watermark: ${curHitWatermark}% (5-tier scale)`)
              },
              `${hitVal}% `,
              h("span", { style: "font-size:9.5px;font-weight:400;color:var(--nc-muted);" }, t("命中", "Hit"))
            )
          ),
          h(
            "div",
            { class: "budget-wrap" },
            h("div", { style: `width:${cacheW}%;background:var(--nc-green)` }),
            h("div", { style: `width:${uncachedW}%;background:var(--nc-amber)` }),
            h("div", { class: "budget-tick", style: `left:${ttftPos}%`, title: t("150K 拐点", "150K Cliff") }),
            envPos
              ? h("div", { class: "budget-tick", style: `left:${envPos}%;background:var(--nc-red)`, title: t(`提醒线: ${fmtK(envTok)}`, `Notice: ${fmtK(envTok)}`) })
              : null
          ),
          h(
            "div",
            { class: "budget-labels mono" },
            h("span", null, "0"),
            h("span", null, t("150K 拐点", "150K Cliff")),
            envTok > 0
              ? h("span", { style: "color:var(--nc-red)" }, `${t("提醒", "Notice")} ${fmtK(envTok)}`)
              : h("span", null, t("提醒关", "Notice Off")),
            h("span", null, fmtK(Math.round(cap)))
          )
        ),
        h(
          "div",
          { class: "hero-side-col" },
          h(
            "div",
            { class: "micro-grid hero-micro-grid" },
            h(
              "div",
              { class: "micro-box", title: warmHitTip },
              h("div", { class: "micro-k" }, t("缓存命中率", "Cache Hit")),
              h("div", { class: "micro-v", style: `color:${warmHitColor}` }, `${warmHitVal}%`)
            ),
            h(
              "div",
              { class: "micro-box", title: missTip },
              h("div", { class: "micro-k" }, t("累计未命中", "Total Miss")),
              h("div", { class: "micro-v", style: `color:${missColor}` }, fmtK(missTotal))
            ),
            h(
              "div",
              { class: "micro-box", title: t(`静态前缀 ${staticPrefixPct}%${prefixSplitTip}`, `Static prefix ${staticPrefixPct}%${prefixSplitTip}`) },
              h("div", { class: "micro-k" }, t("静态前缀", "Prefix")),
              h(
                "div",
                { class: "micro-v" },
                prefixUnknown ? "—" : fmtK(staticPrefix),
                " ",
                h("span", { style: "font-size:9.5px;font-weight:400;color:var(--nc-muted);" }, prefixUnknown ? "" : `(${staticPrefixPct}%)`)
              )
            ),
            h(
              "div",
              { class: "micro-box", title: t("步均增量", "Avg growth/turn") },
              h("div", { class: "micro-k" }, t("步均增长", "Avg/Turn")),
              h("div", { class: "micro-v" }, `+${fmtK(burnRate)}`)
            )
          ),
          h(
            "div",
            { class: "action-strip" },
            h(
              "button",
              { id: "hero-relay-btn", class: relayCls || null, title: t("基于当前进度新开干净对话 (/nooa-context new)", "Start clean relay session (/nooa-context new)") },
              makeRelayIcon(),
              h("span", { class: "btn-label" }, t("新开对话", "Relay"))
            ),
            h(
              "button",
              { id: "hero-compact-btn", class: compactCls || null, title: t("复制 /compact 指令 (/nooa-context compact)", "Copy /compact command (/nooa-context compact)") },
              makeCopyIcon(),
              h("span", { class: "btn-label" }, "/compact")
            ),
            h(
              "button",
              { id: "action-view-pack", class: "btn-ghost", title: t("导出零推理交接摘要 (/nooa-context export)", "Export handoff pack (/nooa-context export)") },
              makeExportIcon(),
              h("span", { class: "btn-label" }, t("导出", "Export"))
            )
          )
        )
      )
    )
  );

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
    heroCompactBtn.addEventListener("click", (e) => {
      copyTextWithFeedback(e.currentTarget, compactCmd, t("已复制 /compact", "Copied /compact"));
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
  const acBannerCompactBtn = document.getElementById("ac-banner-compact-btn");
  if (acBannerCompactBtn) {
    acBannerCompactBtn.addEventListener("click", (e) => {
      if (compactCmd) {
        copyTextWithFeedback(e.currentTarget, compactCmd, t("已复制 /compact", "Copied /compact"));
      }
    });
  }
  const acBannerRelayBtn = document.getElementById("ac-banner-relay-btn");
  if (acBannerRelayBtn) {
    acBannerRelayBtn.addEventListener("click", () => {
      document.getElementById("hero-relay-btn")?.click();
    });
  }
  syncAllCardStates();
}
