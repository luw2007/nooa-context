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

  mount(
    document.getElementById("global-roi-card"),
    h(
      "div",
      { class: "section-head card-head-clickable", id: "global-roi-head", "data-card-head": "global-roi-card" },
      h("span", { class: "section-title" }, t("全局缓存命中", "Global Cache Hit")),
      h(
        "div",
        { style: "display:flex;align-items:center;gap:6px;" },
        h("span", { class: "mono", style: `color:${deltaHitColor};font-size:10.5px;font-weight:700;` }, deltaHitStr),
        h(
          "button",
          {
            id: "toggle-global-roi-btn",
            class: "chart-toggle-btn",
            type: "button",
            "aria-expanded": "true",
            "aria-label": t("收起", "Collapse")
          },
          chevronIconSvg()
        )
      )
    ),
    h(
      "div",
      { id: "global-roi-body", class: "card-body-wrap", "data-card-body": "global-roi-card" },
      h(
        "div",
        { class: "kpi-row" },
        h("span", { class: "mono", style: `font-size:21px;font-weight:700;color:${globalHitColor}` }, `${roi.governedWarmHitPct}%`),
        h("span", { class: "mono muted", style: "font-size:11px;" }, `${t("复用", "Hits")} ${fmtK(roi.governedCacheReadTokens)}`)
      ),
      h(
        "div",
        { class: "cmp-row" },
        h("div", { class: "cmp-head" }, h("span", null, t("已纳管会话", "NOOA Governed")), h("span", { class: "mono" }, `${roi.governedWarmHitPct}%`)),
        h("div", { class: "cmp-track" }, h("div", { class: "cmp-fill", style: `width:${Math.min(100, roi.governedWarmHitPct)}%;background:${globalHitColor}` }))
      ),
      h(
        "div",
        { class: "cmp-row" },
        h(
          "div",
          { class: "cmp-head" },
          h("span", { class: "muted" }, t(`未纳管基线（${ex.baselineSessions} 会话）`, `Baseline (${ex.baselineSessions})`)),
          h("span", { class: "mono muted" }, baseHitDisplay)
        ),
        h("div", { class: "cmp-track" }, h("div", { class: "cmp-fill", style: `width:${baseHitWidth}%;background:var(--nc-muted)` }))
      ),
      h(
        "div",
        { class: "micro-grid" },
        h(
          "div",
          { class: "micro-box", title: t("按 0.1x 折扣折算节省的等效未缓存输入量", "Equivalent uncached tokens saved at 0.1x") },
          h("div", { class: "micro-k" }, t("省等效冷算", "Eq. Saved")),
          h("div", { class: "micro-v", style: "color:var(--nc-green)" }, fmtK(roi.equivalentUncachedTokensSaved))
        ),
        h(
          "div",
          { class: "micro-box" },
          h("div", { class: "micro-k" }, t("待关注会话", "Alerts")),
          h("div", { class: "micro-v", style: `color:${alertColor}` }, String(alertCount))
        ),
        h(
          "div",
          { class: "micro-box" },
          h("div", { class: "micro-k" }, t("归档 / 检查点", "Archives / CP")),
          h("div", { class: "micro-v" }, `${ex.dbCounts.archives} / ${ex.dbCounts.checkpoints}`)
        )
      ),
      roi.autoCompactFeedback
        ? h(
          "div",
          {
            class: "muted",
            style: "margin-top:8px;font-size:11px;line-height:1.45;",
            title: state.lang === "en" ? roi.autoCompactFeedback.reasonEn : roi.autoCompactFeedback.reasonZh
          },
          `${t("压缩回收检验", "Compact Check")}: `,
          h("span", { class: "mono" }, roi.autoCompactFeedback.warmHitPct !== null ? `${roi.autoCompactFeedback.warmHitPct}% ${t("热命", "warm")}` : t("无数据", "n/a")),
          " · ",
          h("span", { class: "mono" }, roi.autoCompactFeedback.prematureRatePct !== null ? `${roi.autoCompactFeedback.prematureRatePct}% ${t("3m内打断", "<3m intr")}` : "-"),
          " · ",
          h("span", { class: "mono" }, roi.autoCompactFeedback.avgReductionPct !== null ? `-${roi.autoCompactFeedback.avgReductionPct}%` : "-"),
          " · ",
          h("span", null, state.lang === "en" ? roi.autoCompactFeedback.reasonEn : roi.autoCompactFeedback.reasonZh)
        )
        : null
    )
  );

  renderGlobalChart(g.chartSessions || []);
  renderGlobalDetail();
  syncAllCardStates();
}

function renderGlobalChart(items) {
  const wrap = document.getElementById("global-chart-wrap");
  if (!items || items.length === 0) {
    mount(wrap, h("div", { class: "empty" }, t("暂无已纳管会话记录", "No governed sessions yet")));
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
    const barH = Math.max(2, padT + plotH - Number(y)).toFixed(1);
    const overEnv = s.tier >= 2 || (envTok > 0 && s.peakActiveTokens >= envTok);
    const fill = overEnv ? pal.amber : pal.cyan;
    return svgEl(
      "rect",
      {
        class: "sess-bar",
        "data-cid": s.conversationId,
        x,
        y,
        width: barW.toFixed(1),
        height: barH,
        rx: "2",
        fill,
        "fill-opacity": "0.82"
      },
      svgEl("title", null, `${s.title} · ${t("峰值", "Peak")} ${s.peakActiveTokens.toLocaleString()} · ${t("命中", "Hit")} ${s.warmHitPct}%`)
    );
  });

  const hitPts = items.map((s, i) => {
    const cx = padL + i * stepW + stepW / 2;
    return `${cx.toFixed(1)},${yPct(s.warmHitPct).toFixed(1)}`;
  }).join(" ");

  const hitDots = items.map((s, i) => {
    const cx = (padL + i * stepW + stepW / 2).toFixed(1);
    const cy = yPct(s.warmHitPct).toFixed(1);
    return svgEl("circle", { cx, cy, r: "2.4", fill: pal.green });
  });

  const floorLine = floorTok > 0 && floorTok <= peak
    ? svgEl("line", { x1: padL, y1: yTok(floorTok).toFixed(1), x2: W - padR, y2: yTok(floorTok).toFixed(1), stroke: pal.cyan, "stroke-dasharray": "3 3", "stroke-opacity": "0.45" })
    : null;
  const envLine = envTok > 0 && envTok <= peak
    ? svgEl("line", { x1: padL, y1: yTok(envTok).toFixed(1), x2: W - padR, y2: yTok(envTok).toFixed(1), stroke: pal.amber, "stroke-dasharray": "3 3", "stroke-opacity": "0.45" })
    : null;

  mount(
    wrap,
    svgEl(
      "svg",
      { class: "chart", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "xMidYMid meet" },
      svgEl("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: pal.axis }),
      svgEl("line", { x1: padL, y1: padT + plotH, x2: W - padR, y2: padT + plotH, stroke: pal.axis }),
      svgEl("text", { x: padL - 3, y: padT + 7, fill: pal.muted, "font-size": "8.5", "text-anchor": "end" }, fmtK(Math.round(peak))),
      svgEl("text", { x: padL - 3, y: padT + plotH, fill: pal.muted, "font-size": "8.5", "text-anchor": "end" }, "0"),
      svgEl("text", { x: W - padR + 3, y: padT + 7, fill: pal.green, "font-size": "8.5" }, "100%"),
      floorLine,
      envLine,
      bars,
      svgEl("polyline", { points: hitPts, fill: "none", stroke: pal.green, "stroke-width": "1.5" }),
      hitDots
    )
  );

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
    mount(
      body,
      sortedSessions.length > 0
        ? sortedSessions.map((s) => {
            const needsAlert = (s.warmHitPct > 0 && s.warmHitPct < 60) || isSessOver(s);
            const missTok = Number(s.totalMissTokens) || 0;
            const missColor = missTokensColor(missTok, { neutral: "var(--nc-muted)" });
            const wm = Number(state.globalConfig?.cacheHitWatermarkPct || state.session?.thresholds?.cacheHitWatermarkPct || 90);
            const hitColor = hitRateColor(s.warmHitPct, wm);
            const modeBadge = s.sessionMode === "orchestrator"
              ? h("span", { class: "switch-badge", title: (s.modelsUsed || []).join(" + ") }, t("规划+执行", "Plan+Exec"))
              : s.sessionMode === "model_switch"
                ? h("span", { class: "switch-badge", title: (s.modelsUsed || []).join(" → ") }, `⇄ ${s.manualSwitchCount ?? Math.max(1, (s.modelsUsed || []).length - 1)}`)
                : null;
            return h(
              "div",
              { class: `sess-row${needsAlert ? " sess-alert" : ""}`, "data-cid": s.conversationId },
              h(
                "div",
                { class: "sess-top" },
                h("span", { class: "step-label" }, s.title, modeBadge ? " " : null, modeBadge),
                h(
                  "span",
                  { class: "mono", style: `color:${needsAlert ? missColor : hitColor};font-weight:700;flex-shrink:0;` },
                  needsAlert ? `${t("未命中", "Miss")} ${fmtK(missTok)}` : `${t("命中", "Hit")} ${s.warmHitPct}%`
                )
              ),
              h(
                "div",
                { class: "sess-meta" },
                h("span", null, `${fmtK(s.peakActiveTokens)} · ${t("命中", "Hit")} ${s.warmHitPct}%`),
                h("span", { class: "mono" }, `${t("未命中", "Miss")} ${fmtK(missTok)}`)
              )
            );
          })
        : h("div", { class: "empty" }, t("暂无纳管会话", "No governed sessions"))
    );
    body.querySelectorAll(".sess-row").forEach((row) => {
      row.addEventListener("click", () => {
        jumpToSession(row.getAttribute("data-cid"));
      });
    });
  } else if (state.globalTab === "archives") {
    mount(
      body,
      g.archives.length > 0
        ? g.archives.map((a, idx) => h(
            "div",
            { class: "step-item", "data-global-arch": String(idx) },
            h(
              "div",
              { class: "step-head" },
              h("span", { class: "step-label" }, h("strong", null, `[${a.tag}]`), ` ${a.conversationId.slice(0, 8)}`),
              h("span", { class: "mono" }, a.createdAt.slice(5, 16).replace("T", " "))
            ),
            h(
              "div",
              { class: "step-sub" },
              h("span", { class: "step-snippet" }, a.summary),
              h("span", { class: "step-open-hint" }, t("查看原文", "View raw"))
            )
          ))
        : h("div", { class: "empty" }, t("暂无全局归档", "No global archives"))
    );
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
    const modelVarianceNode = models.length > 0
      ? h(
        "div",
        { class: "cmp-card highlight" },
        h(
          "div",
          { class: "cmp-top" },
          h("span", null, t("分模型自治表现对比", "Model-Level Governance Variance")),
          h("span", { class: "pill pill-tier" }, `${models.length} ${t("个模型", "models")}`)
        ),
        h(
          "div",
          { class: "cmp-kv" },
          models.slice(0, 6).map((m) => {
            const ackStr = m.signalsSent > 0 ? `${m.signalsAcked}/${m.signalsSent} (${m.complianceRatePct}%)` : t("无提醒", "0 sig");
            return h(
              "div",
              { style: "display:flex;justify-content:space-between;gap:8px;align-items:baseline;border-top:1px solid var(--nc-border);padding-top:4px;margin-top:4px;" },
              h("span", { class: "mono", style: "font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;", title: m.model }, m.model),
              h(
                "span",
                { class: "mono", style: "font-size:10.5px;color:var(--nc-muted);white-space:nowrap;" },
                `${m.sessions}${t("会", "s")} · ${t("命中", "Hit")} ${m.warmHitPct}% · ${t("均峰", "Peak")} ${fmtK(m.avgPeakTokens)} · ${t("响应", "Ack")} ${ackStr} · ${t("有效期", "TTL")} ${m.ttlMeta?.estimated ? "~" : ""}${fmtTtlShort(m.estimatedTtlSeconds || 300)}`
              )
            );
          })
        )
      )
      : null;
    mount(
      body,
      modelVarianceNode,
      h(
        "div",
        { class: "cmp-card highlight" },
        h(
          "div",
          { class: "cmp-top" },
          h("span", null, t("尾追加软提醒 + 自主增量归档", "Tail Soft Signals + Model-Driven Archive")),
          h("span", { class: "pill pill-warm" }, t("当前方案", "Active"))
        ),
        h(
          "div",
          { class: "cmp-kv" },
          h(
            "div",
            null,
            h("strong", null, t("缓存策略", "Cache")),
            t("：严格只追加尾消息，实测钩子断档 ", ": strict append-only tail signal, observed hook breaks "),
            h("span", { class: "mono" }, `${ex.hookTriggeredCacheBreaks ?? 0}/${ex.totalWatermarkInjections ?? 0}`),
            t("，稳态命中 ", ", warm hit "),
            h("span", { class: "mono" }, `${roi.governedWarmHitPct ?? 0}%`)
          ),
          h(
            "div",
            null,
            h("strong", null, t("记忆保留", "Recall")),
            t("：内置全文检索数据库 ", ": SQLite FTS5 "),
            h("span", { class: "mono" }, String(ex.dbCounts?.archives ?? 0)),
            t(" 条归档 + ", " archives + "),
            h("span", { class: "mono" }, String(ex.dbCounts?.rawPointers ?? 0)),
            t(" 个行号指针，按需 ", " pointers, on-demand "),
            h("span", { class: "mono" }, "nooa_retrieve"),
            t(" 精准回溯", " recall")
          ),
          h(
            "div",
            null,
            h("strong", null, t("自身开销", "Overhead")),
            t("：累计执行 ", ": total "),
            h("span", { class: "mono" }, String(ex.selfConsumption?.totalExecutions ?? 0)),
            t(" 次，消耗约 ", " runs, ~"),
            h("span", { class: "mono" }, `~${fmtK(ex.selfConsumption?.totalTokens ?? ex.hookOverheadTokens ?? 0)}`),
            ` (${ex.selfConsumption?.totalPct ?? ex.hookOverheadPct ?? 0}%)`
          )
        )
      ),
      h(
        "div",
        { class: "cmp-card" },
        h(
          "div",
          { class: "cmp-top" },
          h("span", null, t("历史中段裁剪与滑动窗口", "Mid-History Pruning (Sliding Window)")),
          h("span", { class: "pill pill-partial" }, t("破坏前缀", "Breaks Cache"))
        ),
        h(
          "div",
          { class: "cmp-kv" },
          h(
            "div",
            null,
            h("strong", null, t("缓存风险", "Cache Risk")),
            t("：删除早期历史消息会直接破坏前缀哈希，触发 ", ": dropping early turns invalidates prefix hash, triggering "),
            h("span", { class: "mono" }, "10x"),
            t(" 全价重算", " cold recompute")
          ),
          h(
            "div",
            null,
            h("strong", null, t("本插件做法", "NOOA Approach")),
            t("：在「诊断」页定位重复文件读取与冗余步骤，仅引导主动运行 ", ": surfaces duplicate reads & redundancy in Diagnose, guiding "),
            h("span", { class: "mono" }, "/compact"),
            t("，绝不在轮间篡改历史", " without mutating history")
          )
        )
      ),
      h(
        "div",
        { class: "cmp-card" },
        h(
          "div",
          { class: "cmp-top" },
          h("span", null, t("黑盒临界点强制全量压缩", "Black-Box Forced Auto-Compaction")),
          h("span", { class: "pill pill-cold" }, t("有损重置", "Lossy Reset"))
        ),
        h(
          "div",
          { class: "cmp-kv" },
          h(
            "div",
            null,
            h("strong", null, t("退化问题", "Amnesia")),
            t("：窗口满载时强行单次摘要极易丢失早期接口约束与已排除死路", ": forced summaries near window limits drop early invariants and ruled-out paths")
          ),
          h(
            "div",
            null,
            h("strong", null, t("本插件做法", "NOOA Solution")),
            t("：清醒期分段归档 + 自动合并检查点（已保存 ", ": incremental archiving + LSM-merged checkpoints ("),
            h("span", { class: "mono" }, String(ex.dbCounts?.checkpoints ?? 0)),
            t(" 次），支持缓存冷窗零损耗接力", " saved) with zero-loss cold relay")
          )
        )
      ),
      h(
        "div",
        { class: "cmp-card" },
        h(
          "div",
          { class: "cmp-top" },
          h("span", null, t("单步工具入站截断", "Single-Step Tool Output Guards")),
          h("span", { class: "pill pill-tier" }, t("正交互补", "Complementary"))
        ),
        h(
          "div",
          { class: "cmp-kv" },
          h(
            "div",
            null,
            h("strong", null, t("职责边界", "Boundary")),
            t("：入站守卫负责拦截单次超大工具返回；本插件统筹多轮全局水位、缓存有效期与跨会话接力损益", ": single-step guards cap oversized individual tool outputs; NOOA governs multi-turn budget, cache TTL health, and cross-session ROI")
          )
        )
      )
    );
  } else {
    mount(
      body,
      g.checkpoints.length > 0
        ? g.checkpoints.map((cp, idx) => h(
            "div",
            { class: "step-item", "data-global-cp": String(idx) },
            h(
              "div",
              { class: "step-head" },
              h("span", { class: "step-label" }, h("strong", null, `${t("检查点", "CP")} #${cp.id}`), ` · ${cp.conversationId.slice(0, 8)}`),
              h("span", { class: "mono" }, cp.relayConversationId ? t("已接力", "Relayed") : t("本地", "Local"))
            ),
            h(
              "div",
              { class: "step-sub" },
              h("span", { class: "step-snippet" }, cp.goal),
              h("span", { class: "step-open-hint" }, t("查看原文", "View raw"))
            )
          ))
        : h("div", { class: "empty" }, t("暂无检查点", "No checkpoints"))
    );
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
