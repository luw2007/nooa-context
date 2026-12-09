let _settingsSaveSeq = 0;
let _settingsStatusTimer = null;
const _settingsInputTimers = new Map();

function getStrategyPresetMap() {
  return {
    tight: {
      label: t("省流精控", "Tight"),
      sub: "120K · 180K",
      tip: t("起效 120K · 提醒 180K · 步长 30K · 冷却 5轮", "Floor 120K · Notice 180K · Step 30K · 5t cooldown"),
      values: {
        minActiveTokens: 120000,
        envelopeTokens: 180000,
        deltaVarTokens: 30000,
        toolVelocityTokens: 8000,
        dupReclaimTokens: 4000,
        cooldownTurns: 5,
        minColdReclaimTokens: 18000,
        ttlMode: "auto",
        ttlSeconds: 300
      }
    },
    balanced: {
      label: t("平衡推荐", "Balanced"),
      sub: "250K · 350K",
      tip: t("起效 250K · 提醒 350K · 步长 50K · 冷却 8轮", "Floor 250K · Notice 350K · Step 50K · 8t cooldown"),
      values: {
        minActiveTokens: 250000,
        envelopeTokens: 350000,
        deltaVarTokens: 50000,
        toolVelocityTokens: 12000,
        dupReclaimTokens: 8000,
        cooldownTurns: 8,
        minColdReclaimTokens: 30000,
        ttlMode: "auto",
        ttlSeconds: 300
      }
    },
    relaxed: {
      label: t("长程免扰", "Relaxed"),
      sub: "300K · 460K",
      tip: t("起效 300K · 提醒 460K · 步长 80K · 冷却 12轮", "Floor 300K · Notice 460K · Step 80K · 12t cooldown"),
      values: {
        minActiveTokens: 300000,
        envelopeTokens: 460000,
        deltaVarTokens: 80000,
        toolVelocityTokens: 20000,
        dupReclaimTokens: 15000,
        cooldownTurns: 12,
        minColdReclaimTokens: 50000,
        ttlMode: "auto",
        ttlSeconds: 300
      }
    }
  };
}

// Keep in sync with lib/auto-compact.mjs for instant local previews.
function resolveAutoCompactParams({ config = {}, effectiveTtlSec = 300 } = {}) {
  const mode = config.autoCompactMode === "auto" ? "auto" : "manual";
  const profile = ["aggressive", "balanced", "conservative"].includes(config.autoCompactProfile)
    ? config.autoCompactProfile
    : "balanced";
  const ttlSec = Math.max(60, Number(effectiveTtlSec) || 300);
  const ttlSafeCutoffSec = Math.max(60, Math.floor(ttlSec * 0.9));
  const cooldown = Math.max(2, Number(config.cooldownTurns) || 8);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let minTurns, maxIdleSec, triggerRatio, minTtlSec;

  if (mode === "auto") {
    if (profile === "aggressive") {
      minTurns = clamp(Math.round(cooldown * 1.0), 8, 14);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 2100, Math.max(300, Math.round(ttlSec * 0.45)));
      triggerRatio = 0.55;
      minTtlSec = 300;
    } else if (profile === "conservative") {
      minTurns = clamp(Math.round(cooldown * 2.25), 14, 24);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 3000, Math.max(900, Math.round(ttlSec * 0.7)));
      triggerRatio = 0.65;
      minTtlSec = 900;
    } else {
      minTurns = clamp(Math.round(cooldown * 1.5), 10, 18);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 2700, Math.max(600, Math.round(ttlSec * 0.6)));
      triggerRatio = 0.55;
      minTtlSec = 600;
    }
  } else {
    minTurns = Math.max(1, Number(config.autoCompactMinTurns) || 6);
    maxIdleSec = Math.max(60, Number(config.autoCompactMaxIdleSec) || 1800);
    triggerRatio = 0.65;
    minTtlSec = 0;
  }

  const coldCutoffSec = Math.min(maxIdleSec, ttlSafeCutoffSec);
  const triggerIdleSec = coldCutoffSec <= 150
    ? Math.max(30, Math.floor(coldCutoffSec * 0.5))
    : Math.max(120, Math.min(coldCutoffSec - 30, Math.floor(coldCutoffSec * triggerRatio)));
  const shortTtlSkipped = mode === "auto" && ttlSec < minTtlSec;
  return { mode, profile, minTurns, maxIdleSec, triggerRatio, minTtlSec, shortTtlSkipped, ttlSafeCutoffSec, coldCutoffSec, triggerIdleSec };
}

function resolveDefaultCfgScope() {
  const hasSessionOverride = Boolean(state.session?.nooa?.config?.hasSessionOverride);
  if (!state.conversationId) return "global";
  return state.cfgScope || (hasSessionOverride ? "session" : "global");
}

function setSettingsMetaFeedback(text, color = null, autoClearMs = 0) {
  const metaEl = document.getElementById("settings-modal-meta");
  if (!metaEl) return;
  if (_settingsStatusTimer) {
    clearTimeout(_settingsStatusTimer);
    _settingsStatusTimer = null;
  }
  metaEl.textContent = text;
  metaEl.style.color = color || "";
  if (autoClearMs > 0) {
    _settingsStatusTimer = setTimeout(() => {
      _settingsStatusTimer = null;
      if (state.settingsOpen) updateSettingsMetaDefault();
    }, autoClearMs);
  }
}

function updateSettingsMetaDefault() {
  const metaEl = document.getElementById("settings-modal-meta");
  if (!metaEl) return;
  const hasConv = Boolean(state.conversationId);
  const hasSessionOverride = Boolean(state.session?.nooa?.config?.hasSessionOverride);
  metaEl.style.color = "";
  metaEl.textContent = hasConv
    ? t(
        `会话 ${state.conversationId.slice(0, 8)} · ${hasSessionOverride ? "独立覆盖" : "继承全局"}`,
        `Session ${state.conversationId.slice(0, 8)} · ${hasSessionOverride ? "Override" : "Global"}`
      )
    : t("全局默认", "Global Default");
}

function applyOptimisticPatch(target, patch) {
  const next = { ...(target || {}) };
  const presets = getStrategyPresetMap();
  if (patch.reset) {
    Object.assign(next, presets.balanced.values, {
      preset: "balanced",
      modelWindowTokens: 500000,
      cacheHitWatermarkPct: 90,
      autoArchiveOnRelay: false,
      autoCompactEnabled: false,
      autoCompactMode: "auto",
      autoCompactProfile: "balanced",
      autoCompactMinTurns: 6,
      autoCompactMaxIdleSec: 1800
    });
  }
  if (patch.preset && presets[patch.preset]) {
    Object.assign(next, presets[patch.preset].values, { preset: patch.preset });
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || k === "scope" || k === "conversationId" || k === "clearSessionOverride" || k === "reset") continue;
    next[k] = v;
  }
  return next;
}

function isEditingSettingsInput() {
  const bodyEl = document.getElementById("settings-modal-body");
  const active = document.activeElement;
  return Boolean(bodyEl && active && bodyEl.contains(active) && active.tagName === "INPUT");
}

async function saveNooaConfigPatch(patch, closeAfter = false) {
  const scope = patch.scope || resolveDefaultCfgScope();
  const payload = {
    ...patch,
    scope,
    conversationId: state.conversationId || undefined
  };

  // Snapshot for graceful rollback
  const prevGlobal = state.globalConfig ? { ...state.globalConfig } : null;
  const prevSessionCfg = state.session?.nooa?.config ? { ...state.session.nooa.config } : null;
  const prevScope = state.cfgScope;
  const seq = ++_settingsSaveSeq;

  // Optimistic UI update (0ms perceived latency)
  state.settingsSaveError = null;
  if (scope === "global") {
    state.globalConfig = applyOptimisticPatch(state.globalConfig || prevSessionCfg || {}, payload);
    if (state.session?.nooa?.config) {
      if (!state.session.nooa.config.hasSessionOverride) {
        state.session.nooa.config = applyOptimisticPatch(state.session.nooa.config, payload);
      } else if (payload.autoArchiveOnRelay !== undefined) {
        state.session.nooa.config = {
          ...state.session.nooa.config,
          autoArchiveOnRelay: Boolean(payload.autoArchiveOnRelay)
        };
      }
    }
  } else if (state.session?.nooa?.config) {
    if (payload.clearSessionOverride) {
      state.session.nooa.config = {
        ...(state.globalConfig || prevSessionCfg || {}),
        hasSessionOverride: false,
        scope: "global"
      };
      state.cfgScope = "global";
    } else {
      state.session.nooa.config = {
        ...applyOptimisticPatch(state.session.nooa.config, payload),
        hasSessionOverride: true,
        scope: "session"
      };
    }
  }

  if (closeAfter) {
    closeSettingsModal();
  } else if (state.settingsOpen && !isEditingSettingsInput()) {
    renderSettingsModal();
  }
  if (state.settingsOpen) {
    setSettingsMetaFeedback(t("保存中...", "Saving..."), "var(--nc-muted)");
  }

  try {
    const res = await postJson("/api/config", payload);
    if (seq !== _settingsSaveSeq) return;

    if (scope === "global") {
      if (res?.config && !res.config.hasSessionOverride) {
        state.globalConfig = res.config;
      } else {
        try {
          state.globalConfig = await fetchJson("/api/config?scope=global");
        } catch {}
      }
    } else if (res?.config && state.session?.nooa) {
      state.session.nooa.config = res.config;
    }

    if (state.settingsOpen) {
      if (!isEditingSettingsInput()) renderSettingsModal();
      setSettingsMetaFeedback(t("已保存", "Saved"), "var(--nc-green)", 1600);
    }

    // Background telemetry sync without blocking interaction
    if (state.conversationId) {
      loadSession().catch(() => {});
      loadConversations().catch(() => {});
    } else if (state.globalData) {
      loadGlobal().catch(() => {});
    }
  } catch (err) {
    if (seq !== _settingsSaveSeq) return;
    // Graceful degradation: roll back optimistic state & surface error
    state.globalConfig = prevGlobal;
    if (state.session?.nooa && prevSessionCfg) {
      state.session.nooa.config = prevSessionCfg;
    }
    state.cfgScope = prevScope;
    state.settingsSaveError = t(
      `保存失败（${err?.message || "未知错误"}），已恢复原值`,
      `Save failed (${err?.message || "unknown"}), reverted`
    );
    if (state.settingsOpen) {
      renderSettingsModal();
      setSettingsMetaFeedback(t("保存失败", "Save failed"), "var(--nc-red)", 3000);
    }
  }
}

function scheduleInputSave(key, patch, delayMs = 450) {
  const prev = _settingsInputTimers.get(key);
  if (prev) clearTimeout(prev);
  if (delayMs <= 0) {
    _settingsInputTimers.delete(key);
    saveNooaConfigPatch(patch, false);
    return;
  }
  const timer = setTimeout(() => {
    _settingsInputTimers.delete(key);
    saveNooaConfigPatch(patch, false);
  }, delayMs);
  _settingsInputTimers.set(key, timer);
}

function openSettingsModal() {
  state.settingsOpen = true;
  state.settingsSaveError = null;
  const backdrop = document.getElementById("settings-modal-backdrop");
  // Render immediately for 0ms perceived latency, then sync global config in background
  renderSettingsModal();
  if (backdrop) backdrop.classList.remove("hidden");
  fetchJson("/api/config?scope=global")
    .then((cfg) => {
      if (!cfg) return;
      state.globalConfig = cfg;
      if (state.settingsOpen && !isEditingSettingsInput()) {
        renderSettingsModal();
      }
    })
    .catch(() => {});
}

function closeSettingsModal() {
  state.settingsOpen = false;
  state.settingsSaveError = null;
  for (const timer of _settingsInputTimers.values()) clearTimeout(timer);
  _settingsInputTimers.clear();
  if (_settingsStatusTimer) {
    clearTimeout(_settingsStatusTimer);
    _settingsStatusTimer = null;
  }
  const backdrop = document.getElementById("settings-modal-backdrop");
  if (backdrop) backdrop.classList.add("hidden");
}

function renderSettingsModal() {
  const bodyEl = document.getElementById("settings-modal-body");
  if (!bodyEl) return;

  const sessionCfgObj = state.session?.nooa?.config || {};
  const presetMap = getStrategyPresetMap();
  const hasConv = Boolean(state.conversationId);
  const hasSessionOverride = Boolean(sessionCfgObj.hasSessionOverride);
  const activeCfgScope = resolveDefaultCfgScope();
  const cfgObj = activeCfgScope === "global"
    ? (state.globalConfig || sessionCfgObj)
    : (sessionCfgObj || state.globalConfig || {});
  const thresholds = activeCfgScope === "global"
    ? cfgObj
    : (state.session?.thresholds || cfgObj || {});
  const activePreset = cfgObj.preset || thresholds.preset || "balanced";
  const isPaused = Boolean(sessionCfgObj.paused);
  const curModelWindowTok = cfgObj.modelWindowTokens ?? thresholds.modelWindowTokens ?? 500000;
  const curMinActiveTok = cfgObj.minActiveTokens ?? thresholds.minActiveTokens ?? 250000;
  const envTok = Number(cfgObj.envelopeTokens ?? thresholds.envelopeTokens ?? 350000) || 0;
  const curDeltaTok = cfgObj.deltaVarTokens ?? thresholds.deltaVarTokens ?? 50000;
  const curVelTok = cfgObj.toolVelocityTokens ?? thresholds.toolVelocityTokens ?? 12000;
  const curDupTok = cfgObj.dupReclaimTokens ?? thresholds.dupReclaimTokens ?? 8000;
  const curColdTok = cfgObj.minColdReclaimTokens ?? thresholds.minColdReclaimTokens ?? 30000;
  const curCooldown = cfgObj.cooldownTurns ?? thresholds.cooldownTurns ?? 8;
  const curHitWatermark = Math.max(1, Math.min(100, Number(cfgObj.cacheHitWatermarkPct ?? thresholds.cacheHitWatermarkPct ?? 90) || 90));
  const curAutoArchiveOnRelay = Boolean(state.globalConfig?.autoArchiveOnRelay ?? sessionCfgObj.autoArchiveOnRelay);
  const curAutoCompactEnabled = Boolean(cfgObj.autoCompactEnabled);
  const curTtlMode = cfgObj.ttlMode ?? thresholds.ttlMode ?? "auto";
  const curTtl = cfgObj.ttlSeconds ?? 300;
  const ttlMeta = state.session?.summary?.ttl || thresholds.ttlMeta || null;
  const liveTtlSec = Number(thresholds.ttlSeconds) || Number(ttlMeta?.ttlSeconds) || 300;
  const ttlBadge = curTtlMode === "auto"
    ? `≈${fmtTtlShort(liveTtlSec)}`
    : fmtTtlShort(curTtl);
  const ttlTip = ttlMeta?.estimated
    ? t(
        `模型 ${ttlMeta.matchedKey || ttlMeta.model || ""} · ${ttlMeta.sampleCount} 样本（${ttlMeta.warmCount}热/${ttlMeta.coldCount}冷）`,
        `${ttlMeta.matchedKey || ttlMeta.model || ""} · ${ttlMeta.sampleCount} samples (${ttlMeta.warmCount}w/${ttlMeta.coldCount}c)`
      )
    : t("自动从历史估算或手动固定云端缓存 TTL", "Auto-estimated from history or fixed manual cache TTL");

  const acParams = resolveAutoCompactParams({
    config: { ...cfgObj, cooldownTurns: curCooldown, autoCompactMode: cfgObj.autoCompactMode ?? "auto" },
    effectiveTtlSec: curTtlMode === "manual" ? curTtl : liveTtlSec
  });
  const curAutoCompactMode = acParams.mode;
  const curAutoCompactProfile = acParams.profile;
  const curAutoMinTurns = acParams.minTurns;
  const curAutoMaxIdleMin = curAutoCompactMode === "auto"
    ? Number((acParams.maxIdleSec / 60).toFixed(2))
    : Math.max(1, Math.round(acParams.maxIdleSec / 60));
  const acInputsDisabled = curAutoCompactMode === "auto" ? "disabled" : "";
  const acChip = curAutoCompactEnabled
    ? (acParams.shortTtlSkipped
      ? t(`短TTL跳过(<${Math.round(acParams.minTtlSec / 60)}m)`, `Short TTL skip (<${Math.round(acParams.minTtlSec / 60)}m)`)
      : `${fmtTtlShort(acParams.triggerIdleSec)}–${fmtTtlShort(acParams.coldCutoffSec)}`)
    : "";
  const acTip = t(
    "仅在缓存未过期的热窗内提示复制 /compact 或新开对话；不自动发消息、不消耗令牌",
    "Surfaces a warm-window hint to copy /compact or Relay before cache expires; never auto-sends messages (0 tokens)"
  );

  const fineOpen = Boolean(state.settingsFineOpen);
  const fineSummary = `${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "0"} · ${envTok > 0 ? fmtK(envTok) : t("关", "off")} · ${curCooldown}t`;
  const resetDisabled = activeCfgScope === "session" && !hasSessionOverride;
  const resetLabel = activeCfgScope === "session" ? t("继承全局", "Inherit") : t("重置", "Reset");
  const resetTip = activeCfgScope === "session"
    ? t("清除当前会话独立覆盖，恢复继承全局配置", "Clear session override and inherit global policy")
    : t("恢复全局默认策略（平衡推荐）", "Reset global policy to Balanced defaults");

  if (!_settingsStatusTimer) {
    updateSettingsMetaDefault();
  }

  const fineField = (id, labelText, inputProps) => h(
    "div",
    { class: "fine-field" },
    h("label", { for: id }, labelText),
    h("input", { id, type: "number", ...inputProps })
  );

  mount(
    bodyEl,
    h(
      "div",
      { class: "settings-topbar" },
      hasConv
        ? h(
          "div",
          { class: "settings-scope-tabs", role: "tablist" },
          h(
            "button",
            {
              type: "button",
              role: "tab",
              "aria-selected": String(activeCfgScope === "session"),
              "data-cfg-scope": "session",
              class: activeCfgScope === "session" ? "active" : null
            },
            h("span", null, t("当前会话", "Session")),
            hasSessionOverride ? h("span", { class: "settings-override-dot", title: t("存在独立覆盖", "Has custom override") }) : null
          ),
          h(
            "button",
            {
              type: "button",
              role: "tab",
              "aria-selected": String(activeCfgScope === "global"),
              "data-cfg-scope": "global",
              class: activeCfgScope === "global" ? "active" : null
            },
            h("span", null, t("全局默认", "Global"))
          )
        )
        : h("span", { class: "settings-scope-static" }, t("全局默认", "Global Default")),
      h("button", { type: "button", id: "settings-reset-btn", class: "settings-reset-btn", disabled: resetDisabled, title: resetTip }, resetLabel)
    ),
    state.settingsSaveError ? h("div", { id: "env-cfg-status", class: "settings-error-bar" }, state.settingsSaveError) : null,
    h(
      "div",
      { class: "settings-group" },
      h("div", { class: "settings-group-title" }, h("span", null, t("治理策略", "Governance Policy"))),
      h(
        "div",
        { class: "preset-grid" },
        ["tight", "balanced", "relaxed"].map((pid) => h(
          "button",
          {
            type: "button",
            class: `preset-card${activePreset === pid ? " active" : ""}`,
            "data-strategy-preset": pid,
            title: presetMap[pid].tip
          },
          h("span", null, presetMap[pid].label),
          h("span", { class: "preset-sub" }, presetMap[pid].sub)
        ))
      ),
      h(
        "div",
        { class: "settings-row" },
        h(
          "span",
          { class: "settings-row-label", title: ttlTip },
          h("span", null, t("缓存 TTL", "Cache TTL")),
          h("span", { class: "settings-chip" }, ttlBadge)
        ),
        h(
          "div",
          { class: "settings-seg" },
          h("button", { type: "button", "data-ttl-mode": "auto", class: curTtlMode === "auto" ? "active" : null }, t("自动", "Auto")),
          h("button", { type: "button", "data-ttl-mode": "manual", "data-ttl-opt": "300", class: curTtlMode === "manual" && curTtl <= 600 ? "active" : null }, "5m"),
          h("button", { type: "button", "data-ttl-mode": "manual", "data-ttl-opt": "3600", class: curTtlMode === "manual" && curTtl > 600 ? "active" : null }, "1h")
        )
      ),
      h(
        "button",
        { type: "button", id: "settings-fine-toggle", class: "settings-disclosure-btn", "aria-expanded": String(fineOpen) },
        h("span", null, t("精细阈值", "Fine Thresholds")),
        h("span", { class: "settings-disclosure-summary" }, `${fineSummary} ${fineOpen ? "▾" : "▸"}`)
      ),
      fineOpen
        ? h(
          "div",
          { class: "fine-grid" },
          fineField("cfg-min-active-k", t("起效门槛 (K)", "Active Floor (K)"), { "data-cfg-k": "minActiveTokens", "data-min": "0", min: "0", step: "10", value: String(Math.round(curMinActiveTok / 1000)) }),
          fineField("cfg-envelope-k", t("提醒线 (K)", "Notice Line (K)"), { "data-cfg-k": "envelopeTokens", "data-min": "0", min: "0", step: "10", value: String(Math.round(envTok / 1000)) }),
          fineField("cfg-delta-k", t("归档步长 (K)", "Archive Step (K)"), { "data-cfg-k": "deltaVarTokens", "data-min": "5", min: "5", step: "5", value: String(Math.round(curDeltaTok / 1000)) }),
          fineField("cfg-vel-k", t("工具增速 (K/轮)", "Tool Vel (K/t)"), { "data-cfg-k": "toolVelocityTokens", "data-min": "0", min: "0", step: "1", value: String(Math.round(curVelTok / 1000)) }),
          fineField("cfg-dup-k", t("重复读 (K)", "Dup Read (K)"), { "data-cfg-k": "dupReclaimTokens", "data-min": "0", min: "0", step: "1", value: String(Math.round(curDupTok / 1000)) }),
          fineField("cfg-cooldown", t("退避冷却 (轮)", "Cooldown (turns)"), { "data-cfg-num": "cooldownTurns", "data-min": "2", "data-max": "30", min: "2", max: "30", step: "1", value: String(curCooldown) }),
          fineField("cfg-cold-k", t("冷窗冗余 (K)", "Cold Min (K)"), { "data-cfg-k": "minColdReclaimTokens", "data-min": "0", min: "0", step: "5", value: String(Math.round(curColdTok / 1000)) }),
          fineField("cfg-max-window-k", t("窗口上限 (K)", "Max Window (K)"), { "data-cfg-k": "modelWindowTokens", "data-min": "32", min: "32", step: "50", value: String(Math.round(curModelWindowTok / 1000)) })
        )
        : null
    ),
    h(
      "div",
      { class: "settings-group" },
      h(
        "div",
        { class: "settings-row" },
        h(
          "span",
          { class: "settings-row-label", title: acTip },
          h("span", null, t("热窗压缩建议", "Warm-Window Compact Hint")),
          acChip ? h("span", { class: "settings-chip" }, acChip) : null
        ),
        h("button", { type: "button", id: "cfg-auto-compact-btn", class: "settings-switch", role: "switch", "aria-checked": String(curAutoCompactEnabled), title: acTip })
      ),
      curAutoCompactEnabled
        ? [
          h(
            "div",
            { class: "settings-row" },
            h("span", { class: "settings-row-label" }, h("span", null, t("参数模式", "Mode"))),
            h(
              "div",
              { class: "settings-seg" },
              h("button", { type: "button", "data-ac-mode": "auto", "aria-pressed": String(curAutoCompactMode === "auto"), class: curAutoCompactMode === "auto" ? "active" : null }, t("自动计算", "Auto")),
              h("button", { type: "button", "data-ac-mode": "manual", "aria-pressed": String(curAutoCompactMode === "manual"), class: curAutoCompactMode === "manual" ? "active" : null }, t("自定义", "Manual"))
            )
          ),
          curAutoCompactMode === "auto"
            ? h(
              "div",
              { class: "settings-row" },
              h("span", { class: "settings-row-label" }, h("span", null, t("计算档位", "Profile"))),
              h(
                "div",
                { class: "settings-seg" },
                h("button", { type: "button", "data-ac-profile": "aggressive", "aria-pressed": String(curAutoCompactProfile === "aggressive"), class: curAutoCompactProfile === "aggressive" ? "active" : null }, t("激进", "Aggressive")),
                h("button", { type: "button", "data-ac-profile": "balanced", "aria-pressed": String(curAutoCompactProfile === "balanced"), class: curAutoCompactProfile === "balanced" ? "active" : null }, t("默认", "Default")),
                h("button", { type: "button", "data-ac-profile": "conservative", "aria-pressed": String(curAutoCompactProfile === "conservative"), class: curAutoCompactProfile === "conservative" ? "active" : null }, t("保守", "Conservative"))
              )
            )
            : null,
          h(
            "div",
            { class: "fine-grid" },
            fineField("cfg-ac-min-turns", t("最小轮数", "Min Turns"), { "data-cfg-num": "autoCompactMinTurns", "data-min": "1", "data-max": "100", min: "1", max: "100", step: "1", value: String(curAutoMinTurns), disabled: Boolean(acInputsDisabled) }),
            fineField("cfg-ac-max-idle-min", t("最大闲置 (分)", "Max Idle (min)"), { "data-cfg-min": "autoCompactMaxIdleSec", "data-min": "1", "data-max": "1440", min: "1", max: "1440", step: "5", value: String(curAutoMaxIdleMin), disabled: Boolean(acInputsDisabled) })
          )
        ]
        : null
    ),
    h(
      "div",
      { class: "settings-group" },
      h("div", { class: "settings-group-title" }, h("span", null, t("告警与显示", "Alerts & Display"))),
      h(
        "div",
        { class: "settings-row" },
        h("label", { class: "settings-row-label", for: "cfg-hit-watermark", title: t("低于水位标黄，掉零标红", "Amber below watermark, red at 0%") }, h("span", null, t("缓存命中水位 (%)", "Cache Hit Watermark (%)"))),
        h("input", { id: "cfg-hit-watermark", class: "settings-num-input", "data-cfg-num": "cacheHitWatermarkPct", "data-min": "1", "data-max": "100", type: "number", min: "1", max: "100", step: "5", value: String(curHitWatermark) })
      ),
      h(
        "div",
        { class: "settings-row" },
        h("span", { class: "settings-row-label", title: t("暂停当前会话的上下文水位提醒", "Mute context signals for this session") }, h("span", null, t("本会话提醒静音", "Mute Session Signals"))),
        h("button", { type: "button", id: "settings-pause-btn", class: "settings-switch switch-amber", role: "switch", "aria-checked": String(isPaused), disabled: !hasConv })
      ),
      h(
        "div",
        { class: "settings-row" },
        h("span", { class: "settings-row-label", title: t("新开接力会话成功后自动归档原会话", "Auto-archive source conversation after relay succeeds") }, h("span", null, t("接力自动归档", "Auto-Archive on Relay"))),
        h("button", { type: "button", id: "cfg-auto-archive-relay-btn", class: "settings-switch", role: "switch", "aria-checked": String(curAutoArchiveOnRelay) })
      ),
      h(
        "div",
        { class: "settings-row" },
        h("span", { class: "settings-row-label" }, h("span", null, t("语言", "Language"))),
        h(
          "div",
          { class: "settings-seg" },
          h("button", { type: "button", "data-settings-lang": "zh", class: state.lang !== "en" ? "active" : null }, "中文"),
          h("button", { type: "button", "data-settings-lang": "en", class: state.lang === "en" ? "active" : null }, "EN")
        )
      ),
      h(
        "div",
        { class: "settings-row" },
        h("span", { class: "settings-row-label" }, h("span", null, t("主题", "Theme"))),
        h(
          "div",
          { class: "settings-seg" },
          h("button", { type: "button", "data-settings-theme": "auto", class: state.themePref === "auto" ? "active" : null }, t("跟随", "Auto")),
          h("button", { type: "button", "data-settings-theme": "light", class: state.themePref === "light" ? "active" : null }, t("浅色", "Light")),
          h("button", { type: "button", "data-settings-theme": "dark", class: state.themePref === "dark" ? "active" : null }, t("深色", "Dark"))
        )
      )
    )
  );

  // Scope tabs
  bodyEl.querySelectorAll("[data-cfg-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextScope = btn.getAttribute("data-cfg-scope") === "session" ? "session" : "global";
      if (nextScope === activeCfgScope) return;
      state.cfgScope = nextScope;
      state.settingsSaveError = null;
      renderSettingsModal();
      if (nextScope === "global" && !state.globalConfig) {
        fetchJson("/api/config?scope=global")
          .then((cfg) => {
            if (cfg) {
              state.globalConfig = cfg;
              if (state.settingsOpen && !isEditingSettingsInput()) renderSettingsModal();
            }
          })
          .catch(() => {});
      }
    });
  });

  // Reset / Inherit Global beside scope tabs
  const resetBtn = document.getElementById("settings-reset-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      if (activeCfgScope === "session") {
        saveNooaConfigPatch({ scope: "session", clearSessionOverride: true }, false);
      } else {
        saveNooaConfigPatch({ scope: "global", reset: true }, false);
      }
    });
  }

  // Presets (instant optimistic save)
  bodyEl.querySelectorAll("[data-strategy-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-strategy-preset");
      if (pid) saveNooaConfigPatch({ preset: pid }, false);
    });
  });

  // TTL segments (instant optimistic save)
  bodyEl.querySelectorAll("[data-ttl-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-ttl-mode") === "manual" ? "manual" : "auto";
      const opt = Number(btn.getAttribute("data-ttl-opt"));
      const patch = mode === "manual" && Number.isFinite(opt) && opt >= 60
        ? { ttlMode: "manual", ttlSeconds: opt }
        : { ttlMode: "auto" };
      saveNooaConfigPatch(patch, false);
    });
  });

  // Auto-compact mode & profile (instant optimistic save)
  bodyEl.querySelectorAll("[data-ac-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-ac-mode");
      if (mode !== curAutoCompactMode) saveNooaConfigPatch({ autoCompactMode: mode }, false);
    });
  });
  bodyEl.querySelectorAll("[data-ac-profile]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const profile = btn.getAttribute("data-ac-profile");
      if (profile !== curAutoCompactProfile) saveNooaConfigPatch({ autoCompactProfile: profile }, false);
    });
  });

  // Progressive disclosure toggle for fine thresholds
  const fineToggleBtn = document.getElementById("settings-fine-toggle");
  if (fineToggleBtn) {
    fineToggleBtn.addEventListener("click", () => {
      state.settingsFineOpen = !state.settingsFineOpen;
      renderSettingsModal();
    });
  }

  // Switches (instant optimistic save)
  const autoCompactBtn = document.getElementById("cfg-auto-compact-btn");
  if (autoCompactBtn) {
    autoCompactBtn.addEventListener("click", () => {
      saveNooaConfigPatch({ autoCompactEnabled: !curAutoCompactEnabled }, false);
    });
  }
  const pauseBtn = document.getElementById("settings-pause-btn");
  if (pauseBtn && hasConv) {
    pauseBtn.addEventListener("click", () => {
      saveNooaConfigPatch({ scope: "session", paused: !isPaused }, false);
    });
  }
  const autoArchiveBtn = document.getElementById("cfg-auto-archive-relay-btn");
  if (autoArchiveBtn) {
    autoArchiveBtn.addEventListener("click", () => {
      saveNooaConfigPatch({ scope: "global", autoArchiveOnRelay: !curAutoArchiveOnRelay }, false);
    });
  }

  // Numeric inputs (debounced on input, immediate on change)
  const bindNumericInput = (input, parseVal) => {
    if (input.disabled) return;
    const key = input.id;
    const emit = (delay) => {
      const patch = parseVal(Number(input.value));
      if (patch) scheduleInputSave(key, patch, delay);
    };
    input.addEventListener("input", () => emit(450));
    input.addEventListener("change", () => emit(0));
  };

  bodyEl.querySelectorAll("input[data-cfg-k]").forEach((input) => {
    const field = input.getAttribute("data-cfg-k");
    const minVal = Number(input.getAttribute("data-min") || 0);
    bindNumericInput(input, (v) =>
      Number.isFinite(v) && v >= minVal ? { [field]: Math.round(v * 1000) } : null
    );
  });
  bodyEl.querySelectorAll("input[data-cfg-num]").forEach((input) => {
    const field = input.getAttribute("data-cfg-num");
    const minVal = Number(input.getAttribute("data-min") || 1);
    const maxVal = Number(input.getAttribute("data-max") || 100);
    bindNumericInput(input, (v) =>
      Number.isFinite(v) && v >= minVal && v <= maxVal ? { [field]: Math.round(v) } : null
    );
  });
  bodyEl.querySelectorAll("input[data-cfg-min]").forEach((input) => {
    const field = input.getAttribute("data-cfg-min");
    const minVal = Number(input.getAttribute("data-min") || 1);
    const maxVal = Number(input.getAttribute("data-max") || 1440);
    bindNumericInput(input, (v) =>
      Number.isFinite(v) && v >= minVal && v <= maxVal ? { [field]: Math.round(v * 60) } : null
    );
  });

  // Language & Theme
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
}
