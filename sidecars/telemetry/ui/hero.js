function getStrategyPresetMap() {
  return {
    tight: {
      label: t("省流精控", "Tight"),
      sub: "120K · 180K",
      desc: t(
        "适配 200K 或严控成本：120K 起效 · 180K 提醒 · 30K 归档 · 8K/轮增速 · 5轮冷却",
        "For 200K or tight budgets: 120K floor · 180K notice · 30K archive · 8K/turn velocity · 5t cooldown"
      )
    },
    balanced: {
      label: t("平衡推荐", "Balanced"),
      sub: "250K · 350K",
      desc: t(
        "适配 500K 主力研发：250K 起效 · 350K 提醒 · 50K 归档 · 12K/轮增速 · 8轮冷却",
        "For 500K daily dev: 250K floor · 350K notice · 50K archive · 12K/turn velocity · 8t cooldown"
      )
    },
    relaxed: {
      label: t("长程免扰", "Relaxed"),
      sub: "300K · 460K",
      desc: t(
        "适配 500K–1M 低打扰长跑：300K 起效 · 460K 提醒 · 80K 归档 · 20K/轮增速 · 12轮冷却",
        "For 500K–1M long runs: 300K floor · 460K notice · 80K archive · 20K/turn velocity · 12t cooldown"
      )
    }
  };
}

async function saveNooaConfigPatch(patch, closeAfter = false) {
  const statusEl = document.getElementById("env-cfg-status");
  const cfgObj = state.session?.nooa?.config || state.globalConfig || {};
  const hasSessionOverride = Boolean(cfgObj.hasSessionOverride);
  const defaultScope = state.conversationId
    ? (state.cfgScope || (hasSessionOverride ? "session" : "global"))
    : "global";
  try {
    if (statusEl) {
      statusEl.style.display = "block";
      statusEl.style.color = "var(--nc-muted)";
      statusEl.textContent = t("保存中...", "Saving...");
    }
    const payload = {
      ...patch,
      scope: patch.scope || defaultScope,
      conversationId: state.conversationId || undefined
    };
    const res = await postJson("/api/config", payload);
    if (res?.config) {
      state.globalConfig = res.config;
    }
    state.pendingTtlMode = null;
    state.pendingTtlSec = null;
    if (payload.clearSessionOverride) {
      state.cfgScope = "global";
    }
    if (closeAfter) {
      closeSettingsModal();
    }
    if (state.conversationId) {
      await loadSession();
      await loadConversations();
    } else if (state.globalData) {
      await loadGlobal();
    }
    if (state.settingsOpen) {
      renderSettingsModal();
    }
  } catch (err) {
    if (statusEl) {
      statusEl.style.display = "block";
      statusEl.style.color = "var(--nc-red)";
      statusEl.textContent = t(
        `保存失败 (${err?.message || "unknown"})：请刷新或重启 NOOA 侧边栏进程`,
        `Save failed (${err?.message || "unknown"}): refresh or restart NOOA sidecar`
      );
    }
  }
}

async function openSettingsModal() {
  state.settingsOpen = true;
  state.pendingTtlMode = null;
  state.pendingTtlSec = null;
  const backdrop = document.getElementById("settings-modal-backdrop");
  if (!state.session?.nooa?.config && !state.globalConfig) {
    try {
      const q = state.conversationId ? `?conversationId=${encodeURIComponent(state.conversationId)}` : "";
      state.globalConfig = await fetchJson(`/api/config${q}`);
    } catch {}
  }
  renderSettingsModal();
  if (backdrop) backdrop.classList.remove("hidden");
}

function closeSettingsModal() {
  state.settingsOpen = false;
  state.pendingTtlMode = null;
  state.pendingTtlSec = null;
  const backdrop = document.getElementById("settings-modal-backdrop");
  if (backdrop) backdrop.classList.add("hidden");
}

function renderSettingsModal() {
  const bodyEl = document.getElementById("settings-modal-body");
  const metaEl = document.getElementById("settings-modal-meta");
  if (!bodyEl) return;

  const cfgObj = state.session?.nooa?.config || state.globalConfig || {};
  const thresholds = state.session?.thresholds || cfgObj || {};
  const presetMap = getStrategyPresetMap();
  const hasConv = Boolean(state.conversationId);
  const hasSessionOverride = Boolean(cfgObj.hasSessionOverride);
  const activeCfgScope = hasConv
    ? (state.cfgScope || (hasSessionOverride ? "session" : "global"))
    : "global";
  const activePreset = cfgObj.preset || thresholds.preset || "balanced";
  const isPaused = Boolean(cfgObj.paused);
  const curMinActiveTok = cfgObj.minActiveTokens ?? thresholds.minActiveTokens ?? 250000;
  const envTok = Number(cfgObj.envelopeTokens ?? thresholds.envelopeTokens ?? 350000) || 0;
  const curDeltaTok = cfgObj.deltaVarTokens ?? thresholds.deltaVarTokens ?? 50000;
  const curVelTok = cfgObj.toolVelocityTokens ?? thresholds.toolVelocityTokens ?? 12000;
  const curDupTok = cfgObj.dupReclaimTokens ?? thresholds.dupReclaimTokens ?? 8000;
  const curColdTok = cfgObj.minColdReclaimTokens ?? thresholds.minColdReclaimTokens ?? 30000;
  const curCooldown = cfgObj.cooldownTurns ?? thresholds.cooldownTurns ?? 8;
  const curHitWatermark = Math.max(1, Math.min(100, Number(cfgObj.cacheHitWatermarkPct ?? thresholds.cacheHitWatermarkPct ?? 90) || 90));
  const curTtlMode = state.pendingTtlMode ?? cfgObj.ttlMode ?? thresholds.ttlMode ?? "auto";
  const curTtl = state.pendingTtlSec ?? cfgObj.ttlSeconds ?? 300;
  const ttlMeta = state.session?.summary?.ttl || thresholds.ttlMeta || null;
  const liveTtlSec = Number(thresholds.ttlSeconds) || Number(ttlMeta?.ttlSeconds) || 300;
  const ttlHintText = ttlMeta?.estimated
    ? t(
        `当前模型 ${ttlMeta.matchedKey || ttlMeta.model || "unknown"}：动态估算 ${fmtTtlShort(liveTtlSec)}（${ttlMeta.sampleCount} 样本：${ttlMeta.warmCount}热/${ttlMeta.coldCount}冷）`,
        `Current (${ttlMeta.matchedKey || ttlMeta.model || "unknown"}): estimated ${fmtTtlShort(liveTtlSec)} (${ttlMeta.sampleCount} samples: ${ttlMeta.warmCount} warm/${ttlMeta.coldCount} cold)`
      )
    : curTtlMode === "manual"
      ? t(`当前使用手动固定档位：${fmtTtlShort(curTtl)}`, `Manual fixed TTL: ${fmtTtlShort(curTtl)}`)
      : t(
          `当前历史样本不足（${ttlMeta?.sampleCount || 0} 条），回退默认 ${fmtTtlShort(curTtl)}`,
          `Insufficient history (${ttlMeta?.sampleCount || 0} samples), using fallback ${fmtTtlShort(curTtl)}`
        );
  const presetDesc = presetMap[activePreset]
    ? presetMap[activePreset].desc
    : t(
        `自定义策略：起效 ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "不限"} · 提醒 ${envTok > 0 ? fmtK(envTok) : "关"} · 步长 ${fmtK(curDeltaTok)} · 冷却 ${curCooldown}轮`,
        `Custom: floor ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "none"} · notice ${envTok > 0 ? fmtK(envTok) : "off"} · step ${fmtK(curDeltaTok)} · cooldown ${curCooldown}t`
      );

  if (metaEl) {
    metaEl.textContent = hasConv
      ? t(
          `当前会话 ${state.conversationId.slice(0, 8)} · ${hasSessionOverride ? "独立策略" : "继承全局"}`,
          `Session ${state.conversationId.slice(0, 8)} · ${hasSessionOverride ? "Custom override" : "Inherits global"}`
        )
      : t("全局默认策略", "Global default policy");
  }

  bodyEl.innerHTML = `
    <div class="settings-group">
      <div class="settings-group-title">
        <span>${t("告警与显示", "Alerts & Display")}</span>
      </div>
      <div class="settings-row">
        <label class="settings-row-label" for="cfg-hit-watermark">
          <span>${t("缓存命中率水位线 (%)", "Cache Hit Watermark (%)")}</span>
          <span class="settings-row-hint">${t("默认 90% · 低于水位标黄，掉零标红", "Default 90% · amber below, red at 0%")}</span>
        </label>
        <input id="cfg-hit-watermark" class="settings-num-input" type="number" min="1" max="100" step="5" value="${curHitWatermark}" />
      </div>
      <div class="settings-row">
        <div class="settings-row-label">
          <span>${t("本会话提醒静音", "Mute Session Signals")}</span>
          <span class="settings-row-hint">${hasConv ? t("暂停当前会话的上下文水位提醒", "Pause context signals for this session") : t("仅在会话视图可用", "Available in session view")}</span>
        </div>
        <button type="button" id="settings-pause-btn" class="env-preset-btn" ${hasConv ? "" : "disabled"} style="${isPaused ? "border-color:var(--nc-amber);color:var(--nc-amber);" : ""}">${isPaused ? t("已静音 · 恢复", "Paused · Resume") : t("正常 · 静音", "Active · Mute")}</button>
      </div>
      <div class="settings-row">
        <div class="settings-row-label">
          <span>${t("界面语言", "Language")}</span>
        </div>
        <div class="settings-seg">
          <button type="button" data-settings-lang="zh" class="${state.lang !== "en" ? "active" : ""}">中文</button>
          <button type="button" data-settings-lang="en" class="${state.lang === "en" ? "active" : ""}">EN</button>
        </div>
      </div>
      <div class="settings-row">
        <div class="settings-row-label">
          <span>${t("主题外观", "Theme")}</span>
        </div>
        <div class="settings-seg">
          <button type="button" data-settings-theme="auto" class="${state.themePref === "auto" ? "active" : ""}">${t("跟随", "Auto")}</button>
          <button type="button" data-settings-theme="light" class="${state.themePref === "light" ? "active" : ""}">${t("浅色", "Light")}</button>
          <button type="button" data-settings-theme="dark" class="${state.themePref === "dark" ? "active" : ""}">${t("深色", "Dark")}</button>
        </div>
      </div>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">
        <span>${t("治理策略与物理阈值", "Governance Policy & Thresholds")}</span>
        ${hasSessionOverride && hasConv ? `<button type="button" id="clear-session-cfg-btn" class="env-preset-btn" title="${t("清除本会话独立覆盖，恢复继承全局策略", "Clear session override and inherit global policy")}">${t("继承全局", "Inherit Global")}</button>` : ""}
      </div>
      ${hasConv ? `
        <div class="scope-row">
          <div class="scope-seg">
            <button type="button" data-cfg-scope="session" class="${activeCfgScope === "session" ? "active" : ""}">${t("仅当前会话", "This Session")}</button>
            <button type="button" data-cfg-scope="global" class="${activeCfgScope === "global" ? "active" : ""}">${t("全局默认", "Global Default")}</button>
          </div>
        </div>
      ` : ""}
      <div class="preset-grid">
        ${["tight", "balanced", "relaxed"].map((pid) => `
          <button type="button" class="preset-card ${activePreset === pid ? "active" : ""}" data-strategy-preset="${pid}">
            <span>${esc(presetMap[pid].label)}</span>
            <span class="preset-sub">${esc(presetMap[pid].sub)}</span>
          </button>
        `).join("")}
      </div>
      <div class="preset-desc">${esc(presetDesc)}${activeCfgScope === "session" ? t("（保存仅作用于当前会话）", " (applies to this session only)") : t("（保存为全局默认策略）", " (saves as global default)")}</div>
      <div class="fine-grid">
        <div class="fine-field">
          <label for="cfg-min-active-k">${t("0. 治理起效门槛 (K, 0=不限)", "0. Active Floor (K, 0=none)")}</label>
          <input id="cfg-min-active-k" type="number" min="0" step="10" value="${Math.round(curMinActiveTok / 1000)}" />
        </div>
        <div class="fine-field">
          <label for="cfg-envelope-k">${t("1. 提醒线 (K, 0=关)", "1. Notice Line (K, 0=off)")}</label>
          <input id="cfg-envelope-k" type="number" min="0" step="10" value="${Math.round(envTok / 1000)}" />
        </div>
        <div class="fine-field">
          <label for="cfg-delta-k">${t("2. 归档步长 (K)", "2. Archive Step (K)")}</label>
          <input id="cfg-delta-k" type="number" min="5" step="5" value="${Math.round(curDeltaTok / 1000)}" />
        </div>
        <div class="fine-field">
          <label for="cfg-vel-k">${t("3a. 工具增速门槛 (K/轮)", "3a. Tool Velocity (K/turn)")}</label>
          <input id="cfg-vel-k" type="number" min="0" step="1" value="${Math.round(curVelTok / 1000)}" />
        </div>
        <div class="fine-field">
          <label for="cfg-dup-k">${t("3b. 重复读门槛 (K, 0=关)", "3b. Dup Read Floor (K, 0=off)")}</label>
          <input id="cfg-dup-k" type="number" min="0" step="1" value="${Math.round(curDupTok / 1000)}" />
        </div>
        <div class="fine-field">
          <label for="cfg-cooldown">${t("4. 退避冷却 (轮, 2-30)", "4. Cooldown (turns, 2-30)")}</label>
          <input id="cfg-cooldown" type="number" min="2" max="30" step="1" value="${curCooldown}" />
        </div>
        <div class="fine-field">
          <label for="cfg-cold-k">${t("5a. 冷窗最低冗余 (K)", "5a. Cold Reclaim Min (K)")}</label>
          <input id="cfg-cold-k" type="number" min="0" step="5" value="${Math.round(curColdTok / 1000)}" />
        </div>
      </div>
      <div class="fine-field">
        <label>${t("5b. 云端缓存 TTL（默认从历史自动估算）", "5b. Cloud Cache TTL (auto-estimated from history)")}</label>
        <div class="ttl-seg">
          <button type="button" data-ttl-mode="auto" class="${curTtlMode === "auto" ? "active" : ""}">${t("自动估算", "Auto (History)")}</button>
          <button type="button" data-ttl-mode="manual" data-ttl-opt="300" class="${curTtlMode === "manual" && curTtl <= 600 ? "active" : ""}">${t("5 分钟 (300s)", "5m (300s)")}</button>
          <button type="button" data-ttl-mode="manual" data-ttl-opt="3600" class="${curTtlMode === "manual" && curTtl > 600 ? "active" : ""}">${t("1 小时 (3600s)", "1h (3600s)")}</button>
        </div>
        <span class="settings-row-hint" style="margin-top:3px;">${esc(ttlHintText)}</span>
      </div>
    </div>

    <div class="settings-actions">
      <button type="button" id="fine-save-btn" class="btn-primary">${t("保存设置", "Save Settings")}</button>
      <button type="button" id="fine-reset-btn">${activeCfgScope === "session" ? t("恢复继承全局", "Inherit Global") : t("恢复默认 (平衡)", "Reset (Balanced)")}</button>
    </div>
    <div id="env-cfg-status" style="font-size:10px;color:var(--nc-red);display:none;"></div>
  `;

  bodyEl.querySelectorAll("[data-settings-lang]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyLang(btn.getAttribute("data-settings-lang"), true);
    });
  });
  bodyEl.querySelectorAll("[data-settings-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyTheme(btn.getAttribute("data-settings-theme"), true);
    });
  });
  const pauseBtn = document.getElementById("settings-pause-btn");
  if (pauseBtn && hasConv) {
    pauseBtn.addEventListener("click", () => {
      saveNooaConfigPatch({ scope: "session", paused: !isPaused }, false);
    });
  }
  bodyEl.querySelectorAll("[data-cfg-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.cfgScope = btn.getAttribute("data-cfg-scope") === "session" ? "session" : "global";
      renderSettingsModal();
    });
  });
  const clearSessionBtn = document.getElementById("clear-session-cfg-btn");
  if (clearSessionBtn) {
    clearSessionBtn.addEventListener("click", () => {
      saveNooaConfigPatch({ scope: "session", clearSessionOverride: true }, false);
    });
  }
  bodyEl.querySelectorAll("[data-strategy-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-strategy-preset");
      if (pid) saveNooaConfigPatch({ preset: pid }, false);
    });
  });
  bodyEl.querySelectorAll("[data-ttl-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-ttl-mode") === "manual" ? "manual" : "auto";
      state.pendingTtlMode = mode;
      const opt = Number(btn.getAttribute("data-ttl-opt"));
      if (mode === "manual" && Number.isFinite(opt) && opt >= 60) {
        state.pendingTtlSec = opt;
      }
      renderSettingsModal();
    });
  });
  const fineSaveBtn = document.getElementById("fine-save-btn");
  if (fineSaveBtn) {
    fineSaveBtn.addEventListener("click", () => {
      const readK = (id, minVal) => {
        const v = Number(document.getElementById(id)?.value);
        return Number.isFinite(v) && v >= minVal ? Math.round(v * 1000) : undefined;
      };
      const cd = Number(document.getElementById("cfg-cooldown")?.value);
      const wm = Number(document.getElementById("cfg-hit-watermark")?.value);
      const patch = {
        minActiveTokens: readK("cfg-min-active-k", 0),
        envelopeTokens: readK("cfg-envelope-k", 0),
        deltaVarTokens: readK("cfg-delta-k", 5),
        toolVelocityTokens: readK("cfg-vel-k", 0),
        dupReclaimTokens: readK("cfg-dup-k", 0),
        minColdReclaimTokens: readK("cfg-cold-k", 0),
        cacheHitWatermarkPct: Number.isFinite(wm) ? Math.max(1, Math.min(100, Math.round(wm))) : undefined,
        cooldownTurns: Number.isFinite(cd) ? Math.max(2, Math.min(30, Math.round(cd))) : undefined,
        ttlMode: curTtlMode,
        ...(curTtlMode === "manual" ? { ttlSeconds: curTtl } : {})
      };
      saveNooaConfigPatch(patch, true);
    });
  }
  const fineResetBtn = document.getElementById("fine-reset-btn");
  if (fineResetBtn) {
    fineResetBtn.addEventListener("click", () => {
      if (activeCfgScope === "session") {
        saveNooaConfigPatch({ scope: "session", clearSessionOverride: true }, false);
      } else {
        saveNooaConfigPatch({ scope: "global", reset: true }, false);
      }
    });
  }
}

function renderHero() {
  const s = state.session?.summary || {};
  const nooa = state.session?.nooa || {};
  const turns = state.session?.turns || [];
  const last = turns[turns.length - 1];
  const thresholds = state.session?.thresholds || {
    modelWindowTokens: 500000,
    envelopeTokens: 350000,
    deltaVarTokens: 25000,
    ttlSeconds: 300,
    ttftCliff: 150000
  };
  const sig = nooa.signalState || {};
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
  const be = s.breakEven || {
    isColdNow: liveColdByTtl,
    stayCostTokens: 0,
    kStar: 0,
    coldSaveFirstTurnTokens: 0
  };

  const effectiveColdOpportunity =
    liveColdByTtl && ((diag?.reclaimableTokens || 0) >= 20000 || coldTargetActive >= 60000);
  const effectiveRegimeKey = reg.unackedOverEnvelope
    ? "envelope_notice"
    : effectiveColdOpportunity
      ? "cold"
      : reg.key;
  const effectiveRegimeLabel = reg.unackedOverEnvelope
    ? t("超提醒线未履约", "Over Notice (Unacked)")
    : effectiveColdOpportunity
      ? t("零成本冷窗", "Zero-Cost Cold Window")
      : (state.lang === "en" ? (reg.key || "cruise") : reg.labelZh);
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

  const kind = liveColdByTtl ? "cold" : (s.lastTurnStartKind || "cold");
  const kindCls = kind === "warm" ? "pill-warm" : (kind === "partial" ? "pill-partial" : "pill-cold");
  const archCount = (nooa.archives || []).length;
  const cpLabel = nooa.latestCheckpoint ? `CP#${nooa.latestCheckpoint.id}` : t("无CP", "No CP");
  const runway = s.runway || {};
  const burnRate = runway.burnRatePerTurn || 0;
  const sentCount = sig.totalSignalsSent || 0;
  const ackedCount = sig.totalSignalsAcked || 0;
  const compLabel = sentCount > 0 ? `${ackedCount}/${sentCount}` : t("静默", "Idle");

  const coldFirstSave = liveColdByTtl
    ? Math.max(0, Math.round(active - Math.max(4000, Math.round(active * 0.16))))
    : (be.coldSaveFirstTurnTokens || 0);
  const roiCls = effectiveRegimeKey === "envelope_notice"
    ? "danger"
    : effectiveColdOpportunity
      ? "cold"
      : "win";
  const roiLeft = effectiveColdOpportunity
    ? `TTL 已冷 · K*=1 首轮接力立省 ~${fmtK(coldFirstSave)}`
    : effectiveRegimeKey === "envelope_notice"
      ? `已超软提醒线 ${fmtK(envTok)}（不强制拦截）· 已备好交接摘要`
      : `0.1x 热前缀保护 · 压缩需 K*=${be.kStar || 1} 轮回本`;
  const roiRight = liveColdByTtl
    ? `续聊全价 ${fmtK(active)}`
    : `单轮 ${fmtK(be.stayCostTokens || 0)}`;

  const cfgObj = nooa.config || {};
  const isPaused = Boolean(cfgObj.paused);
  const staticPrefix = Number(s.staticPrefixTokens) || 0;
  const prefixPb = s.prefixBreakdown || null;
  const staticPrefixPct = active > 0 && staticPrefix > 0 ? Math.min(100, Math.round((staticPrefix / active) * 100)) : 0;
  const coldRestartCost = staticPrefix > 0 ? Math.round((staticPrefix + 2000) * 0.9) : 0;
  const prefixSplitTip = prefixPb
    ? t(
        `（用户 Rules ~${fmtK(prefixPb.rulesTokens)} + Skills ~${fmtK(prefixPb.skillsTokens)} + 平台/MCP 残差 ~${fmtK(prefixPb.platformResidualTokens)}）`,
        ` (Rules ~${fmtK(prefixPb.rulesTokens)} + Skills ~${fmtK(prefixPb.skillsTokens)} + Platform/MCP ~${fmtK(prefixPb.platformResidualTokens)})`
      )
    : "";
  const activePreset = cfgObj.preset || thresholds.preset || "balanced";
  const hasSessionOverride = Boolean(cfgObj.hasSessionOverride);
  const presetMap = getStrategyPresetMap();
  const presetBadgeLabel = presetMap[activePreset] ? presetMap[activePreset].label : t("自定义", "Custom");
  const curHitWatermark = Math.max(1, Math.min(100, Number(cfgObj.cacheHitWatermarkPct ?? thresholds.cacheHitWatermarkPct ?? 90) || 90));
  const heroHintText = `${fmtK(active)} · Hit ${liveColdByTtl ? 0 : (s.lastTurnCacheHitPct ?? 0)}% · ${effectiveRegimeLabel}`;

  const isOrchestrator = s.sessionMode === "orchestrator";
  const tracks = s.tracks || [];
  const missTip = isOrchestrator
    ? ["single", "planner", "executor"].map((role) => ({ role, track: tracks.find((track) => track.role === role) }))
      .filter(({ role, track }) => role === "planner" || role === "executor" || (track && track.totalMissTokens > 0))
      .map(({ role, track }) => `${role === "single" ? "Single" : (role === "planner" ? "Plan" : "Exec")} ${fmtK(track?.totalMissTokens || 0)}`).join(" + ")
    : t("累计未命中 Token", "Total uncached tokens");
  const prefixUnknown = s.sessionMode && s.sessionMode !== "single" && s.staticPrefixTokens == null;
  const compactCmd = buildCompactCommand(state.session, diag);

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
        if (planTr) parts.push(`Plan ${planTr.warmHitPct ?? "--"}%`);
        if (execTr) parts.push(`Exec ${execTr.warmHitPct ?? "--"}%`);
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
        ${s.sessionMode === "model_switch" ? `<span class="switch-badge" title="${esc(last?.model || "")}">${esc(shortModelName(last?.model))} · ⇄ ${esc(s.manualSwitchCount || 0)}</span>` : ""}
        ${(s.cacheBreakCount || 0) > 0 ? `<button id="jump-break-btn" class="env-preset-btn" style="border-color:rgba(244,63,94,0.45);color:var(--nc-red);" title="${t("点击跳转到最近一次缓存中断", "Jump to latest cache break")}">${t("中断", "Breaks")} ${esc(s.cacheBreakCount)}</button>` : ""}
      </span>
      <span style="display:inline-flex;gap:4px;align-items:center;">
        <button id="toggle-pause-btn" class="env-preset-btn" style="${isPaused ? "border-color:var(--nc-amber);color:var(--nc-amber);" : ""}" title="${isPaused ? t("恢复提醒", "Resume signals") : t("暂停提醒", "Pause signals")}">${isPaused ? t("已静音", "Paused") : t("静音", "Mute")}</button>
        <button id="open-settings-btn" class="policy-status-btn" type="button" title="${t("点击打开设置", "Open settings")}">${esc(presetBadgeLabel)}${hasSessionOverride ? "*" : ""}</button>
      </span>
    </div>
    <div id="hero-card-body" class="card-body-wrap hero-compact-body">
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
              <div class="micro-k">${t("累计 Miss", "Miss")}</div>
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
            <button id="hero-compact-btn" class="${compactCls}" title="${t("复制 /compact 指令 (/nooa-context compact)", "Copy /compact command (/nooa-context compact)")}">${ICON_COPY}<span class="btn-label">/compact</span></button>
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
  const optBanner = document.getElementById("opt-banner");
  if (optBanner) {
    optBanner.addEventListener("click", () => {
      if (state.collapsedCards["req-card"]) {
        state.collapsedCards["req-card"] = false;
        persistCollapsedCards();
        syncAllCardStates();
      }
      state.activeTab = "diagnose";
      renderRequestPanel();
      document.getElementById("req-header").scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }
  const actionViewPackBtn = document.getElementById("action-view-pack");
  if (actionViewPackBtn) {
    actionViewPackBtn.addEventListener("click", async () => {
      try {
        const pack = await fetchJson(`/api/recovery-pack?conversationId=${encodeURIComponent(state.conversationId)}`);
        openStaticTextModal({
          title: t(
            `会话交接摘要（已合并 ${pack.archiveCount} 条归档 · 0 Token）`,
            `Session Handoff Pack (${pack.archiveCount} archives merged · 0 tokens)`
          ),
          meta: t(
            `conversation ${state.conversationId.slice(0, 8)} · 本地免费生成`,
            `conversation ${state.conversationId.slice(0, 8)} · generated locally`
          ),
          fullText: pack.markdown || ""
        });
      } catch {}
    });
  }
  const heroCompactBtn = document.getElementById("hero-compact-btn");
  if (heroCompactBtn) {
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
  syncAllCardStates();
}
