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
    state.pendingAutoArchiveOnRelay = null;
    state.pendingAutoCompactEnabled = null;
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
        `保存失败（${err?.message || "未知错误"}）：请刷新或重启侧边栏进程`,
        `Save failed (${err?.message || "unknown"}): refresh or restart NOOA sidecar`
      );
    }
  }
}

async function openSettingsModal() {
  state.settingsOpen = true;
  state.pendingTtlMode = null;
  state.pendingTtlSec = null;
  state.pendingAutoArchiveOnRelay = null;
  state.pendingAutoCompactEnabled = null;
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
  state.pendingAutoArchiveOnRelay = null;
  state.pendingAutoCompactEnabled = null;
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
  const curModelWindowTok = cfgObj.modelWindowTokens ?? thresholds.modelWindowTokens ?? 500000;
  const curMinActiveTok = cfgObj.minActiveTokens ?? thresholds.minActiveTokens ?? 250000;
  const envTok = Number(cfgObj.envelopeTokens ?? thresholds.envelopeTokens ?? 350000) || 0;
  const curDeltaTok = cfgObj.deltaVarTokens ?? thresholds.deltaVarTokens ?? 50000;
  const curVelTok = cfgObj.toolVelocityTokens ?? thresholds.toolVelocityTokens ?? 12000;
  const curDupTok = cfgObj.dupReclaimTokens ?? thresholds.dupReclaimTokens ?? 8000;
  const curColdTok = cfgObj.minColdReclaimTokens ?? thresholds.minColdReclaimTokens ?? 30000;
  const curCooldown = cfgObj.cooldownTurns ?? thresholds.cooldownTurns ?? 8;
  const curHitWatermark = Math.max(1, Math.min(100, Number(cfgObj.cacheHitWatermarkPct ?? thresholds.cacheHitWatermarkPct ?? 90) || 90));
  const curAutoArchiveOnRelay = state.pendingAutoArchiveOnRelay ?? Boolean(cfgObj.autoArchiveOnRelay);
  const curAutoCompactEnabled = state.pendingAutoCompactEnabled ?? Boolean(cfgObj.autoCompactEnabled);
  const curAutoMinTurns = Math.max(1, Number(cfgObj.autoCompactMinTurns ?? 6) || 6);
  const curAutoMaxIdleMin = Math.max(1, Math.round((Number(cfgObj.autoCompactMaxIdleSec ?? 1800) || 1800) / 60));
  const curAutoMaxCount = Math.max(1, Number(cfgObj.autoCompactMaxCount ?? 3) || 3);
  const acInfo = state.session?.nooa?.autoCompact || null;
  const acWindowHint = acInfo
    ? t(
        `当前冷热窗：${fmtTtlShort(acInfo.triggerIdleSec)}–${fmtTtlShort(acInfo.coldCutoffSec)}（超 ${fmtTtlShort(acInfo.coldCutoffSec)} 判冷不激活 · 复用起效门槛 ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "不限"}）`,
        `Warm window: ${fmtTtlShort(acInfo.triggerIdleSec)}–${fmtTtlShort(acInfo.coldCutoffSec)} (cold > ${fmtTtlShort(acInfo.coldCutoffSec)}, never woken · floor ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "none"})`
      )
    : t(
        `热窗自动发送 /compact：超时即判冷绝不激活，达上限自动熔断转人工`,
        `Auto-sends /compact inside warm window only; cold sessions are never woken; trips circuit breaker at cap`
      );
  const curTtlMode = state.pendingTtlMode ?? cfgObj.ttlMode ?? thresholds.ttlMode ?? "auto";
  const curTtl = state.pendingTtlSec ?? cfgObj.ttlSeconds ?? 300;
  const ttlMeta = state.session?.summary?.ttl || thresholds.ttlMeta || null;
  const liveTtlSec = Number(thresholds.ttlSeconds) || Number(ttlMeta?.ttlSeconds) || 300;
  const ttlHintText = ttlMeta?.estimated
    ? t(
        `当前模型 ${ttlMeta.matchedKey || ttlMeta.model || "未知"}：动态估算 ${fmtTtlShort(liveTtlSec)}（${ttlMeta.sampleCount} 样本：${ttlMeta.warmCount} 热 / ${ttlMeta.coldCount} 冷）`,
        `Current (${ttlMeta.matchedKey || ttlMeta.model || "unknown"}): estimated ${fmtTtlShort(liveTtlSec)} (${ttlMeta.sampleCount} samples: ${ttlMeta.warmCount} warm / ${ttlMeta.coldCount} cold)`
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
          <span>${t("接力后自动归档原会话", "Auto-Archive Source on Relay")}</span>
          <span class="settings-row-hint">${t("新开接力会话成功后自动归档旧会话，避免侧边栏混淆（默认关闭）", "Automatically archive the source conversation after relay succeeds (default off)")}</span>
        </div>
        <button type="button" id="cfg-auto-archive-relay-btn" class="env-preset-btn" style="${curAutoArchiveOnRelay ? "border-color:var(--nc-green);color:var(--nc-green);" : ""}">${curAutoArchiveOnRelay ? t("已开启 · 关闭", "Enabled · Turn Off") : t("已关闭 · 开启", "Off · Enable")}</button>
      </div>
      <div class="settings-row">
        <div class="settings-row-label">
          <span>${t("界面语言", "Language")}</span>
        </div>
        <div class="settings-seg">
          <button type="button" data-settings-lang="zh" class="${state.lang !== "en" ? "active" : ""}">中文</button>
          <button type="button" data-settings-lang="en" class="${state.lang === "en" ? "active" : ""}">English</button>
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
        <div class="fine-field">
          <label for="cfg-max-window-k">${t("模型窗口上限 (K)", "Max Token Window (K)")}</label>
          <input id="cfg-max-window-k" type="number" min="32" step="50" value="${Math.round(curModelWindowTok / 1000)}" />
        </div>
      </div>
      <div class="fine-field">
        <label>${t("5b. 云端缓存有效期（默认从历史自动估算）", "5b. Cloud Cache TTL (auto-estimated from history)")}</label>
        <div class="ttl-seg">
          <button type="button" data-ttl-mode="auto" class="${curTtlMode === "auto" ? "active" : ""}">${t("自动估算", "Auto (History)")}</button>
          <button type="button" data-ttl-mode="manual" data-ttl-opt="300" class="${curTtlMode === "manual" && curTtl <= 600 ? "active" : ""}">${t("5 分钟 (300s)", "5m (300s)")}</button>
          <button type="button" data-ttl-mode="manual" data-ttl-opt="3600" class="${curTtlMode === "manual" && curTtl > 600 ? "active" : ""}">${t("1 小时 (3600s)", "1h (3600s)")}</button>
        </div>
        <span class="settings-row-hint" style="margin-top:3px;">${esc(ttlHintText)}</span>
      </div>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">
        <span>${t("热窗自动压缩（防冷 / 防空转）", "Warm-Window Auto Compact")}</span>
      </div>
      <div class="settings-row">
        <div class="settings-row-label">
          <span>${t("开启自动 /compact", "Enable Auto /compact")}</span>
          <span class="settings-row-hint">${t("仅在热窗内经 IDE 原生发送；冷任务与无新人工输入的会话绝不触发", "Sends /compact natively in warm window only; skips cold & idle-loop sessions")}</span>
        </div>
        <button type="button" id="cfg-auto-compact-btn" class="env-preset-btn" style="${curAutoCompactEnabled ? "border-color:var(--nc-green);color:var(--nc-green);" : ""}">${curAutoCompactEnabled ? t("已开启 · 关闭", "Enabled · Turn Off") : t("已关闭 · 开启", "Off · Enable")}</button>
      </div>
      <div class="fine-grid">
        <div class="fine-field">
          <label for="cfg-ac-min-turns">${t("最小轮数 (距上次压缩)", "Min Turns (since compact)")}</label>
          <input id="cfg-ac-min-turns" type="number" min="1" max="100" step="1" value="${curAutoMinTurns}" />
        </div>
        <div class="fine-field">
          <label for="cfg-ac-max-idle-min">${t("最大闲置时间 (分钟)", "Max Idle Time (min)")}</label>
          <input id="cfg-ac-max-idle-min" type="number" min="1" max="1440" step="5" value="${curAutoMaxIdleMin}" />
        </div>
        <div class="fine-field">
          <label for="cfg-ac-max-count">${t("单会话上限次数 (熔断)", "Max Auto Count (breaker)")}</label>
          <input id="cfg-ac-max-count" type="number" min="1" max="20" step="1" value="${curAutoMaxCount}" />
        </div>
      </div>
      <span class="settings-row-hint">${esc(acWindowHint)}</span>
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
  const autoArchiveBtn = document.getElementById("cfg-auto-archive-relay-btn");
  if (autoArchiveBtn) {
    autoArchiveBtn.addEventListener("click", () => {
      state.pendingAutoArchiveOnRelay = !curAutoArchiveOnRelay;
      renderSettingsModal();
    });
  }
  const autoCompactBtn = document.getElementById("cfg-auto-compact-btn");
  if (autoCompactBtn) {
    autoCompactBtn.addEventListener("click", () => {
      state.pendingAutoCompactEnabled = !curAutoCompactEnabled;
      renderSettingsModal();
    });
  }
  const fineSaveBtn = document.getElementById("fine-save-btn");
  if (fineSaveBtn) {
    fineSaveBtn.addEventListener("click", () => {
      const readK = (id, minVal) => {
        const v = Number(document.getElementById(id)?.value);
        return Number.isFinite(v) && v >= minVal ? Math.round(v * 1000) : undefined;
      };
      const cd = Number(document.getElementById("cfg-cooldown")?.value);
      const wm = Number(document.getElementById("cfg-hit-watermark")?.value);
      const acMinTurns = Number(document.getElementById("cfg-ac-min-turns")?.value);
      const acMaxIdleMin = Number(document.getElementById("cfg-ac-max-idle-min")?.value);
      const acMaxCount = Number(document.getElementById("cfg-ac-max-count")?.value);
      const patch = {
        modelWindowTokens: readK("cfg-max-window-k", 32),
        minActiveTokens: readK("cfg-min-active-k", 0),
        envelopeTokens: readK("cfg-envelope-k", 0),
        deltaVarTokens: readK("cfg-delta-k", 5),
        toolVelocityTokens: readK("cfg-vel-k", 0),
        dupReclaimTokens: readK("cfg-dup-k", 0),
        minColdReclaimTokens: readK("cfg-cold-k", 0),
        cacheHitWatermarkPct: Number.isFinite(wm) ? Math.max(1, Math.min(100, Math.round(wm))) : undefined,
        cooldownTurns: Number.isFinite(cd) ? Math.max(2, Math.min(30, Math.round(cd))) : undefined,
        autoArchiveOnRelay: curAutoArchiveOnRelay,
        autoCompactEnabled: curAutoCompactEnabled,
        autoCompactMinTurns: Number.isFinite(acMinTurns) ? Math.max(1, Math.min(100, Math.round(acMinTurns))) : undefined,
        autoCompactMaxIdleSec: Number.isFinite(acMaxIdleMin) ? Math.max(60, Math.min(86400, Math.round(acMaxIdleMin * 60))) : undefined,
        autoCompactMaxCount: Number.isFinite(acMaxCount) ? Math.max(1, Math.min(20, Math.round(acMaxCount))) : undefined,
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
