function renderGlobalView() {
  const g = state.globalData;
  if (!g) return;
  const ex = g.execution;
  const roi = g.roi;

  const healthPill = document.getElementById("global-health-pill");
  if (ex.hookTriggeredCacheBreaks === 0) {
    healthPill.className = "pill pill-warm";
    healthPill.textContent = "零击穿";
    healthPill.title = `零钩子击穿 · ${ex.governedSessions}个纳管会话`;
  } else {
    healthPill.className = "pill pill-partial";
    healthPill.textContent = `断档 ${ex.hookTriggeredCacheBreaks}`;
  }

  const baseHit = roi.baselineWarmHitPct;
  const deltaHitStr =
    roi.warmHitDeltaPct !== null
      ? `${roi.warmHitDeltaPct >= 0 ? "+" : ""}${roi.warmHitDeltaPct}% vs 基线`
      : "无基线对比";
  const baseHitDisplay = baseHit !== null ? `${baseHit}%` : "无样本";
  const baseHitWidth = baseHit !== null ? Math.min(100, baseHit) : 0;

  const deltaPillCls =
    roi.warmHitDeltaPct !== null && roi.warmHitDeltaPct < 0 ? "pill-partial" : "pill-warm";

  document.getElementById("global-roi-card").innerHTML = `
    <div class="section-head card-head-clickable" id="global-roi-head" data-card-head="global-roi-card">
      <span class="section-title">缓存收益总览</span>
      <div style="display:flex;align-items:center;gap:6px;">
        <span class="hero-sub mono">${esc(roi.governedWarmHitPct)}% · 省 ${esc(fmtK(roi.equivalentUncachedTokensSaved))}</span>
        <button id="toggle-global-roi-btn" class="chart-toggle-btn" type="button" aria-expanded="true">收起 ▴</button>
      </div>
    </div>
    <div id="global-roi-body" class="card-body-wrap" data-card-body="global-roi-card">
    <div class="hero-top">
      <div>
        <div class="hero-num" style="color:var(--nc-green)">${esc(fmtK(roi.governedCacheReadTokens))} <span class="pill pill-tier">缓存复用</span></div>
        <div class="hero-sub">纳管 ${esc(ex.governedSessions)} / ${esc(ex.scannedSessions)} 个本地会话</div>
      </div>
      <div style="text-align:right">
        <div class="mono" style="font-size:15px;font-weight:700">${esc(roi.governedWarmHitPct)}%</div>
        <span class="pill ${deltaPillCls}">${esc(deltaHitStr)}</span>
      </div>
    </div>
    <div class="cmp-row">
      <div class="cmp-head"><span>NOOA 纳管稳态命中</span><span class="mono">${esc(roi.governedWarmHitPct)}%</span></div>
      <div class="cmp-track"><div class="cmp-fill" style="width:${Math.min(100, roi.governedWarmHitPct)}%;background:var(--nc-green)"></div></div>
    </div>
    <div class="cmp-row">
      <div class="cmp-head"><span>非 NOOA 基线稳态命中 (${esc(ex.baselineSessions)} 会话)</span><span class="mono">${esc(baseHitDisplay)}</span></div>
      <div class="cmp-track"><div class="cmp-fill" style="width:${baseHitWidth}%;background:var(--nc-muted)"></div></div>
    </div>
    <div class="micro-grid">
      <div class="micro-box" title="按 Cached 0.1x 计费折扣折算节省的等效冷算输入 Token">
        <div class="micro-k">省等效冷算(0.1x)</div>
        <div class="micro-v" style="color:var(--nc-green)">${esc(fmtK(roi.equivalentUncachedTokensSaved))}</div>
      </div>
      <div class="micro-box" title="尾追加水位线注入触发的缓存断档次数">
        <div class="micro-k">钩子导致断档</div>
        <div class="micro-v">${esc(ex.hookTriggeredCacheBreaks)} / ${esc(ex.totalWatermarkInjections)}</div>
      </div>
      <div class="micro-box" title="压缩释放 Token 与水位后子代理下沉折叠次数">
        <div class="micro-k">释放 / 子代理折叠</div>
        <div class="micro-v">${esc(fmtK(roi.compactionTokensFreed))} · ${esc(roi.postWatermarkOffloads)}次</div>
      </div>
    </div>
    </div>
  `;

  const comp = ex.compliance || { totalSignalsSent: 0, totalSignalsAcked: 0, complianceRatePct: null, unackedSessions: 0 };
  const compRateStr = comp.complianceRatePct !== null ? `${comp.complianceRatePct}%` : "待样本";
  const sc = ex.selfConsumption || {
    totalExecutions: (ex.totalWatermarkInjections || 0) + (ex.toolCalls?.total || 0),
    totalTokens: ex.hookOverheadTokens || 0,
    totalPct: ex.hookOverheadPct || 0,
    hookInjections: ex.totalWatermarkInjections || 0,
    hookTokens: ex.hookOverheadTokens || 0,
    toolCallCount: ex.toolCalls?.total || 0,
    toolTokens: 0,
    byTool: {
      nooa_status: { count: ex.toolCalls?.nooa_status || 0, tokens: 0 },
      nooa_archive: { count: ex.toolCalls?.nooa_archive || 0, tokens: 0 },
      nooa_retrieve: { count: ex.toolCalls?.nooa_retrieve || 0, tokens: 0 },
      nooa_checkpoint: { count: ex.toolCalls?.nooa_checkpoint || 0, tokens: 0 }
    }
  };
  const toolChipItems = [
    ["status", sc.byTool?.nooa_status],
    ["archive", sc.byTool?.nooa_archive],
    ["retrieve", sc.byTool?.nooa_retrieve],
    ["checkpoint", sc.byTool?.nooa_checkpoint]
  ].map(([shortName, info]) => {
    const cnt = info?.count || 0;
    const tok = info?.tokens || 0;
    return `<span class="self-cost-chip">${esc(shortName)} ${esc(cnt)}次 · ${esc(fmtK(tok))}</span>`;
  }).join("");

  document.getElementById("global-exec-card").innerHTML = `
    <div class="section-head card-head-clickable" id="global-exec-head" data-card-head="global-exec-card">
      <span class="section-title">NOOA 执行与自身消耗</span>
      <div style="display:flex;align-items:center;gap:6px;">
        <span class="hero-sub mono">自耗 ${esc(sc.totalExecutions)}次 · ${esc(fmtK(sc.totalTokens))}</span>
        <button id="toggle-global-exec-btn" class="chart-toggle-btn" type="button" aria-expanded="true">收起 ▴</button>
      </div>
    </div>
    <div id="global-exec-body" class="card-body-wrap" data-card-body="global-exec-card">
    <div class="exec-grid">
      <div class="micro-box">
        <div class="micro-k">建议响应率</div>
        <div class="micro-v" style="color:var(--nc-green)">${esc(compRateStr)}</div>
      </div>
      <div class="micro-box">
        <div class="micro-k">响应 / 提醒</div>
        <div class="micro-v" style="color:var(--nc-cyan)">${esc(comp.totalSignalsAcked)} / ${esc(comp.totalSignalsSent)}</div>
      </div>
      <div class="micro-box">
        <div class="micro-k">钩子提示注入</div>
        <div class="micro-v">${esc(sc.hookInjections)} 次 · ${esc(fmtK(sc.hookTokens))}</div>
      </div>
      <div class="micro-box">
        <div class="micro-k">归档 / 指针</div>
        <div class="micro-v">${esc(ex.dbCounts.archives)} / ${esc(ex.dbCounts.rawPointers)}</div>
      </div>
      <div class="micro-box">
        <div class="micro-k">检查点 / 接力</div>
        <div class="micro-v">${esc(ex.dbCounts.checkpoints)} / ${esc(ex.dbCounts.relays)}</div>
      </div>
      <div class="micro-box">
        <div class="micro-k">MCP 调用 / Token</div>
        <div class="micro-v">${esc(sc.toolCallCount)} 次 · ${esc(fmtK(sc.toolTokens))}</div>
      </div>
    </div>
    <div class="self-cost-box" id="global-self-cost-box">
      <div class="self-cost-head">
        <span>NOOA 自身模型消耗总计</span>
        <span class="mono" style="color:var(--nc-amber)">${esc(sc.totalExecutions)} 次 · ~${esc(fmtK(sc.totalTokens))} (${esc(sc.totalPct)}%)</span>
      </div>
      <div class="self-cost-sub">
        <span>钩子注入 ${esc(sc.hookInjections)}次 (~${esc(fmtK(sc.hookTokens))})</span>
        <span>MCP 调用 ${esc(sc.toolCallCount)}次 (~${esc(fmtK(sc.toolTokens))})</span>
      </div>
      <div class="self-cost-chips">${toolChipItems}</div>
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
    wrap.innerHTML = `<div class="empty">暂无受 NOOA 纳管的会话记录</div>`;
    return;
  }

  const W = 380, H = 140, padL = 34, padR = 28, padT = 10, padB = 18;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const peak = Math.max(165000, ...items.map((s) => s.peakActiveTokens));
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
    const fill = s.tier >= 2 ? pal.amber : pal.cyan;
    return `<rect class="sess-bar" data-cid="${esc(s.conversationId)}" x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="2" fill="${fill}" fill-opacity="0.82"><title>${esc(s.title)} · 峰值 ${s.peakActiveTokens.toLocaleString()} · 命中 ${s.warmHitPct}%</title></rect>`;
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

  const y90 = yTok(90000).toFixed(1);
  const y145 = yTok(145000).toFixed(1);

  wrap.innerHTML = `
    <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="${pal.axis}" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="${pal.axis}" />
      <text x="${padL - 3}" y="${padT + 7}" fill="${pal.muted}" font-size="8.5" text-anchor="end">${fmtK(Math.round(peak))}</text>
      <text x="${padL - 3}" y="${padT + plotH}" fill="${pal.muted}" font-size="8.5" text-anchor="end">0</text>
      <text x="${W - padR + 3}" y="${padT + 7}" fill="${pal.green}" font-size="8.5">100%</text>
      <line x1="${padL}" y1="${y90}" x2="${W - padR}" y2="${y90}" stroke="${pal.cyan}" stroke-dasharray="3 3" stroke-opacity="0.45" />
      <line x1="${padL}" y1="${y145}" x2="${W - padR}" y2="${y145}" stroke="${pal.amber}" stroke-dasharray="3 3" stroke-opacity="0.45" />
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

  document.getElementById("gtab-sessions-btn").textContent = `会话列表 (${g.sessions.length})`;
  document.getElementById("gtab-archives-btn").textContent = `归档 (${g.archives.length})`;
  document.getElementById("gtab-checkpoints-btn").textContent = `检查点 (${g.checkpoints.length})`;
  document.querySelectorAll(".gtab-btn").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-gtab") === state.globalTab);
  });

  if (state.globalTab === "sessions") {
    body.innerHTML = g.sessions.length > 0
      ? g.sessions.map((s) => {
          const needsAlert = (s.warmHitPct > 0 && s.warmHitPct < 60) || s.tier >= 2;
          const alertMark = needsAlert ? `<span class="conv-alert-badge" title="稳态命中率偏低或触发提醒线">❗</span>` : "";
          const missTok = Number(s.totalMissTokens) || 0;
          const missColor = missTok >= 500000 ? "var(--nc-red)" : (missTok >= 200000 ? "var(--nc-amber)" : "var(--nc-muted)");
          return `
          <div class="sess-row" data-cid="${esc(s.conversationId)}">
            <div class="sess-top">
              <span class="step-label">${alertMark}${esc(s.title)}</span>
              <span class="pill ${s.tier >= 2 ? "pill-partial" : "pill-tier"}">Tier ${esc(s.tier)}</span>
            </div>
            <div class="sess-meta">
              <span>峰值 ${esc(fmtK(s.peakActiveTokens))} · 命中 ${esc(s.warmHitPct)}% · <strong style="color:${missColor}" title="累计未命中 Token 总量 sum(token miss)">Miss ${esc(fmtK(missTok))}</strong></span>
              <span>自耗 ${esc(s.nooaExecCount || 0)}次/${esc(fmtK(s.nooaSelfTokens || 0))}</span>
            </div>
          </div>
        `;
        }).join("")
      : `<div class="empty">暂无纳管会话</div>`;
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
            <div class="step-sub"><span class="step-snippet">${esc(a.summary)}</span><span class="step-open-hint">查看原文</span></div>
          </div>
        `).join("")
      : `<div class="empty">暂无全局归档</div>`;
    body.querySelectorAll("[data-global-arch]").forEach((el) => {
      el.addEventListener("click", () => {
        const a = g.archives[Number(el.getAttribute("data-global-arch"))];
        if (!a) return;
        openStaticTextModal({
          title: `[${a.tag}] ${a.scope || a.conversationId.slice(0, 8)}`,
          meta: `conv ${a.conversationId.slice(0, 8)} · ${a.createdAt}`,
          fullText: `${a.summary || ""}\n\n[Raw Pointers]\n${(a.rawPointers || []).join("\n") || "(none)"}`
        });
      });
    });
  } else if (state.globalTab === "compare") {
    const ex = g.execution || {};
    const roi = g.roi || {};
    body.innerHTML = `
      <div class="cmp-card highlight">
        <div class="cmp-top">
          <span>NOOA Context（尾追加水位 + 自主归档）</span>
          <span class="pill pill-warm">当前方案</span>
        </div>
        <div class="cmp-kv">
          <div><strong>缓存策略</strong>：严格 Append-Only 尾追加，实测钩子断档 <span class="mono">${esc(ex.hookTriggeredCacheBreaks ?? 0)}/${esc(ex.totalWatermarkInjections ?? 0)}</span>，稳态命中 <span class="mono">${esc(roi.governedWarmHitPct ?? 0)}%</span></div>
          <div><strong>知识保留</strong>：SQLite FTS5 <span class="mono">${esc(ex.dbCounts?.archives ?? 0)}</span> 条归档 + <span class="mono">${esc(ex.dbCounts?.rawPointers ?? 0)}</span> 个行号指针，按需 <span class="mono">nooa_retrieve</span> 零冗余回溯</div>
          <div><strong>自身开销</strong>：累计执行 <span class="mono">${esc(ex.selfConsumption?.totalExecutions ?? 0)}</span> 次，消耗约 <span class="mono">~${esc(fmtK(ex.selfConsumption?.totalTokens ?? ex.hookOverheadTokens ?? 0))}</span>（占比 <span class="mono">${esc(ex.selfConsumption?.totalPct ?? ex.hookOverheadPct ?? 0)}%</span>）</div>
        </div>
      </div>
      <div class="cmp-card">
        <div class="cmp-top">
          <span>中段裁剪（如 claude-crusts / 滑动窗口）</span>
          <span class="pill pill-partial">易击穿缓存</span>
        </div>
        <div class="cmp-kv">
          <div><strong>缓存风险</strong>：删除早期历史消息会直接破坏前缀哈希，触发 <span class="mono">10x</span> 冷算重填成本</div>
          <div><strong>NOOA 吸收</strong>：在「诊断」页复用其“重复文件读取与冗余探测”能力，仅建议收敛或引导 <span class="mono">/compact</span>，不在轮间篡改历史</div>
        </div>
      </div>
      <div class="cmp-card">
        <div class="cmp-top">
          <span>黑盒全量压缩（IDE Auto-Compact / Cline）</span>
          <span class="pill pill-cold">有损重置</span>
        </div>
        <div class="cmp-kv">
          <div><strong>退化问题</strong>：临界点强行摘要易丢接口约束与已排除路径（Context Amnesia）</div>
          <div><strong>NOOA 应对</strong>：清醒期增量归档 + LSM 自动合成 Checkpoint（已保存 <span class="mono">${esc(ex.dbCounts?.checkpoints ?? 0)}</span> 次）并支持冷窗零损耗接力</div>
        </div>
      </div>
      <div class="cmp-card">
        <div class="cmp-top">
          <span>入口沙箱截断（如 context-mode）</span>
          <span class="pill pill-tier">正交互补</span>
        </div>
        <div class="cmp-kv">
          <div><strong>职责切分</strong>：<span class="mono">context-mode</span> 拦截单次超大工具输出（&gt;8KB）；NOOA 统筹百轮全局水位、TTL 缓存保温与跨会话 ROI</div>
        </div>
      </div>
    `;
  } else {
    body.innerHTML = g.checkpoints.length > 0
      ? g.checkpoints.map((cp, idx) => `
          <div class="step-item" data-global-cp="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>CP#${esc(cp.id)}</strong> · ${esc(cp.conversationId.slice(0, 8))}</span>
              <span class="mono">${esc(cp.relayConversationId ? "Relay" : "Local")}</span>
            </div>
            <div class="step-sub"><span class="step-snippet">${esc(cp.goal)}</span><span class="step-open-hint">查看原文</span></div>
          </div>
        `).join("")
      : `<div class="empty">暂无检查点</div>`;
    body.querySelectorAll("[data-global-cp]").forEach((el) => {
      el.addEventListener("click", () => {
        const cp = g.checkpoints[Number(el.getAttribute("data-global-cp"))];
        if (!cp) return;
        openStaticTextModal({
          title: `Checkpoint #${cp.id} · ${cp.conversationId.slice(0, 8)}`,
          meta: `${cp.relayConversationId ? `Relay -> ${cp.relayConversationId.slice(0, 8)}` : "Local"} · ${cp.createdAt}`,
          fullText: [
            `[Goal]\n${cp.goal || ""}`,
            cp.nextAction ? `[Next Action]\n${cp.nextAction}` : ""
          ].filter(Boolean).join("\n\n")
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
  document.getElementById("ttl-pill").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-health-pill").classList.toggle("hidden", mode !== "global");
  if (mode === "global") {
    await loadGlobal();
  }
}

async function jumpToSession(cid) {
  if (!cid) return;
  await setMode("session");
  await selectConversation(cid, { manual: true });
}

async function loadGlobal() {
  const roiCard = document.getElementById("global-roi-card");
  if (!state.globalData) {
    roiCard.innerHTML = `<div class="empty">正在汇总本地会话与 NOOA 数据库...</div>`;
  }
  try {
    state.globalData = await fetchJson("/api/global");
    renderGlobalView();
  } catch (err) {
    roiCard.innerHTML = `
      <div class="empty" style="text-align:left;padding:6px 4px;line-height:1.5;">
        <div style="color:var(--nc-amber);font-weight:600;margin-bottom:4px;">全局视图数据加载失败 (${esc(err?.message || "unknown")})</div>
        <div>若刚更新插件代码，后台 Sidecar 进程可能仍在运行旧版本路由：请在插件管理面板重新开关一次 NOOA Context 或重启窗口以重载后台进程。</div>
        <div style="margin-top:8px;"><button id="global-retry-btn">重试加载</button></div>
      </div>
    `;
    document.getElementById("global-exec-card").innerHTML = "";
    document.getElementById("global-chart-wrap").innerHTML = `<div class="empty">等待 /api/global 数据</div>`;
    document.getElementById("global-detail-body").innerHTML = `<div class="empty">暂无明细</div>`;
    const retryBtn = document.getElementById("global-retry-btn");
    if (retryBtn) retryBtn.addEventListener("click", () => loadGlobal());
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
document.getElementById("theme-toggle-btn").addEventListener("click", cycleTheme);

function bindCollapsibleContainers(rootEl) {
  if (!rootEl) return;
  rootEl.addEventListener("click", (e) => {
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

let savedThemePref = "auto";
try { savedThemePref = localStorage.getItem("nooa-theme-pref") || "auto"; } catch {}
applyTheme(savedThemePref, false);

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
});
document.getElementById("refresh-btn").addEventListener("click", async () => {
  if (state.mode === "global") {
    await loadGlobal();
  } else {
    await loadConversations();
    await loadSession();
  }
});
document.getElementById("prev-turn-btn").addEventListener("click", () => {
  if (state.selectedTurn && state.selectedTurn > 1) selectTurn(state.selectedTurn - 1);
});
document.getElementById("next-turn-btn").addEventListener("click", () => {
  const maxT = state.session?.turns?.length || 0;
  if (state.selectedTurn && state.selectedTurn < maxT) selectTurn(state.selectedTurn + 1);
});

document.getElementById("modal-copy-btn").addEventListener("click", (e) => {
  const text = document.getElementById("modal-text").textContent || "";
  copyTextWithFeedback(e.currentTarget, text, "已复制");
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
    if (modalState.open) closeRawModal();
    else if (state.convPickerOpen) setConvDropdownOpen(false);
  }
});

setInterval(updateTtlPill, 1000);
setInterval(async () => {
  if (document.hidden || window.innerWidth === 0 || state.mode !== "session" || state.convPickerOpen) return;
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
      return;
    }
    const cur = state.conversations.find((c) => c.conversationId === state.conversationId);
    if (cur?.updatedAt && state.lastSeenUpdatedAt && cur.updatedAt > state.lastSeenUpdatedAt && !modalState.open && !state.drillFilter) {
      state.lastSeenUpdatedAt = cur.updatedAt;
      await loadSession();
    }
  } catch {}
}, 4000);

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
      <div class="empty">会话遥测加载失败 (${esc(err?.message || "unknown")})，请点击右上角刷新重试。</div>
    `;
  }
})();
