function renderRequestPanel(restoreSearchFocus = false) {
  const req = state.request;
  const body = document.getElementById("req-body");

  const reqTitleEl = document.getElementById("req-card-title");

  if (!req || !req.found || !req.turn) {
    if (reqTitleEl) reqTitleEl.textContent = "Turn -";
    body.innerHTML = `<div class="empty">${t("暂无模型请求记录", "No model requests yet")}</div>`;
    syncAllCardStates();
    return;
  }

  const turn = req.turn;
  const turnTime = fmtTimeHHMM(turn.createdAt);
  const timeSuffix = turnTime ? ` · ${turnTime}` : "";

  if (reqTitleEl) {
    reqTitleEl.textContent = `Turn #${turn.turnIndex}${timeSuffix}`;
    if (state.session?.summary?.sessionMode && state.session.summary.sessionMode !== "single") {
      const role = turn.role === "planner" ? "Plan" : turn.role === "executor" ? "Exec" : "Single";
      reqTitleEl.insertAdjacentHTML("beforeend", ` <span class="role-badge role-${role.toLowerCase()}" title="${esc(turn.model || "")}">[${role}] ${esc(shortModelName(turn.model))}</span>${turn.transition ? ` <span class="switch-badge" title="${esc(turn.transition)}">${esc(turn.transition)}</span>` : ""}`);
    }
  }

  const nooaArchives = state.session?.nooa?.archives || [];
  const diag = req.diagnostics || { healthStatus: "healthy", reclaimableTokens: 0, issueCount: 0, duplicateReads: [], oversizedSteps: [], subagentOffloads: 0 };
  const totalStepsInReq = req.segments.reduce((acc, s) => acc + (s.key === "system_prefix" ? 0 : s.itemCount), 0);
  document.getElementById("tab-diagnose-btn").textContent = `${t("诊断", "Diagnose")}(${diag.issueCount})`;
  document.getElementById("tab-delta-btn").textContent = `${t("新增", "Delta")}(${req.deltaItems.length})`;
  document.getElementById("tab-top-btn").textContent = `${t("大体积", "Top")}(${totalStepsInReq})`;
  document.getElementById("tab-nooa-btn").textContent = `${t("记忆", "Memory")}(${nooaArchives.length})`;

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === state.activeTab);
  });

  if (state.activeTab === "compose") {
    const segBar = req.segments.map((s) => {
      const lbl = segLabel(s);
      return `<div data-category="${esc(s.key)}" data-title="${esc(lbl)}" style="width:${s.sharePct}%;background:${s.color};cursor:pointer" title="${esc(lbl)}: ${s.tokens.toLocaleString()} (${s.sharePct}%)"></div>`;
    }).join("");
    const dotMatrix = buildDotMatrixHtml(req.segments);

    const isDrilling = Boolean(state.drillFilter && state.drillPageData);
    let belowHtml = "";
    if (isDrilling) {
      const d = state.drillPageData;
      belowHtml = `
        <div class="drill-section">
          <div class="drill-bar">
            <button id="drill-back-btn">${t("← 返回", "← Back")}</button>
            <span class="drill-title" title="${esc(state.drillFilter.title)}">${esc(state.drillFilter.title)} (${esc(fmtK(d.totalTokensInFilter))})</span>
            <button id="drill-sort-btn">${state.drillFilter.sort === "step" ? t("按时间", "By Time") : t("按占用", "By Size")}</button>
          </div>
          ${renderSearchBarHtml(state.drillFilter.searchQuery, t("筛选文件路径、工具名或原文关键词...", "Filter path, tool name, or content..."))}
          ${renderStepListHtml(d.items)}
          ${renderPagerHtml(d.page, d.totalPages, d.totalItems)}
        </div>
      `;
    } else {
      const catRows = req.segments.map((s) => {
        const lbl = segLabel(s);
        return `
        <div class="cat-row" data-category="${esc(s.key)}" data-title="${esc(lbl)}">
          <span><i class="dot" style="background:${s.color}"></i> ${esc(lbl)}</span>
          <span class="mono">${esc(fmtK(s.tokens))} (${esc(s.sharePct)}%) · ${esc(s.itemCount)}${t("项", "")} ›</span>
        </div>
      `;
      }).join("");

      const maxTool = req.toolBreakdown[0]?.tokens || 1;
      const toolRows = req.toolBreakdown.length > 0
        ? req.toolBreakdown.slice(0, 6).map((tb) => {
            const w = Math.max(4, Math.round((tb.tokens / maxTool) * 100));
            return `
              <div class="tool-item" data-tool="${esc(tb.toolName)}">
                <div class="tool-top">
                  <span class="tool-name" title="${esc(tb.toolName)}">${esc(tb.toolName)}</span>
                  <span class="mono">${esc(fmtK(tb.tokens))} (${esc(tb.shareOfRequestPct)}%) · ${esc(tb.callCount)}${t("次", "x")}</span>
                </div>
                <div class="tool-track"><div class="tool-fill" style="width:${w}%"></div></div>
              </div>
            `;
          }).join("")
        : `<div class="empty">${t("无工具输出", "No tool outputs")}</div>`;

      belowHtml = `
        <div class="turn-split">
          <div class="cat-list">${catRows}</div>
          <div class="tool-list">${toolRows}</div>
        </div>
      `;
    }

    body.innerHTML = `
      <div class="stacked-bar">${segBar}</div>
      ${dotMatrix}
      ${belowHtml}
    `;

    const segMap = new Map(req.segments.map((s) => [s.key, s]));
    const dmEl = body.querySelector("#dot-matrix");
    const dmWrap = body.querySelector("#dm-wrap");
    const dmTooltip = body.querySelector("#dm-tooltip");

    const activeDrillCat = isDrilling ? state.drillFilter.category : null;
    if (dmEl && activeDrillCat) {
      dmEl.classList.add("dm-selected");
      dmEl.querySelectorAll(".dm-cell").forEach((c) => {
        c.classList.toggle("dm-cur", c.getAttribute("data-category") === activeDrillCat);
      });
    }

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
          <div class="dm-tooltip-head"><i class="dot" style="background:${seg.color}"></i><span>${esc(segLabel(seg))}</span></div>
          <div class="dm-tooltip-sub">${esc(fmtK(seg.tokens))} (${esc(seg.sharePct)}%) · ${esc(seg.itemCount)}${t("项 · 点击下钻", " items · click to inspect")}</div>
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
        const clickedCat = el.getAttribute("data-category");
        if (state.drillFilter && !state.drillFilter.toolName && state.drillFilter.category === clickedCat) {
          state.drillFilter = null;
          state.drillPageData = null;
          renderRequestPanel();
          return;
        }
        state.drillFilter = {
          category: clickedCat,
          toolName: null,
          title: el.getAttribute("data-title") || clickedCat,
          searchQuery: "",
          sort: "tokens",
          page: 1
        };
        await fetchDrillPage();
      });
    });

    if (isDrilling) {
      const d = state.drillPageData;
      const drillSection = body.querySelector(".drill-section") || body;
      attachStepListHandlers(drillSection, d.items);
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
    } else {
      body.querySelectorAll("[data-tool]").forEach((el) => {
        el.addEventListener("click", async () => {
          const toolName = el.getAttribute("data-tool");
          state.drillFilter = {
            category: "tool_outputs",
            toolName,
            title: `${t("工具", "Tool")}: ${toolName}`,
            searchQuery: "",
            sort: "tokens",
            page: 1
          };
          await fetchDrillPage();
        });
      });
    }
  } else if (state.activeTab === "diagnose") {
    const brk = state.session?.summary?.breakBreakdown || { modelSwitch: 0, ttlExpired: 0, prefixInvalidated: 0 };
    const reg = state.session?.summary?.regime || { key: "cruise", labelZh: "热缓存巡航" };
    const diagStatusMap = {
      cruise: t("热缓存巡航", "Warm Cruise"),
      storm: t("增长较快", "Fast Growth"),
      cold: t("冷窗可接力", "Cold Relay Ready"),
      envelope_notice: t("已超提醒线", "Over Notice")
    };
    const displayStatusLabel = diagStatusMap[reg.key] || (state.lang === "en" ? "Healthy" : (reg.labelZh || "状态健康"));
    const statusColor = (reg.key === "envelope_notice" || reg.key === "cold") ? "var(--nc-red)" : (reg.key === "storm" ? "var(--nc-amber)" : "var(--nc-green)");

    const dupHtml = diag.duplicateReads.length > 0
      ? diag.duplicateReads.map((d, idx) => `
          <div class="step-item" data-dup-idx="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>${esc(d.basename)}</strong> · ${t(`读取 ${esc(d.count)} 次`, `read ${esc(d.count)}x`)}</span>
              <span class="mono" style="color:var(--nc-amber)">${t("可省", "Save")} ~${esc(fmtK(d.reclaimableTokens))}</span>
            </div>
            <div class="step-sub">
              <span class="step-snippet" title="${esc(d.targetPath)}">${esc(d.targetPath)}</span>
              <span class="step-open-hint" data-dup-filter="${esc(d.basename)}">${t("筛选全部 ›", "Filter all ›")}</span>
            </div>
          </div>
        `).join("")
      : `<div class="empty" style="padding:6px 0;">${t("当前请求窗口无重复文件读取", "No duplicate file reads in this turn")}</div>`;

    body.innerHTML = `
      <div class="section-head" style="margin-bottom:8px;padding:6px 8px;border:1px solid var(--nc-border);border-radius:6px;background:var(--nc-surface-2);">
        <span class="section-title" style="color:${statusColor}">${esc(displayStatusLabel)} · ${t("可省", "Reclaim")} ~${esc(fmtK(diag.reclaimableTokens))}</span>
        <span class="mono" style="font-size:10.5px;color:var(--nc-muted)">${t(`子代理折叠 ${esc(diag.subagentOffloads)}次`, `Subagent offloads ${esc(diag.subagentOffloads)}x`)}</span>
      </div>

      <div class="micro-k" style="margin-bottom:5px;">${t(`重复文件读取 (${esc(diag.duplicateReads.length)}) · 点击查看最重步原文`, `Duplicate File Reads (${esc(diag.duplicateReads.length)}) · click for heaviest`)}</div>
      ${dupHtml}

      <div class="micro-k" style="margin:8px 0 5px;">${t(`大体积单步驻留 (&ge;2.5K tokens, ${esc(diag.oversizedSteps.length)})`, `Oversized Steps (&ge;2.5K tokens, ${esc(diag.oversizedSteps.length)})`)}</div>
      ${diag.oversizedSteps.length > 0 ? renderStepListHtml(diag.oversizedSteps) : `<div class="empty" style="padding:6px 0;">${t("无超大单步驻留", "No oversized steps")}</div>`}

      <div class="micro-k" style="margin:8px 0 5px;">${t("本会话缓存中断归因", "Session Cache Break Causes")}</div>
      <div class="micro-grid">
        <div class="micro-box"><div class="micro-k">${t("模型切换", "Model Switch")}</div><div class="micro-v">${esc(brk.modelSwitch)}</div></div>
        <div class="micro-box"><div class="micro-k">${(() => { const ttlLabel = fmtTtlShort(state.session?.thresholds?.ttlSeconds || 300); return t(`${ttlLabel} TTL 过期`, `${ttlLabel} TTL Expired`); })()}</div><div class="micro-v">${esc(brk.ttlExpired)}</div></div>
        <div class="micro-box"><div class="micro-k">${t("前缀失效", "Prefix Reset")}</div><div class="micro-v">${esc(brk.prefixInvalidated)}</div></div>
      </div>
    `;

    const normalHandoffs = state.session?.summary?.normalHandoffCount ?? state.session?.summary?.orchestratorHandoffCount ?? 0;
    const brokenHandoffs = state.session?.summary?.brokenHandoffCount || 0;
    if (normalHandoffs > 0 || brokenHandoffs > 0) body.insertAdjacentHTML("afterbegin", `<div class="track-note">${t(`正常 Plan ↔ Exec 接力 ${normalHandoffs} 次（非缓存中断）`, `${normalHandoffs} normal Plan ↔ Exec handoffs (not cache breaks)`)}${brokenHandoffs > 0 ? t(`（另有 ${brokenHandoffs} 次交接断档已计入中断）`, ` (${brokenHandoffs} broken handoffs counted as breaks)`) : ""}</div>`);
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
        <div class="micro-box"><div class="micro-k">${t("信号履约", "Signal Ack")}</div><div class="micro-v">${esc(sig.totalSignalsAcked || 0)} / ${esc(sig.totalSignalsSent || 0)}</div></div>
        <div class="micro-box"><div class="micro-k">${t("上次锚点", "Last Anchor")}</div><div class="micro-v">${esc(fmtK(sig.lastAnchorVarTokens || 0))}</div></div>
        <div class="micro-box"><div class="micro-k">${t("状态", "State")}</div><div class="micro-v" style="color:${sig.acknowledged === false ? "var(--nc-amber)" : "var(--nc-green)"}">${sig.acknowledged === false ? t("冷却待响应", "Pending Ack") : t("已对齐", "Synced")}</div></div>
      </div>
    `;
    const cpHtml = cp
      ? `
          <div class="step-item" data-nooa-cp="1">
            <div class="step-head"><strong>Checkpoint #${esc(cp.id)} (${t("LSM 合成", "LSM Merged")})</strong><span class="mono">${esc(cp.createdAt)}</span></div>
            <div class="step-sub"><span class="step-snippet">${esc(cp.goal)}</span><span class="step-open-hint">${t("查看原文", "View raw")}</span></div>
          </div>
        `
      : `<div class="empty">${t("暂无 Checkpoint", "No checkpoints yet")}</div>`;
    const archHtml = nooaArchives.length > 0
      ? nooaArchives.map((a, idx) => `
          <div class="step-item" data-nooa-arch="${idx}">
            <div class="step-head">
              <span class="step-label"><strong>[${esc(a.tag)}]</strong> ${esc(a.scope)}</span>
              <span class="mono">${esc(a.createdAt.slice(11, 19))}</span>
            </div>
            <div class="step-sub"><span class="step-snippet">${esc(a.summary)}</span><span class="step-open-hint">${t("查看原文", "View raw")}</span></div>
          </div>
        `).join("")
      : `<div class="empty">${t("暂无 NOOA 里程碑归档", "No milestone archives yet")}</div>`;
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
    if (!state.topPageData || state.topPageData.turnIndex !== turn.turnIndex || (state.topPageData.q || "") !== (state.topQuery || "")) {
      body.innerHTML = `<div class="empty">${t("分页加载中...", "Loading items...")}</div>`;
      fetchTopPage();
      return;
    }
    const d = state.topPageData;
    body.innerHTML = `
      <div class="drill-bar">
        <span class="drill-title">${t("全请求步骤排行", "All Steps Ranking")} (${esc(d.totalItems)})</span>
        <button id="top-sort-btn">${state.topSort === "step" ? t("按时间", "By Time") : t("按占用", "By Size")}</button>
      </div>
      ${renderSearchBarHtml(state.topQuery, t("搜索步骤工具名、文件名或内容...", "Search tool, file, or content..."))}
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
      ${req.deltaBaselineTurnIndex != null && req.deltaBaselineTurnIndex !== turn.turnIndex - 1 ? `<div class="track-note">${t("同轨增量基线", "Same-track delta baseline")}: Turn #${esc(req.deltaBaselineTurnIndex)}${t("（非上一全局轮次）", " (not the previous global turn)")}</div>` : ""}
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
