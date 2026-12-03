function renderRequestPanel(restoreSearchFocus = false) {
  const req = state.request;
  const header = document.getElementById("req-header");
  const body = document.getElementById("req-body");
  const stepper = document.getElementById("stepper-label");

  const reqTitleEl = document.getElementById("req-card-title");
  const reqHintEl = document.getElementById("req-card-hint");

  if (!req || !req.found || !req.turn) {
    stepper.textContent = "Turn - / -";
    if (reqTitleEl) reqTitleEl.textContent = "单次请求内部拆解";
    if (reqHintEl) reqHintEl.textContent = "";
    header.innerHTML = "";
    body.innerHTML = `<div class="empty">点击上方折线节点查看详情</div>`;
    syncAllCardStates();
    return;
  }

  const t = req.turn;
  stepper.textContent = `Turn #${t.turnIndex} / ${req.totalTurns}`;
  const deltaStr = t.deltaTokens >= 0 ? `+${fmtK(t.deltaTokens)}` : `-${fmtK(Math.abs(t.deltaTokens))}`;

  if (reqTitleEl) reqTitleEl.textContent = `Turn #${t.turnIndex} · Step ${t.stepIndex}`;
  if (reqHintEl) reqHintEl.textContent = `${fmtK(t.activeTokens)} · ${t.hitPct}%`;

  header.innerHTML = `
    <div class="hero-sub" style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;">
      <span>
        Active <span class="mono">${esc(fmtK(t.activeTokens))}</span> ·
        Hit <span class="mono" style="color:var(--nc-green)">${esc(t.hitPct)}%</span> ·
        Δ <span class="mono">${esc(deltaStr)}</span> ·
        Out <span class="mono">${esc(fmtK(t.outputTokens))}</span>
      </span>
      <span class="mono" style="font-size:10px;color:var(--nc-muted)">${esc(t.model || "unknown")}</span>
    </div>
  `;

  const nooaArchives = state.session?.nooa?.archives || [];
  const diag = req.diagnostics || { healthStatus: "healthy", reclaimableTokens: 0, issueCount: 0, duplicateReads: [], oversizedSteps: [], subagentOffloads: 0 };
  const totalStepsInReq = req.segments.reduce((acc, s) => acc + (s.key === "system_prefix" ? 0 : s.itemCount), 0);
  document.getElementById("tab-diagnose-btn").textContent = `诊断(${diag.issueCount})`;
  document.getElementById("tab-delta-btn").textContent = `本轮新增(${req.deltaItems.length})`;
  document.getElementById("tab-top-btn").textContent = `大体积(${totalStepsInReq})`;
  document.getElementById("tab-nooa-btn").textContent = `记忆库(${nooaArchives.length})`;

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === state.activeTab);
  });

  if (state.activeTab === "compose") {
    if (state.drillFilter && state.drillPageData) {
      const d = state.drillPageData;
      body.innerHTML = `
        <div class="drill-bar">
          <button id="drill-back-btn">← 返回</button>
          <span class="drill-title" title="${esc(state.drillFilter.title)}">${esc(state.drillFilter.title)} (${esc(fmtK(d.totalTokensInFilter))})</span>
          <button id="drill-sort-btn">${state.drillFilter.sort === "step" ? "按时间" : "按占用"}</button>
        </div>
        ${renderSearchBarHtml(state.drillFilter.searchQuery, "筛选文件路径、工具名或原文关键词...")}
        ${renderStepListHtml(d.items)}
        ${renderPagerHtml(d.page, d.totalPages, d.totalItems)}
      `;
      attachStepListHandlers(body, d.items);
      bindSearchBar(async (val, focus) => {
        state.drillFilter.searchQuery = val;
        state.drillFilter.page = 1;
        await fetchDrillPage(focus);
      }, restoreSearchFocus);
      document.getElementById("drill-back-btn").addEventListener("click", () => {
        state.drillFilter = null;
        state.drillPageData = null;
        renderRequestPanel();
      });
      document.getElementById("drill-sort-btn").addEventListener("click", async () => {
        state.drillFilter.sort = state.drillFilter.sort === "step" ? "tokens" : "step";
        state.drillFilter.page = 1;
        await fetchDrillPage();
      });
      const prevBtn = document.getElementById("page-prev-btn");
      const nextBtn = document.getElementById("page-next-btn");
      if (prevBtn) {
        prevBtn.addEventListener("click", async () => {
          if (state.drillFilter.page > 1) {
            state.drillFilter.page -= 1;
            await fetchDrillPage();
          }
        });
      }
      if (nextBtn) {
        nextBtn.addEventListener("click", async () => {
          if (d.hasMore) {
            state.drillFilter.page += 1;
            await fetchDrillPage();
          }
        });
      }
      return;
    }

    const segBar = req.segments.map((s) =>
      `<div data-category="${esc(s.key)}" data-title="${esc(s.labelZh)}" style="width:${s.sharePct}%;background:${s.color};cursor:pointer" title="点击查看 ${esc(s.labelZh)}: ${s.tokens.toLocaleString()} (${s.sharePct}%)"></div>`
    ).join("");
    const dotMatrix = buildDotMatrixHtml(req.segments);
    const catRows = req.segments.map((s) => `
      <div class="cat-row" data-category="${esc(s.key)}" data-title="${esc(s.labelZh)}">
        <span><i class="dot" style="background:${s.color}"></i> ${esc(s.labelZh)}</span>
        <span class="mono">${esc(fmtK(s.tokens))} (${esc(s.sharePct)}%) · ${esc(s.itemCount)}项 ›</span>
      </div>
    `).join("");

    const maxTool = req.toolBreakdown[0]?.tokens || 1;
    const toolRows = req.toolBreakdown.length > 0
      ? req.toolBreakdown.slice(0, 8).map((tb) => {
          const w = Math.max(4, Math.round((tb.tokens / maxTool) * 100));
          return `
            <div class="tool-item" data-tool="${esc(tb.toolName)}">
              <div class="tool-top">
                <span class="tool-name" title="${esc(tb.toolName)}">${esc(tb.toolName)}</span>
                <span class="mono">${esc(fmtK(tb.tokens))} (${esc(tb.shareOfRequestPct)}%) · ${esc(tb.callCount)}次 ›</span>
              </div>
              <div class="tool-track"><div class="tool-fill" style="width:${w}%"></div></div>
            </div>
          `;
        }).join("")
      : `<div class="empty">本轮之前无工具输出</div>`;

    body.innerHTML = `
      <div class="stacked-bar">${segBar}</div>
      ${dotMatrix}
      <div class="cat-list">${catRows}</div>
      <div class="micro-k" style="margin-bottom:5px;">按工具名归因占用（点击查看对应输出）</div>
      ${toolRows}
    `;

    const segMap = new Map(req.segments.map((s) => [s.key, s]));
    const dmEl = body.querySelector("#dot-matrix");
    const dmWrap = body.querySelector("#dm-wrap");
    const dmTooltip = body.querySelector("#dm-tooltip");

    const highlightCategory = (catKey, anchorEl) => {
      if (!dmEl) return;
      if (!catKey) {
        dmEl.classList.remove("dm-hovering");
        dmEl.querySelectorAll(".dm-cell.dm-active").forEach((c) => c.classList.remove("dm-active"));
        body.querySelectorAll(".cat-row.cat-hover").forEach((r) => r.classList.remove("cat-hover"));
        if (dmTooltip) dmTooltip.classList.add("hidden");
        return;
      }
      dmEl.classList.add("dm-hovering");
      dmEl.querySelectorAll(".dm-cell").forEach((c) => {
        c.classList.toggle("dm-active", c.getAttribute("data-category") === catKey);
      });
      body.querySelectorAll(".cat-row").forEach((r) => {
        r.classList.toggle("cat-hover", r.getAttribute("data-category") === catKey);
      });

      const seg = segMap.get(catKey);
      if (seg && dmTooltip && dmWrap && anchorEl) {
        dmTooltip.innerHTML = `
          <div class="dm-tooltip-head"><i class="dot" style="background:${seg.color}"></i><span>${esc(seg.labelZh)}</span></div>
          <div class="dm-tooltip-sub">${esc(fmtK(seg.tokens))} (${esc(seg.sharePct)}%) · ${esc(seg.itemCount)}项 · 点击下钻</div>
        `;
        dmTooltip.classList.remove("hidden");
        const wrapRect = dmWrap.getBoundingClientRect();
        const cellRect = anchorEl.getBoundingClientRect();
        const rawLeft = cellRect.left - wrapRect.left + cellRect.width / 2;
        const rawTop = cellRect.top - wrapRect.top;
        const tipW = dmTooltip.offsetWidth || 160;
        const minLeft = Math.min(wrapRect.width / 2, tipW / 2 + 4);
        const maxLeft = Math.max(minLeft, wrapRect.width - tipW / 2 - 4);
        dmTooltip.style.left = `${Math.max(minLeft, Math.min(maxLeft, rawLeft)).toFixed(1)}px`;
        dmTooltip.style.top = `${Math.max(2, rawTop).toFixed(1)}px`;
      } else if (dmTooltip) {
        dmTooltip.classList.add("hidden");
      }
    };

    if (dmEl) {
      dmEl.addEventListener("mouseover", (e) => {
        const cell = e.target.closest(".dm-cell");
        if (!cell) return;
        highlightCategory(cell.getAttribute("data-category"), cell);
      });
      dmEl.addEventListener("mouseleave", () => highlightCategory(null, null));
    }

    body.querySelectorAll(".cat-row[data-category], .stacked-bar [data-category]").forEach((el) => {
      el.addEventListener("mouseenter", () => {
        const cat = el.getAttribute("data-category");
        const firstCell = dmEl ? dmEl.querySelector(`.dm-cell[data-category="${cat}"]`) : null;
        highlightCategory(cat, el.classList.contains("cat-row") ? null : firstCell);
      });
      el.addEventListener("mouseleave", () => highlightCategory(null, null));
    });

    body.querySelectorAll("[data-category]").forEach((el) => {
      el.addEventListener("click", async () => {
        state.drillFilter = {
          category: el.getAttribute("data-category"),
          toolName: null,
          title: el.getAttribute("data-title") || el.getAttribute("data-category"),
          searchQuery: "",
          sort: "tokens",
          page: 1
        };
        await fetchDrillPage();
      });
    });

    body.querySelectorAll("[data-tool]").forEach((el) => {
      el.addEventListener("click", async () => {
        const toolName = el.getAttribute("data-tool");
        state.drillFilter = {
          category: "tool_outputs",
          toolName,
          title: `工具: ${toolName}`,
          searchQuery: "",
          sort: "tokens",
          page: 1
        };
        await fetchDrillPage();
      });
    });
  } else if (state.activeTab === "diagnose") {
    const brk = state.session?.summary?.breakBreakdown || { modelSwitch: 0, ttlExpired: 0, prefixInvalidated: 0 };
    const reg = state.session?.summary?.regime || { key: "cruise", labelZh: "热缓存巡航" };
    const diagStatusMap = {
      cruise: "热缓存巡航",
      storm: "增长较快",
      cold: "冷窗可接力",
      envelope_notice: "已超提醒线"
    };
    const displayStatusLabel = diagStatusMap[reg.key] || reg.labelZh || "状态健康";
    const statusColor = reg.key === "envelope_notice" ? "var(--nc-red)" : (reg.key === "cold" ? "var(--nc-cyan)" : (reg.key === "storm" ? "var(--nc-amber)" : "var(--nc-green)"));

    const dupHtml = diag.duplicateReads.length > 0
      ? diag.duplicateReads.map((d, idx) => `
          <div class="step-item" data-dup-idx="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>${esc(d.basename)}</strong> · 读取 ${esc(d.count)} 次</span>
              <span class="mono" style="color:var(--nc-amber)">可省 ~${esc(fmtK(d.reclaimableTokens))}</span>
            </div>
            <div class="step-sub">
              <span class="step-snippet" title="${esc(d.targetPath)}">${esc(d.targetPath)}</span>
              <span class="step-open-hint" data-dup-filter="${esc(d.basename)}">筛选全部 ›</span>
            </div>
          </div>
        `).join("")
      : `<div class="empty" style="padding:6px 0;">当前请求窗口无重复文件读取</div>`;

    body.innerHTML = `
      <div class="section-head" style="margin-bottom:8px;padding:6px 8px;border:1px solid var(--nc-border);border-radius:6px;background:var(--nc-surface-2);">
        <span class="section-title" style="color:${statusColor}">${esc(displayStatusLabel)} · 可省 ~${esc(fmtK(diag.reclaimableTokens))}</span>
        <span class="mono" style="font-size:10.5px;color:var(--nc-muted)">子代理折叠 ${esc(diag.subagentOffloads)}次</span>
      </div>

      <div class="micro-k" style="margin-bottom:5px;">重复文件读取 (${esc(diag.duplicateReads.length)}) · 点击查看最重步原文</div>
      ${dupHtml}

      <div class="micro-k" style="margin:8px 0 5px;">大体积单步驻留 (&ge;2.5K tokens, ${esc(diag.oversizedSteps.length)})</div>
      ${diag.oversizedSteps.length > 0 ? renderStepListHtml(diag.oversizedSteps) : `<div class="empty" style="padding:6px 0;">无超大单步驻留</div>`}

      <div class="micro-k" style="margin:8px 0 5px;">本会话缓存中断归因</div>
      <div class="micro-grid">
        <div class="micro-box"><div class="micro-k">模型切换</div><div class="micro-v">${esc(brk.modelSwitch)}</div></div>
        <div class="micro-box"><div class="micro-k">5m TTL 过期</div><div class="micro-v">${esc(brk.ttlExpired)}</div></div>
        <div class="micro-box"><div class="micro-k">前缀失效</div><div class="micro-v">${esc(brk.prefixInvalidated)}</div></div>
      </div>
    `;

    if (diag.oversizedSteps.length > 0) {
      attachStepListHandlers(body, diag.oversizedSteps);
    }

    body.querySelectorAll("[data-dup-idx]").forEach((el) => {
      el.addEventListener("click", () => {
        const d = diag.duplicateReads[Number(el.getAttribute("data-dup-idx"))];
        if (!d) return;
        openStepModal({
          stepIndex: d.heaviestStepIndex,
          label: `read_file(${d.basename})`,
          category: "tool_outputs",
          tokens: d.totalTokens,
          rawBytes: 0
        });
      });
    });
    body.querySelectorAll("[data-dup-filter]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        state.topQuery = el.getAttribute("data-dup-filter") || "";
        state.topPage = 1;
        state.activeTab = "top";
        fetchTopPage();
      });
    });
  } else if (state.activeTab === "nooa") {
    const cp = state.session?.nooa?.latestCheckpoint;
    const sig = state.session?.nooa?.signalState || {};
    const sigHtml = `
      <div class="micro-grid" style="margin-bottom:8px;">
        <div class="micro-box"><div class="micro-k">信号履约</div><div class="micro-v">${esc(sig.totalSignalsAcked || 0)} / ${esc(sig.totalSignalsSent || 0)}</div></div>
        <div class="micro-box"><div class="micro-k">上次锚点</div><div class="micro-v">${esc(fmtK(sig.lastAnchorVarTokens || 0))}</div></div>
        <div class="micro-box"><div class="micro-k">状态</div><div class="micro-v" style="color:${sig.acknowledged === false ? "var(--nc-amber)" : "var(--nc-green)"}">${sig.acknowledged === false ? "冷却待响应" : "已对齐"}</div></div>
      </div>
    `;
    const cpHtml = cp
      ? `
          <div class="step-item" data-nooa-cp="1">
            <div class="step-head"><strong>Checkpoint #${esc(cp.id)} (LSM 合成)</strong><span class="mono">${esc(cp.createdAt)}</span></div>
            <div class="step-sub"><span class="step-snippet">${esc(cp.goal)}</span><span class="step-open-hint">查看原文</span></div>
          </div>
        `
      : `<div class="empty">暂无 Checkpoint</div>`;
    const archHtml = nooaArchives.length > 0
      ? nooaArchives.map((a, idx) => `
          <div class="step-item" data-nooa-arch="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>[${esc(a.tag)}]</strong> ${esc(a.scope)}</span>
              <span class="mono">${esc(a.createdAt.slice(11, 19))}</span>
            </div>
            <div class="step-sub"><span class="step-snippet">${esc(a.summary)}</span><span class="step-open-hint">查看原文</span></div>
          </div>
        `).join("")
      : `<div class="empty">暂无 NOOA 里程碑归档</div>`;
    body.innerHTML = sigHtml + cpHtml + archHtml;
    const cpEl = body.querySelector("[data-nooa-cp]");
    if (cpEl && cp) {
      cpEl.addEventListener("click", () => {
        openStaticTextModal({
          title: `Checkpoint #${cp.id}`,
          meta: `created ${cp.createdAt}`,
          fullText: [
            `[Goal]\n${cp.goal || ""}`,
            cp.nextAction ? `[Next Action]\n${cp.nextAction}` : "",
            (cp.verifiedInvariants || []).length ? `[Verified Invariants]\n${cp.verifiedInvariants.join("\n")}` : "",
            (cp.changedFiles || []).length ? `[Changed Files]\n${cp.changedFiles.join("\n")}` : ""
          ].filter(Boolean).join("\n\n")
        });
      });
    }
    body.querySelectorAll("[data-nooa-arch]").forEach((el) => {
      el.addEventListener("click", () => {
        const a = nooaArchives[Number(el.getAttribute("data-nooa-arch"))];
        if (!a) return;
        openStaticTextModal({
          title: `[${a.tag}] ${a.scope || ""}`,
          meta: `NOOA Archive · ${a.createdAt}`,
          fullText: `${a.summary || ""}\n\n[Raw Pointers]\n${(a.rawPointers || []).join("\n") || "(none)"}`
        });
      });
    });
  } else if (state.activeTab === "top") {
    if (!state.topPageData || state.topPageData.turnIndex !== t.turnIndex || (state.topPageData.q || "") !== (state.topQuery || "")) {
      body.innerHTML = `<div class="empty">分页加载中...</div>`;
      fetchTopPage();
      return;
    }
    const d = state.topPageData;
    body.innerHTML = `
      <div class="drill-bar">
        <span class="drill-title">全请求步骤排行 (${esc(d.totalItems)})</span>
        <button id="top-sort-btn">${state.topSort === "step" ? "按时间" : "按占用"}</button>
      </div>
      ${renderSearchBarHtml(state.topQuery, "搜索步骤工具名、文件名或内容...")}
      ${renderStepListHtml(d.items)}
      ${renderPagerHtml(d.page, d.totalPages, d.totalItems)}
    `;
    attachStepListHandlers(body, d.items);
    bindSearchBar(async (val, focus) => {
      state.topQuery = val;
      state.topPage = 1;
      await fetchTopPage(focus);
    }, restoreSearchFocus);
    document.getElementById("top-sort-btn").addEventListener("click", async () => {
      state.topSort = state.topSort === "step" ? "tokens" : "step";
      state.topPage = 1;
      await fetchTopPage();
    });
    const prevBtn = document.getElementById("page-prev-btn");
    const nextBtn = document.getElementById("page-next-btn");
    if (prevBtn) {
      prevBtn.addEventListener("click", async () => {
        if (state.topPage > 1) {
          state.topPage -= 1;
          await fetchTopPage();
        }
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener("click", async () => {
        if (d.hasMore) {
          state.topPage += 1;
          await fetchTopPage();
        }
      });
    }
  } else {
    const pageSize = 12;
    const totalItems = req.deltaItems.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    state.deltaPage = Math.max(1, Math.min(totalPages, state.deltaPage));
    const start = (state.deltaPage - 1) * pageSize;
    const slice = req.deltaItems.slice(start, start + pageSize);
    body.innerHTML = `
      ${renderStepListHtml(slice)}
      ${totalItems > pageSize ? renderPagerHtml(state.deltaPage, totalPages, totalItems) : ""}
    `;
    attachStepListHandlers(body, slice);
    const prevBtn = document.getElementById("page-prev-btn");
    const nextBtn = document.getElementById("page-next-btn");
    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        if (state.deltaPage > 1) {
          state.deltaPage -= 1;
          renderRequestPanel();
        }
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener("click", () => {
        if (state.deltaPage < totalPages) {
          state.deltaPage += 1;
          renderRequestPanel();
        }
      });
    }
  }
}
