let globalLoadSeq = 0;

function normalizeGlobalRangeKey(v) {
  const s = String(v || "").trim().toLowerCase();
  return s === "24h" || s === "today" || s === "7d" ? s : "7d";
}

function syncGlobalRangeBar() {
  document.querySelectorAll(".global-range-btn").forEach((btn) => {
    const active = btn.getAttribute("data-global-range") === state.globalRange;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  const hint = document.getElementById("global-range-hint");
  if (hint) {
    const scanned = state.globalData?.execution?.scannedSessions;
    hint.textContent =
      typeof scanned === "number"
        ? t(`${scanned} 会话 · 最多7天`, `${scanned} sess · Max 7d`)
        : t("最多 7 天", "Max 7d");
  }
}

function renderGlobalView() {
  const g = state.globalData;
  if (!g) return;
  syncGlobalRangeBar();
  const ex = g.execution;
  const roi = g.roi;

  const healthPill = document.getElementById("global-health-pill");
  const brkCount = Number(ex.hookTriggeredCacheBreaks) || 0;
  if (brkCount === 0) {
    healthPill.className = "pill pill-warm";
    healthPill.textContent = t("零击穿", "0 Breaks");
    healthPill.title = t(
      `零钩子击穿 · ${ex.governedSessions}个纳管会话`,
      `Zero hook cache breaks · ${ex.governedSessions} governed sessions`
    );
  } else {
    healthPill.className = brkCount >= 6 ? "pill pill-cold" : (brkCount >= 3 ? "pill pill-ttl-urgent" : "pill pill-partial");
    healthPill.textContent = `${t("断档", "Breaks")} ${brkCount}`;
  }

  const baseHit = roi.baselineWarmHitPct;
  const deltaHitStr =
    roi.warmHitDeltaPct !== null
      ? `${roi.warmHitDeltaPct >= 0 ? "+" : ""}${roi.warmHitDeltaPct}% ${t("较基线", "vs Base")}`
      : t("无基线对比", "No baseline");
  const deltaHitColor =
    roi.warmHitDeltaPct === null
      ? "var(--nc-muted)"
      : (roi.warmHitDeltaPct >= 0 ? "var(--nc-green)" : (roi.warmHitDeltaPct >= -5 ? "var(--nc-orange)" : "var(--nc-red)"));
  const baseHitDisplay = baseHit !== null ? `${baseHit}%` : t("无样本", "N/A");
  const baseHitWidth = baseHit !== null ? Math.min(100, baseHit) : 0;

  const globalCfg = state.globalConfig || state.session?.thresholds || {};
  const globalEnvTok = Number(globalCfg.envelopeTokens ?? 350000);
  const globalHitWm = Number(globalCfg.cacheHitWatermarkPct || 90);
  const globalHitColor = hitRateColor(roi.governedWarmHitPct, globalHitWm, { zeroIsMuted: (ex.governedSessions || 0) === 0 });
  const isOverNotice = (s) => s.tier >= 2 || (globalEnvTok > 0 && s.peakActiveTokens >= globalEnvTok);
  const alertCount = (g.sessions || []).filter((s) => (s.warmHitPct > 0 && s.warmHitPct < 60) || isOverNotice(s)).length;
  const alertColor = alertCount === 0 ? "var(--nc-green)" : (alertCount <= 2 ? "var(--nc-amber)" : (alertCount <= 4 ? "var(--nc-orange)" : "var(--nc-red)"));

  document.getElementById("global-roi-card").innerHTML = `
    <div class="section-head card-head-clickable" id="global-roi-head" data-card-head="global-roi-card">
      <span class="section-title">${t("全局缓存命中", "Global Cache Hit")}</span>
      <div style="display:flex;align-items:center;gap:6px;">
        <span class="mono" style="color:${deltaHitColor};font-size:10.5px;font-weight:700;">${esc(deltaHitStr)}</span>
        <button id="toggle-global-roi-btn" class="chart-toggle-btn" type="button" aria-expanded="true" aria-label="${t("收起", "Collapse")}">${chevronIconSvg()}</button>
      </div>
    </div>
    <div id="global-roi-body" class="card-body-wrap" data-card-body="global-roi-card">
      <div class="kpi-row">
        <span class="mono" style="font-size:21px;font-weight:700;color:${globalHitColor}">${esc(roi.governedWarmHitPct)}%</span>
        <span class="mono muted" style="font-size:11px;">${t("复用", "Hits")} ${esc(fmtK(roi.governedCacheReadTokens))}</span>
      </div>
      <div class="cmp-row">
        <div class="cmp-head"><span>${t("已纳管会话", "NOOA Governed")}</span><span class="mono">${esc(roi.governedWarmHitPct)}%</span></div>
        <div class="cmp-track"><div class="cmp-fill" style="width:${Math.min(100, roi.governedWarmHitPct)}%;background:${globalHitColor}"></div></div>
      </div>
      <div class="cmp-row">
        <div class="cmp-head"><span class="muted">${t(`未纳管基线（${esc(ex.baselineSessions)} 会话）`, `Baseline (${esc(ex.baselineSessions)})`)}</span><span class="mono muted">${esc(baseHitDisplay)}</span></div>
        <div class="cmp-track"><div class="cmp-fill" style="width:${baseHitWidth}%;background:var(--nc-muted)"></div></div>
      </div>
      <div class="micro-grid">
        <div class="micro-box" title="${t("按 0.1x 折扣折算节省的等效未缓存输入量", "Equivalent uncached tokens saved at 0.1x")}">
          <div class="micro-k">${t("省等效冷算", "Eq. Saved")}</div>
          <div class="micro-v" style="color:var(--nc-green)">${esc(fmtK(roi.equivalentUncachedTokensSaved))}</div>
        </div>
        <div class="micro-box">
          <div class="micro-k">${t("待关注会话", "Alerts")}</div>
          <div class="micro-v" style="color:${alertColor}">${esc(alertCount)}</div>
        </div>
        <div class="micro-box">
          <div class="micro-k">${t("归档 / 检查点", "Archives / CP")}</div>
          <div class="micro-v">${esc(ex.dbCounts.archives)} / ${esc(ex.dbCounts.checkpoints)}</div>
        </div>
      </div>
    </div>
  `;

  renderGlobalChart(g.chartSessions || []);
  renderGlobalDetail();
  syncAllCardStates();
}

function renderGlobalChart(items) {
  const wrap = document.getElementById("global-chart-wrap");
  if (!items || items.length === 0) {
    wrap.innerHTML = `<div class="empty">${t("暂无已纳管会话记录", "No governed sessions yet")}</div>`;
    return;
  }

  const W = 380, H = 140, padL = 34, padR = 28, padT = 10, padB = 18;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const cfg = state.globalConfig || state.session?.thresholds || {};
  const floorTok = Number(cfg.minActiveTokens ?? 250000);
  const envTok = Number(cfg.envelopeTokens ?? 350000);
  const peak = Math.max(
    envTok > 0 ? envTok * 1.05 : 260000,
    floorTok > 0 ? floorTok * 1.05 : 165000,
    ...items.map((s) => s.peakActiveTokens)
  );
  const stepW = plotW / items.length;
  const barW = Math.max(6, Math.min(20, stepW * 0.56));
  const yTok = (v) => padT + plotH - (Math.max(0, v) / peak) * plotH;
  const yPct = (p) => padT + plotH - (Math.max(0, Math.min(100, p)) / 100) * plotH;

  const pal = chartPalette();
  const bars = items.map((s, i) => {
    const cx = padL + i * stepW + stepW / 2;
    const x = (cx - barW / 2).toFixed(1);
    const y = yTok(s.peakActiveTokens).toFixed(1);
    const h = Math.max(2, padT + plotH - Number(y)).toFixed(1);
    const overEnv = s.tier >= 2 || (envTok > 0 && s.peakActiveTokens >= envTok);
    const fill = overEnv ? pal.amber : pal.cyan;
    return `<rect class="sess-bar" data-cid="${esc(s.conversationId)}" x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="2" fill="${fill}" fill-opacity="0.82"><title>${esc(s.title)} · ${t("峰值", "Peak")} ${s.peakActiveTokens.toLocaleString()} · ${t("命中", "Hit")} ${s.warmHitPct}%</title></rect>`;
  }).join("");

  const hitPts = items.map((s, i) => {
    const cx = padL + i * stepW + stepW / 2;
    return `${cx.toFixed(1)},${yPct(s.warmHitPct).toFixed(1)}`;
  }).join(" ");

  const hitDots = items.map((s, i) => {
    const cx = (padL + i * stepW + stepW / 2).toFixed(1);
    const cy = yPct(s.warmHitPct).toFixed(1);
    return `<circle cx="${cx}" cy="${cy}" r="2.4" fill="${pal.green}" />`;
  }).join("");

  const floorLine = floorTok > 0 && floorTok <= peak
    ? `<line x1="${padL}" y1="${yTok(floorTok).toFixed(1)}" x2="${W - padR}" y2="${yTok(floorTok).toFixed(1)}" stroke="${pal.cyan}" stroke-dasharray="3 3" stroke-opacity="0.45" />`
    : "";
  const envLine = envTok > 0 && envTok <= peak
    ? `<line x1="${padL}" y1="${yTok(envTok).toFixed(1)}" x2="${W - padR}" y2="${yTok(envTok).toFixed(1)}" stroke="${pal.amber}" stroke-dasharray="3 3" stroke-opacity="0.45" />`
    : "";

  wrap.innerHTML = `
    <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="${pal.axis}" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="${pal.axis}" />
      <text x="${padL - 3}" y="${padT + 7}" fill="${pal.muted}" font-size="8.5" text-anchor="end">${fmtK(Math.round(peak))}</text>
      <text x="${padL - 3}" y="${padT + plotH}" fill="${pal.muted}" font-size="8.5" text-anchor="end">0</text>
      <text x="${W - padR + 3}" y="${padT + 7}" fill="${pal.green}" font-size="8.5">100%</text>
      ${floorLine}
      ${envLine}
      ${bars}
      <polyline points="${hitPts}" fill="none" stroke="${pal.green}" stroke-width="1.5" />
      ${hitDots}
    </svg>
  `;

  wrap.querySelectorAll(".sess-bar").forEach((el) => {
    el.addEventListener("click", () => {
      jumpToSession(el.getAttribute("data-cid"));
    });
  });
}

function renderGlobalDetail() {
  const g = state.globalData;
  const body = document.getElementById("global-detail-body");
  if (!g) return;

  document.getElementById("gtab-sessions-btn").textContent = `${t("会话", "Sessions")}(${g.sessions.length})`;
  document.getElementById("gtab-archives-btn").textContent = `${t("归档", "Archives")}(${g.archives.length})`;
  document.getElementById("gtab-checkpoints-btn").textContent = `${t("检查点", "CP")}(${g.checkpoints.length})`;
  document.querySelectorAll(".gtab-btn").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-gtab") === state.globalTab);
  });

  if (state.globalTab === "sessions") {
    const sessCfg = state.globalConfig || state.session?.thresholds || {};
    const sessEnvTok = Number(sessCfg.envelopeTokens ?? 350000);
    const isSessOver = (s) => s.tier >= 2 || (sessEnvTok > 0 && s.peakActiveTokens >= sessEnvTok);
    const sortedSessions = [...g.sessions].sort((a, b) => {
      const aAlert = (a.warmHitPct > 0 && a.warmHitPct < 60) || isSessOver(a) ? 1 : 0;
      const bAlert = (b.warmHitPct > 0 && b.warmHitPct < 60) || isSessOver(b) ? 1 : 0;
      if (aAlert !== bAlert) return bAlert - aAlert;
      return (Number(b.totalMissTokens) || 0) - (Number(a.totalMissTokens) || 0);
    });
    body.innerHTML = sortedSessions.length > 0
      ? sortedSessions.map((s) => {
          const needsAlert = (s.warmHitPct > 0 && s.warmHitPct < 60) || isSessOver(s);
          const missTok = Number(s.totalMissTokens) || 0;
          const missColor = missTokensColor(missTok, { neutral: "var(--nc-muted)" });
          const wm = Number(state.globalConfig?.cacheHitWatermarkPct || state.session?.thresholds?.cacheHitWatermarkPct || 90);
          const hitColor = hitRateColor(s.warmHitPct, wm);
          return `
          <div class="sess-row${needsAlert ? " sess-alert" : ""}" data-cid="${esc(s.conversationId)}">
            <div class="sess-top">
              <span class="step-label">${esc(s.title)} ${s.sessionMode === "orchestrator" ? `<span class="switch-badge" title="${esc((s.modelsUsed || []).join(" + "))}">${t("规划+执行", "Plan+Exec")}</span>` : s.sessionMode === "model_switch" ? `<span class="switch-badge" title="${esc((s.modelsUsed || []).join(" → "))}">⇄ ${esc(s.manualSwitchCount ?? Math.max(1, (s.modelsUsed || []).length - 1))}</span>` : ""}</span>
              <span class="mono" style="color:${needsAlert ? missColor : hitColor};font-weight:700;flex-shrink:0;">${needsAlert ? `${t("未命中", "Miss")} ${esc(fmtK(missTok))}` : `${t("命中", "Hit")} ${esc(s.warmHitPct)}%`}</span>
            </div>
            <div class="sess-meta">
              <span>${esc(fmtK(s.peakActiveTokens))} · ${t("命中", "Hit")} ${esc(s.warmHitPct)}%</span>
              <span class="mono">${t("未命中", "Miss")} ${esc(fmtK(missTok))}</span>
            </div>
          </div>
        `;
        }).join("")
      : `<div class="empty">${t("暂无纳管会话", "No governed sessions")}</div>`;
    body.querySelectorAll(".sess-row").forEach((row) => {
      row.addEventListener("click", () => {
        jumpToSession(row.getAttribute("data-cid"));
      });
    });
  } else if (state.globalTab === "archives") {
    body.innerHTML = g.archives.length > 0
      ? g.archives.map((a, idx) => `
          <div class="step-item" data-global-arch="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>[${esc(a.tag)}]</strong> ${esc(a.conversationId.slice(0, 8))}</span>
              <span class="mono">${esc(a.createdAt.slice(5, 16).replace("T", " "))}</span>
            </div>
            <div class="step-sub"><span class="step-snippet">${esc(a.summary)}</span><span class="step-open-hint">${t("查看原文", "View raw")}</span></div>
          </div>
        `).join("")
      : `<div class="empty">${t("暂无全局归档", "No global archives")}</div>`;
    body.querySelectorAll("[data-global-arch]").forEach((el) => {
      el.addEventListener("click", () => {
        const a = g.archives[Number(el.getAttribute("data-global-arch"))];
        if (!a) return;
        openStaticTextModal({
          title: `[${a.tag}] ${a.scope || a.conversationId.slice(0, 8)}`,
          meta: `${t("会话", "Session")} ${a.conversationId.slice(0, 8)} · ${a.createdAt}`,
          fullText: `${a.summary || ""}\n\n${t("[原始指针]", "[Raw Pointers]")}\n${(a.rawPointers || []).join("\n") || t("（无）", "(none)")}`
        });
      });
    });
  } else if (state.globalTab === "compare") {
    const ex = g.execution || {};
    const roi = g.roi || {};
    const models = Array.isArray(g.modelBreakdown) ? g.modelBreakdown : [];
    const modelVarianceHtml = models.length > 0
      ? `
      <div class="cmp-card highlight">
        <div class="cmp-top">
          <span>${t("分模型自治表现对比", "Model-Level Governance Variance")}</span>
          <span class="pill pill-tier">${models.length} ${t("个模型", "models")}</span>
        </div>
        <div class="cmp-kv">
          ${models.slice(0, 6).map((m) => {
            const ackStr = m.signalsSent > 0 ? `${m.signalsAcked}/${m.signalsSent} (${m.complianceRatePct}%)` : t("无提醒", "0 sig");
            return `<div style="display:flex;justify-content:space-between;gap:8px;align-items:baseline;border-top:1px solid var(--nc-border);padding-top:4px;margin-top:4px;">
              <span class="mono" style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(m.model)}">${esc(m.model)}</span>
              <span class="mono" style="font-size:10.5px;color:var(--nc-muted);white-space:nowrap;">${m.sessions}${t("会", "s")} · ${t("命中", "Hit")} ${esc(m.warmHitPct)}% · ${t("均峰", "Peak")} ${esc(fmtK(m.avgPeakTokens))} · ${t("响应", "Ack")} ${esc(ackStr)} · ${t("有效期", "TTL")} ${m.ttlMeta?.estimated ? "~" : ""}${esc(fmtTtlShort(m.estimatedTtlSeconds || 300))}</span>
            </div>`;
          }).join("")}
        </div>
      </div>
      `
      : "";
    body.innerHTML = `
      ${modelVarianceHtml}
      <div class="cmp-card highlight">
        <div class="cmp-top">
          <span>${t("尾追加软提醒 + 自主增量归档", "Tail Soft Signals + Model-Driven Archive")}</span>
          <span class="pill pill-warm">${t("当前方案", "Active")}</span>
        </div>
        <div class="cmp-kv">
          <div><strong>${t("缓存策略", "Cache")}</strong>${t("：严格只追加尾消息，实测钩子断档 ", ": strict append-only tail signal, observed hook breaks ")}<span class="mono">${esc(ex.hookTriggeredCacheBreaks ?? 0)}/${esc(ex.totalWatermarkInjections ?? 0)}</span>${t("，稳态命中 ", ", warm hit ")}<span class="mono">${esc(roi.governedWarmHitPct ?? 0)}%</span></div>
          <div><strong>${t("记忆保留", "Recall")}</strong>${t("：内置全文检索数据库 ", ": SQLite FTS5 ")}<span class="mono">${esc(ex.dbCounts?.archives ?? 0)}</span>${t(" 条归档 + ", " archives + ")}<span class="mono">${esc(ex.dbCounts?.rawPointers ?? 0)}</span>${t(" 个行号指针，按需 ", " pointers, on-demand ")}<span class="mono">nooa_retrieve</span>${t(" 精准回溯", " recall")}</div>
          <div><strong>${t("自身开销", "Overhead")}</strong>${t("：累计执行 ", ": total ")}<span class="mono">${esc(ex.selfConsumption?.totalExecutions ?? 0)}</span>${t(" 次，消耗约 ", " runs, ~")}<span class="mono">~${esc(fmtK(ex.selfConsumption?.totalTokens ?? ex.hookOverheadTokens ?? 0))}</span> (${esc(ex.selfConsumption?.totalPct ?? ex.hookOverheadPct ?? 0)}%)</div>
        </div>
      </div>
      <div class="cmp-card">
        <div class="cmp-top">
          <span>${t("历史中段裁剪与滑动窗口", "Mid-History Pruning (Sliding Window)")}</span>
          <span class="pill pill-partial">${t("破坏前缀", "Breaks Cache")}</span>
        </div>
        <div class="cmp-kv">
          <div><strong>${t("缓存风险", "Cache Risk")}</strong>${t("：删除早期历史消息会直接破坏前缀哈希，触发 ", ": dropping early turns invalidates prefix hash, triggering ")}<span class="mono">10x</span>${t(" 全价重算", " cold recompute")}</div>
          <div><strong>${t("本插件做法", "NOOA Approach")}</strong>${t("：在「诊断」页定位重复文件读取与冗余步骤，仅引导主动运行 ", ": surfaces duplicate reads & redundancy in Diagnose, guiding ")}<span class="mono">/compact</span>${t("，绝不在轮间篡改历史", " without mutating history")}</div>
        </div>
      </div>
      <div class="cmp-card">
        <div class="cmp-top">
          <span>${t("黑盒临界点强制全量压缩", "Black-Box Forced Auto-Compaction")}</span>
          <span class="pill pill-cold">${t("有损重置", "Lossy Reset")}</span>
        </div>
        <div class="cmp-kv">
          <div><strong>${t("退化问题", "Amnesia")}</strong>${t("：窗口满载时强行单次摘要极易丢失早期接口约束与已排除死路", ": forced summaries near window limits drop early invariants and ruled-out paths")}</div>
          <div><strong>${t("本插件做法", "NOOA Solution")}</strong>${t("：清醒期分段归档 + 自动合并检查点（已保存 ", ": incremental archiving + LSM-merged checkpoints (")}<span class="mono">${esc(ex.dbCounts?.checkpoints ?? 0)}</span>${t(" 次），支持缓存冷窗零损耗接力", " saved) with zero-loss cold relay")}</div>
        </div>
      </div>
      <div class="cmp-card">
        <div class="cmp-top">
          <span>${t("单步工具入站截断", "Single-Step Tool Output Guards")}</span>
          <span class="pill pill-tier">${t("正交互补", "Complementary")}</span>
        </div>
        <div class="cmp-kv">
          <div><strong>${t("职责边界", "Boundary")}</strong>${t("：入站守卫负责拦截单次超大工具返回；本插件统筹多轮全局水位、缓存有效期与跨会话接力损益", ": single-step guards cap oversized individual tool outputs; NOOA governs multi-turn budget, cache TTL health, and cross-session ROI")}</div>
        </div>
      </div>
    `;
  } else {
    body.innerHTML = g.checkpoints.length > 0
      ? g.checkpoints.map((cp, idx) => `
          <div class="step-item" data-global-cp="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>${t("检查点", "CP")} #${esc(cp.id)}</strong> · ${esc(cp.conversationId.slice(0, 8))}</span>
              <span class="mono">${esc(cp.relayConversationId ? t("已接力", "Relayed") : t("本地", "Local"))}</span>
            </div>
            <div class="step-sub"><span class="step-snippet">${esc(cp.goal)}</span><span class="step-open-hint">${t("查看原文", "View raw")}</span></div>
          </div>
        `).join("")
      : `<div class="empty">${t("暂无检查点", "No checkpoints")}</div>`;
    body.querySelectorAll("[data-global-cp]").forEach((el) => {
      el.addEventListener("click", () => {
        const cp = g.checkpoints[Number(el.getAttribute("data-global-cp"))];
        if (!cp) return;
        openStaticTextModal({
          title: `${t("检查点", "Checkpoint")} #${cp.id} · ${cp.conversationId.slice(0, 8)}`,
          meta: `${cp.relayConversationId ? `${t("已接力至", "Relayed ->")} ${cp.relayConversationId.slice(0, 8)}` : t("本地检查点", "Local")} · ${cp.createdAt}`,
          fullText: formatCheckpointModalText(cp)
        });
      });
    });
  }
}

async function setMode(mode) {
  setConvDropdownOpen(false);
  state.mode = mode;
  document.getElementById("mode-session-btn").classList.toggle("active", mode === "session");
  document.getElementById("mode-global-btn").classList.toggle("active", mode === "global");
  document.getElementById("session-view").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-view").classList.toggle("hidden", mode !== "global");
  document.getElementById("conv-picker-wrap").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-range-bar").classList.toggle("hidden", mode !== "global");
  document.getElementById("ttl-pill").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-health-pill").classList.toggle("hidden", mode !== "global");
  if (mode === "global") {
    syncGlobalRangeBar();
    await loadGlobal();
  }
}

async function jumpToSession(cid) {
  if (!cid) return;
  await setMode("session");
  await selectConversation(cid, { manual: true });
}

async function loadGlobal() {
  const reqSeq = ++globalLoadSeq;
  const globalView = document.getElementById("global-view");
  const roiCard = document.getElementById("global-roi-card");
  if (!state.globalData) {
    roiCard.innerHTML = `<div class="empty">${t("正在汇总本地会话与归档数据库...", "Aggregating local sessions and archive store...")}</div>`;
  } else if (globalView) {
    globalView.classList.add("is-loading");
  }
  try {
    const q = new URLSearchParams({ range: state.globalRange });
    const [globalRes, cfgRes] = await Promise.all([
      fetchJson(`/api/global?${q.toString()}`),
      state.globalConfig ? Promise.resolve(state.globalConfig) : fetchJson("/api/config").catch(() => null)
    ]);
    if (reqSeq !== globalLoadSeq) return;
    if (cfgRes) state.globalConfig = cfgRes;
    state.globalData = globalRes;
    renderGlobalView();
  } catch (err) {
    if (reqSeq !== globalLoadSeq) return;
    roiCard.innerHTML = `
      <div class="empty" style="text-align:left;padding:6px 4px;line-height:1.5;">
        <div style="color:var(--nc-amber);font-weight:600;margin-bottom:4px;">${t("全局视图数据加载失败", "Failed to load Global view")} (${esc(err?.message || "unknown")})</div>
        <div>${t("若刚更新插件代码，后台侧边栏进程可能仍在运行旧版本路由：请在插件管理面板重新开关一次插件或重启窗口。", "If the plugin was just updated, toggle NOOA Context in Plugins Manager or reload the window to restart the sidecar.")}</div>
        <div style="margin-top:8px;"><button id="global-retry-btn">${t("重试加载", "Retry")}</button></div>
      </div>
    `;
    document.getElementById("global-chart-wrap").innerHTML = `<div class="empty">${t("等待全局数据响应", "Waiting for /api/global")}</div>`;
    document.getElementById("global-detail-body").innerHTML = `<div class="empty">${t("暂无明细", "No details")}</div>`;
    const retryBtn = document.getElementById("global-retry-btn");
    if (retryBtn) retryBtn.addEventListener("click", () => loadGlobal());
  } finally {
    if (reqSeq === globalLoadSeq && globalView) {
      globalView.classList.remove("is-loading");
    }
  }
}

async function selectTurn(turnIndex) {
  state.selectedTurn = turnIndex;
  state.topPage = 1;
  state.topPageData = null;
  state.deltaPage = 1;
  renderChart();
  const q = new URLSearchParams({ conversationId: state.conversationId, turn: String(turnIndex) });
  state.request = await fetchJson(`/api/request?${q.toString()}`);
  if (state.drillFilter) {
    state.drillFilter.page = 1;
    await fetchDrillPage();
    return;
  }
  renderRequestPanel();
}

async function loadSession() {
  const requestedCid = state.conversationId;
  const q = requestedCid ? `?conversationId=${encodeURIComponent(requestedCid)}` : "";
  const sess = await fetchJson(`/api/session${q}`);
  if (requestedCid && state.conversationId !== requestedCid) return;
  state.session = sess;
  if (!state.conversationId) {
    state.conversationId = state.session.conversationId || "";
  }
  const curMeta = state.conversations.find((c) => c.conversationId === state.conversationId);
  if (curMeta?.updatedAt) state.lastSeenUpdatedAt = curMeta.updatedAt;
  const turns = state.session.turns || [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1].turnIndex : null;
  if (!state.selectedTurn || !turns.some((t) => t.turnIndex === state.selectedTurn)) {
    state.selectedTurn = latestTurn;
  }
  updatePickerHeader();
  updateTtlPill();
  state.cfgScope = state.session?.nooa?.config?.hasSessionOverride ? "session" : null;
  renderHero();
  renderChart();
  syncAllCardStates();
  if (state.selectedTurn) {
    await selectTurn(state.selectedTurn);
  } else {
    state.request = null;
    renderRequestPanel();
  }
  renderHero();
}

document.getElementById("mode-session-btn").addEventListener("click", () => setMode("session"));
document.getElementById("mode-global-btn").addEventListener("click", () => setMode("global"));
document.getElementById("lang-toggle-btn").addEventListener("click", toggleLang);
document.getElementById("theme-toggle-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  if (state.convPickerOpen) setConvDropdownOpen(false);
  setPaletteMenuOpen(!state.paletteMenuOpen);
});
document.getElementById("settings-btn").addEventListener("click", () => openSettingsModal());
document.getElementById("settings-modal-close-btn").addEventListener("click", closeSettingsModal);
document.getElementById("settings-modal-backdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeSettingsModal();
});

function bindCollapsibleContainers(rootEl) {
  if (!rootEl) return;
  rootEl.addEventListener("click", (e) => {
    if (e.target.closest(".tab-bar, .tab-bar-4, .env-preset-btn")) return;
    const headEl = e.target.closest("[data-card-head]");
    if (headEl) {
      const cid = headEl.getAttribute("data-card-head");
      if (cid) toggleCardCollapse(cid);
    }
  });
}
bindCollapsibleContainers(document.getElementById("session-view"));
bindCollapsibleContainers(document.getElementById("global-view"));

try {
  const savedMap = JSON.parse(localStorage.getItem("nooa-collapsed-cards") || "{}");
  if (savedMap && typeof savedMap === "object") {
    state.collapsedCards = savedMap;
  }
  if (state.collapsedCards["chart-card"] === undefined && localStorage.getItem("nooa-chart-collapsed") === "1") {
    state.collapsedCards["chart-card"] = true;
  }
} catch {}
syncAllCardStates();

let savedLang = "";
try { savedLang = localStorage.getItem("nooa-lang") || ""; } catch {}
if (savedLang !== "zh" && savedLang !== "en") {
  const navLang = String((typeof navigator !== "undefined" && navigator.language) || "").toLowerCase();
  savedLang = navLang.startsWith("zh") ? "zh" : "en";
}
let savedThemePref = "auto";
try { savedThemePref = localStorage.getItem("nooa-theme-pref") || "auto"; } catch {}
let savedPalette = "default";
try { savedPalette = localStorage.getItem("nooa-palette") || "default"; } catch {}
let savedGlobalRange = urlParams.get("range") || "";
if (!savedGlobalRange) {
  try { savedGlobalRange = localStorage.getItem("nooa-global-range") || ""; } catch {}
}
state.globalRange = normalizeGlobalRangeKey(savedGlobalRange);
state.lang = savedLang === "en" ? "en" : "zh";
applyStaticI18n();
syncGlobalRangeBar();
applyTheme(savedThemePref, false);
applyPalette(savedPalette, false);

new MutationObserver(() => {
  if (state.themePref === "auto") applyTheme("auto", false);
}).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

if (window.matchMedia) {
  const mql = window.matchMedia("(prefers-color-scheme: light)");
  const onMediaChange = () => {
    if (state.themePref === "auto") applyTheme("auto", false);
  };
  if (mql.addEventListener) mql.addEventListener("change", onMediaChange);
  else if (mql.addListener) mql.addListener(onMediaChange);
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.activeTab = btn.getAttribute("data-tab");
    renderRequestPanel();
  });
});

document.querySelectorAll(".gtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.globalTab = btn.getAttribute("data-gtab");
    renderGlobalDetail();
  });
});

document.querySelectorAll(".global-range-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const nextRange = normalizeGlobalRangeKey(btn.getAttribute("data-global-range"));
    if (nextRange === state.globalRange && state.globalData) return;
    state.globalRange = nextRange;
    try { localStorage.setItem("nooa-global-range", nextRange); } catch {}
    syncGlobalRangeBar();
    await loadGlobal();
  });
});

const sessionLegendEl = document.getElementById("session-chart-legend");
if (sessionLegendEl) {
  sessionLegendEl.addEventListener("click", (e) => {
    const item = e.target.closest(".legend-item[data-series]");
    if (!item) return;
    const key = item.getAttribute("data-series");
    if (!key) return;
    const next = state.chartFilters[key] === false;
    state.chartFilters[key] = next;
    item.classList.toggle("inactive", !next);
    item.setAttribute("aria-pressed", String(next));
    renderChart();
  });
}

const openIdeBtn = document.getElementById("open-ide-conv-btn");
if (window.sidecar && window.sidecar.ui && window.sidecar.ui.toggleConversation) {
  openIdeBtn.addEventListener("click", () => {
    if (state.conversationId) {
      window.sidecar.ui.toggleConversation(state.conversationId);
    }
  });
}

document.getElementById("back-current-btn").addEventListener("click", async () => {
  const anchorCid = getAnchorCurrentCid();
  if (!anchorCid) return;
  await selectConversation(anchorCid, { manual: true });
});

document.getElementById("conv-picker-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  setConvDropdownOpen(!state.convPickerOpen);
});
document.getElementById("conv-search-input").addEventListener("input", (e) => {
  state.convSearch = e.target.value;
  renderConvDropdown();
});
document.getElementById("conv-subagent-btn").addEventListener("click", () => {
  state.showSubagents = !state.showSubagents;
  updatePickerHeader();
  renderConvDropdown();
});
document.getElementById("conv-follow-btn").addEventListener("click", async () => {
  state.autoFollowLatest = !state.autoFollowLatest;
  if (state.autoFollowLatest) {
    const newestPrimary = state.conversations.find((c) => !c.isSubagent);
    if (newestPrimary && newestPrimary.conversationId !== state.conversationId) {
      setConvDropdownOpen(false);
      await selectConversation(newestPrimary.conversationId, { manual: false });
      return;
    }
  }
  updatePickerHeader();
  renderConvDropdown();
});
document.addEventListener("click", (e) => {
  if (state.convPickerOpen && !e.target.closest("#conv-picker-wrap")) {
    setConvDropdownOpen(false);
  }
  if (state.paletteMenuOpen && !e.target.closest("#palette-picker")) {
    setPaletteMenuOpen(false);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.paletteMenuOpen) {
    setPaletteMenuOpen(false);
  }
});
document.getElementById("refresh-btn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.classList.add("spinning");
  try {
    if (state.mode === "global") {
      await loadGlobal();
    } else {
      await loadConversations();
      await loadSession();
    }
  } finally {
    btn.classList.remove("spinning");
  }
});

document.getElementById("modal-copy-btn").addEventListener("click", (e) => {
  const text = document.getElementById("modal-text").textContent || "";
  copyTextWithFeedback(e.currentTarget, text, t("已复制", "Copied"));
});
document.getElementById("modal-close-btn").addEventListener("click", closeRawModal);
document.getElementById("raw-modal-backdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeRawModal();
});
document.getElementById("modal-load-more-btn").addEventListener("click", () => {
  loadMoreStepChunk(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.settingsOpen) closeSettingsModal();
    else if (modalState.open) closeRawModal();
    else if (state.convPickerOpen) setConvDropdownOpen(false);
  }
});

const SESSION_POLL_INTERVAL_MS = 15000;
let sessionPollInFlight = false;

async function pollSessionTick() {
  if (sessionPollInFlight) return;
  if (!document.hidden && window.innerWidth !== 0 && state.mode === "session" && !state.convPickerOpen) {
    sessionPollInFlight = true;
    try {
      await loadConversations();
      const newestPrimary = state.conversations.find((c) => !c.isSubagent);
      if (
        state.autoFollowLatest &&
        newestPrimary &&
        newestPrimary.conversationId !== state.conversationId &&
        newestPrimary.updatedAt &&
        state.bootLoadedAt &&
        newestPrimary.updatedAt > state.bootLoadedAt
      ) {
        state.bootLoadedAt = newestPrimary.updatedAt;
        await selectConversation(newestPrimary.conversationId, { manual: false });
      } else {
        const cur = state.conversations.find((c) => c.conversationId === state.conversationId);
        if (cur?.updatedAt && state.lastSeenUpdatedAt && cur.updatedAt > state.lastSeenUpdatedAt && !modalState.open && !state.settingsOpen && !state.drillFilter) {
          state.lastSeenUpdatedAt = cur.updatedAt;
          await loadSession();
        }
      }
    } catch {} finally {
      sessionPollInFlight = false;
    }
  }
  setTimeout(pollSessionTick, SESSION_POLL_INTERVAL_MS);
}

setInterval(updateTtlPill, 1000);
setTimeout(pollSessionTick, SESSION_POLL_INTERVAL_MS);

(async () => {
  try {
    const startGlobal =
      window.location.pathname.endsWith("/global") ||
      urlParams.get("mode") === "global";
    if (startGlobal) {
      await setMode("global");
    } else {
      await loadConversations();
      await loadSession();
    }
  } catch (err) {
    document.getElementById("hero-card").innerHTML = `
      <div class="empty">${t("会话遥测加载失败", "Failed to load session telemetry")} (${esc(err?.message || "unknown")})${t("，请点击右上角刷新重试。", ". Click refresh to retry.")}</div>
    `;
  }
})();
