function renderRequestPanel(restoreSearchFocus = false) {
  const req = state.request;
  const body = document.getElementById("req-body");

  const reqTitleEl = document.getElementById("req-card-title");

  if (!req || !req.found || !req.turn) {
    if (reqTitleEl) reqTitleEl.textContent = t("轮次 -", "Turn -");
    mount(body, h("div", { class: "empty" }, t("暂无模型请求记录", "No model requests yet")));
    syncAllCardStates();
    return;
  }

  const turn = req.turn;
  const turnTime = fmtTimeHHMM(turn.createdAt);
  const timeSuffix = turnTime ? ` · ${turnTime}` : "";

  if (reqTitleEl) {
    const titleChildren = [`${t("轮次", "Turn")} #${turn.turnIndex}${timeSuffix}`];
    if (state.session?.summary?.sessionMode && state.session.summary.sessionMode !== "single") {
      const roleCls = turn.role === "planner" ? "plan" : turn.role === "executor" ? "exec" : "single";
      const roleLbl = roleName(turn.role);
      const trLbl = localizeTransition(turn.transition);
      titleChildren.push(
        " ",
        h("span", { class: `role-badge role-${roleCls}`, title: turn.model || "" }, `[${roleLbl}] ${shortModelName(turn.model)}`)
      );
      if (trLbl) {
        titleChildren.push(" ", h("span", { class: "switch-badge", title: trLbl }, trLbl));
      }
    }
    mount(reqTitleEl, titleChildren);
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
    const win = req.window || {};
    const maxTokens = Math.max(1, Number(win.maxTokens) || Number(state.session?.thresholds?.modelWindowTokens) || 500000);
    const activeTokens = Number(turn.activeTokens) || 0;
    const remainingTokens = win.remainingTokens !== undefined ? Math.max(0, Number(win.remainingTokens) || 0) : Math.max(0, maxTokens - activeTokens);
    const usedPct = win.usedPct !== undefined ? Number(win.usedPct) : Math.round((activeTokens / maxTokens) * 1000) / 10;
    const remainingPct = win.remainingPct !== undefined ? Number(win.remainingPct) : Math.round((remainingTokens / maxTokens) * 1000) / 10;
    const isOverflow = win.isOverflow !== undefined ? Boolean(win.isOverflow) : activeTokens > maxTokens;
    const scaleTotal = isOverflow ? Math.max(1, activeTokens) : maxTokens;
    const cellUnitTokens = Math.round(scaleTotal / 100);
    const freeLbl = t("剩余可用空间", "Free Space");
    const segWinPct = (s) => s.windowSharePct ?? (Math.round(((Number(s.tokens) || 0) / maxTokens) * 1000) / 10);

    const segBarNodes = req.segments.map((s) => {
      const lbl = segLabel(s);
      const winPct = segWinPct(s);
      const barW = scaleTotal > 0 ? ((s.tokens / scaleTotal) * 100).toFixed(3) : "0";
      return h("div", {
        "data-category": s.key,
        "data-title": lbl,
        style: `width:${barW}%;background:${s.color};cursor:pointer`,
        title: `${lbl}: ${s.tokens.toLocaleString()} (${t(`占上限 ${winPct}% · 占当前 ${s.sharePct}%`, `${winPct}% of max · ${s.sharePct}% of active`)})`
      });
    });
    if (remainingTokens > 0) {
      segBarNodes.push(h("div", {
        class: "stacked-bar-free",
        "data-category": "free_space",
        style: "flex:1;background:var(--nc-dm-empty);cursor:default",
        title: `${freeLbl}: ${remainingTokens.toLocaleString()} (${remainingPct}%)`
      }));
    }

    const capHeaderNode = h(
      "div",
      { class: "compose-cap-row" },
      h(
        "span",
        null,
        `${t("已用", "Used")} `,
        h("strong", { class: `mono${isOverflow ? " compose-overflow" : ""}` }, fmtK(activeTokens)),
        " / ",
        h(
          "button",
          {
            type: "button",
            class: "compose-max-btn mono",
            id: "compose-max-btn",
            title: t("点击在设置中调整上下文窗口上限", "Click to adjust Max Token window in Settings")
          },
          fmtK(maxTokens)
        ),
        " ",
        h("span", { class: `mono${isOverflow ? " compose-overflow" : ""}` }, `(${usedPct}%${isOverflow ? ` · ${t("超上限", "Over Max")}` : ""})`)
      ),
      h(
        "span",
        null,
        isOverflow
          ? h("span", { class: "mono", style: "color:var(--nc-amber)" }, t(`按当前缩放 · 1格≈${fmtK(cellUnitTokens)}`, `Scaled to active · ~${fmtK(cellUnitTokens)}/cell`))
          : [
            `${t("剩余", "Free")} `,
            h("span", { class: "mono" }, `${fmtK(remainingTokens)} (${remainingPct}%)`),
            " · ",
            h("span", { class: "mono" }, t(`1格≈${fmtK(cellUnitTokens)}`, `~${fmtK(cellUnitTokens)}/cell`))
          ]
      )
    );

    const dotMatrixNode = buildDotMatrixNode(req.segments, { maxTokens, usedTokens: activeTokens, remainingTokens, usedPct, remainingPct, isOverflow });

    const isDrilling = Boolean(state.drillFilter && state.drillPageData);
    let belowNode = null;
    if (isDrilling) {
      const d = state.drillPageData;
      belowNode = h(
        "div",
        { class: "drill-section" },
        h(
          "div",
          { class: "drill-bar" },
          h("button", { id: "drill-back-btn" }, t("← 返回", "← Back")),
          h("span", { class: "drill-title", title: state.drillFilter.title }, `${state.drillFilter.title} (${fmtK(d.totalTokensInFilter)})`),
          h("button", { id: "drill-sort-btn" }, state.drillFilter.sort === "step" ? t("按时间", "By Time") : t("按占用", "By Size"))
        ),
        renderSearchBarNode(state.drillFilter.searchQuery, t("筛选文件路径、工具名或原文关键词...", "Filter path, tool name, or content...")),
        renderStepListNodes(d.items),
        renderPagerNode(d.page, d.totalPages, d.totalItems)
      );
    } else {
      const catRows = [
        ...req.segments.map((s) => {
          const lbl = segLabel(s);
          const winPct = segWinPct(s);
          return h(
            "div",
            {
              class: "cat-row",
              "data-category": s.key,
              "data-title": lbl,
              title: t(`占窗口上限 ${winPct}% · 占当前请求 ${s.sharePct}%`, `${winPct}% of max window · ${s.sharePct}% of active request`)
            },
            h("span", null, h("i", { class: "dot", style: `background:${s.color}` }), ` ${lbl}`),
            h("span", { class: "mono" }, `${fmtK(s.tokens)} (${winPct}%) · ${s.itemCount}${t("项", "")} ›`)
          );
        }),
        h(
          "div",
          { class: "cat-row cat-row-free", "data-category": "free_space" },
          h("span", null, h("i", { class: "dot dot-free" }), ` ${freeLbl}`),
          isOverflow
            ? h("span", { class: "mono compose-overflow" }, t(`超上限 +${fmtK(activeTokens - maxTokens)}`, `Over +${fmtK(activeTokens - maxTokens)}`))
            : h("span", { class: "mono" }, `${fmtK(remainingTokens)} (${remainingPct}%)`)
        )
      ];

      const maxTool = req.toolBreakdown[0]?.tokens || 1;
      const toolRows = req.toolBreakdown.length > 0
        ? req.toolBreakdown.slice(0, 6).map((tb) => {
            const w = Math.max(4, Math.round((tb.tokens / maxTool) * 100));
            return h(
              "div",
              { class: "tool-item", "data-tool": tb.toolName },
              h(
                "div",
                { class: "tool-top" },
                h("span", { class: "tool-name", title: tb.toolName }, tb.toolName),
                h("span", { class: "mono" }, `${fmtK(tb.tokens)} (${tb.shareOfRequestPct}%) · ${tb.callCount}${t("次", "x")}`)
              ),
              h("div", { class: "tool-track" }, h("div", { class: "tool-fill", style: `width:${w}%` }))
            );
          })
        : [h("div", { class: "empty" }, t("无工具输出", "No tool outputs"))];

      belowNode = h(
        "div",
        { class: "turn-split" },
        h("div", { class: "cat-list" }, catRows),
        h("div", { class: "tool-list" }, toolRows)
      );
    }

    mount(
      body,
      capHeaderNode,
      h("div", { class: "stacked-bar" }, segBarNodes),
      dotMatrixNode,
      belowNode
    );

    const maxBtn = body.querySelector("#compose-max-btn");
    if (maxBtn && typeof openSettingsModal === "function") {
      maxBtn.addEventListener("click", () => openSettingsModal());
    }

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
      if (catKey === "free_space" && dmTooltip && dmWrap && anchorEl) {
        mount(
          dmTooltip,
          h("div", { class: "dm-tooltip-head" }, h("i", { class: "dot dot-free" }), h("span", null, freeLbl)),
          h("div", { class: "dm-tooltip-sub" }, `${fmtK(remainingTokens)} (${remainingPct}%) · ${t(`1格≈${fmtK(cellUnitTokens)}`, `~${fmtK(cellUnitTokens)}/cell`)}`)
        );
        dmTooltip.classList.remove("hidden");
      } else if (seg && dmTooltip && dmWrap && anchorEl) {
        const winPct = segWinPct(seg);
        mount(
          dmTooltip,
          h("div", { class: "dm-tooltip-head" }, h("i", { class: "dot", style: `background:${seg.color}` }), h("span", null, segLabel(seg))),
          h("div", { class: "dm-tooltip-sub" }, `${fmtK(seg.tokens)} (${winPct}% ${t("上限", "max")} · ${seg.sharePct}% ${t("当前", "used")}) · ${seg.itemCount}${t("项 · 点击下钻", " items · click to inspect")}`)
        );
        dmTooltip.classList.remove("hidden");
      } else if (dmTooltip) {
        dmTooltip.classList.add("hidden");
      }

      if (dmTooltip && !dmTooltip.classList.contains("hidden") && dmWrap && anchorEl) {
        const wrapRect = dmWrap.getBoundingClientRect();
        const cellRect = anchorEl.getBoundingClientRect();
        const rawLeft = cellRect.left - wrapRect.left + cellRect.width / 2;
        const rawTop = cellRect.top - wrapRect.top;
        const tipW = dmTooltip.offsetWidth || 160;
        const minLeft = Math.min(wrapRect.width / 2, tipW / 2 + 4);
        const maxLeft = Math.max(minLeft, wrapRect.width - tipW / 2 - 4);
        dmTooltip.style.left = `${Math.max(minLeft, Math.min(maxLeft, rawLeft)).toFixed(1)}px`;
        dmTooltip.style.top = `${Math.max(2, rawTop).toFixed(1)}px`;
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
        if (!clickedCat || clickedCat === "free_space") return;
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

    const dupNodes = diag.duplicateReads.length > 0
      ? diag.duplicateReads.map((d, idx) => h(
          "div",
          { class: "step-item", "data-dup-idx": String(idx) },
          h(
            "div",
            { class: "step-head" },
            h("span", { class: "step-label" }, h("strong", null, d.basename), ` · ${t(`读取 ${d.count} 次`, `read ${d.count}x`)}`),
            h("span", { class: "mono", style: "color:var(--nc-amber)" }, `${t("可省", "Save")} ~${fmtK(d.reclaimableTokens)}`)
          ),
          h(
            "div",
            { class: "step-sub" },
            h("span", { class: "step-snippet", title: d.targetPath }, d.targetPath),
            h("span", { class: "step-open-hint", "data-dup-filter": d.basename }, t("筛选全部 ›", "Filter all ›"))
          )
        ))
      : [h("div", { class: "empty", style: "padding:6px 0;" }, t("当前请求窗口无重复文件读取", "No duplicate file reads in this turn"))];

    const normalHandoffs = state.session?.summary?.normalHandoffCount ?? state.session?.summary?.orchestratorHandoffCount ?? 0;
    const brokenHandoffs = state.session?.summary?.brokenHandoffCount || 0;
    const handoffNoteNode = (normalHandoffs > 0 || brokenHandoffs > 0)
      ? h(
        "div",
        { class: "track-note" },
        `${t(`正常规划↔执行交接 ${normalHandoffs} 次（非缓存中断）`, `${normalHandoffs} normal Plan ↔ Exec handoffs (not cache breaks)`)}${brokenHandoffs > 0 ? t(`（另有 ${brokenHandoffs} 次交接断档已计入中断）`, ` (${brokenHandoffs} broken handoffs counted as breaks)`) : ""}`
      )
      : null;

    const ttlLabel = fmtTtlShort(state.session?.thresholds?.ttlSeconds || 300);
    mount(
      body,
      handoffNoteNode,
      h(
        "div",
        { class: "section-head", style: "margin-bottom:8px;padding:6px 8px;border:1px solid var(--nc-border);border-radius:6px;background:var(--nc-surface-2);" },
        h("span", { class: "section-title", style: `color:${statusColor}` }, `${displayStatusLabel} · ${t("可省", "Reclaim")} ~${fmtK(diag.reclaimableTokens)}`),
        h("span", { class: "mono", style: "font-size:10.5px;color:var(--nc-muted)" }, t(`子代理折叠 ${diag.subagentOffloads}次`, `Subagent offloads ${diag.subagentOffloads}x`))
      ),
      h("div", { class: "micro-k", style: "margin-bottom:5px;" }, t(`重复文件读取 (${diag.duplicateReads.length}) · 点击查看最重步原文`, `Duplicate File Reads (${diag.duplicateReads.length}) · click for heaviest`)),
      dupNodes,
      h("div", { class: "micro-k", style: "margin:8px 0 5px;" }, t(`大体积单步驻留（≥2.5K，共 ${diag.oversizedSteps.length} 项）`, `Oversized Steps (≥2.5K tokens, ${diag.oversizedSteps.length})`)),
      diag.oversizedSteps.length > 0
        ? renderStepListNodes(diag.oversizedSteps)
        : h("div", { class: "empty", style: "padding:6px 0;" }, t("无超大单步驻留", "No oversized steps")),
      h("div", { class: "micro-k", style: "margin:8px 0 5px;" }, t("本会话缓存中断归因", "Session Cache Break Causes")),
      h(
        "div",
        { class: "micro-grid" },
        h("div", { class: "micro-box" }, h("div", { class: "micro-k" }, t("模型切换", "Model Switch")), h("div", { class: "micro-v" }, String(brk.modelSwitch))),
        h("div", { class: "micro-box" }, h("div", { class: "micro-k" }, t(`${ttlLabel} 缓存过期`, `${ttlLabel} TTL Expired`)), h("div", { class: "micro-v" }, String(brk.ttlExpired))),
        h("div", { class: "micro-box" }, h("div", { class: "micro-k" }, t("前缀失效", "Prefix Reset")), h("div", { class: "micro-v" }, String(brk.prefixInvalidated)))
      )
    );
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
    const sigNode = h(
      "div",
      { class: "micro-grid", style: "margin-bottom:8px;" },
      h("div", { class: "micro-box" }, h("div", { class: "micro-k" }, t("信号履约", "Signal Ack")), h("div", { class: "micro-v" }, `${sig.totalSignalsAcked || 0} / ${sig.totalSignalsSent || 0}`)),
      h("div", { class: "micro-box" }, h("div", { class: "micro-k" }, t("上次锚点", "Last Anchor")), h("div", { class: "micro-v" }, fmtK(sig.lastAnchorVarTokens || 0))),
      h(
        "div",
        { class: "micro-box" },
        h("div", { class: "micro-k" }, t("状态", "State")),
        h("div", { class: "micro-v", style: `color:${sig.acknowledged === false ? "var(--nc-amber)" : "var(--nc-green)"}` }, sig.acknowledged === false ? t("冷却待响应", "Pending Ack") : t("已对齐", "Synced"))
      )
    );
    const cpNode = cp
      ? h(
        "div",
        { class: "step-item", "data-nooa-cp": "1" },
        h(
          "div",
          { class: "step-head" },
          h("strong", null, `${t("检查点", "Checkpoint")} #${cp.id}（${t("已合并归档", "LSM Merged")}）`),
          h("span", { class: "mono" }, cp.createdAt)
        ),
        h(
          "div",
          { class: "step-sub" },
          h("span", { class: "step-snippet" }, cp.goal),
          h("span", { class: "step-open-hint" }, t("查看原文", "View raw"))
        )
      )
      : h("div", { class: "empty" }, t("暂无检查点", "No checkpoints yet"));
    const archNodes = nooaArchives.length > 0
      ? nooaArchives.map((a, idx) => h(
          "div",
          { class: "step-item", "data-nooa-arch": String(idx) },
          h(
            "div",
            { class: "step-head" },
            h("span", { class: "step-label" }, h("strong", null, `[${a.tag}]`), ` ${a.scope}`),
            h("span", { class: "mono" }, a.createdAt.slice(11, 19))
          ),
          h(
            "div",
            { class: "step-sub" },
            h("span", { class: "step-snippet" }, a.summary),
            h("span", { class: "step-open-hint" }, t("查看原文", "View raw"))
          )
        ))
      : [h("div", { class: "empty" }, t("暂无里程碑归档", "No milestone archives yet"))];
    mount(body, sigNode, cpNode, archNodes);
    const cpEl = body.querySelector("[data-nooa-cp]");
    if (cpEl && cp) {
      cpEl.addEventListener("click", () => {
        openStaticTextModal({
          title: `${t("检查点", "Checkpoint")} #${cp.id}`,
          meta: `${t("创建于", "Created")} ${cp.createdAt}`,
          fullText: formatCheckpointModalText(cp)
        });
      });
    }
    body.querySelectorAll("[data-nooa-arch]").forEach((el) => {
      el.addEventListener("click", () => {
        const a = nooaArchives[Number(el.getAttribute("data-nooa-arch"))];
        if (!a) return;
        openStaticTextModal({
          title: `[${a.tag}] ${a.scope || ""}`,
          meta: `${t("归档于", "Archived")} ${a.createdAt}`,
          fullText: `${a.summary || ""}\n\n${t("[原始指针]", "[Raw Pointers]")}\n${(a.rawPointers || []).join("\n") || t("（无）", "(none)")}`
        });
      });
    });
  } else if (state.activeTab === "top") {
    if (!state.topPageData || state.topPageData.turnIndex !== turn.turnIndex || (state.topPageData.q || "") !== (state.topQuery || "")) {
      mount(body, h("div", { class: "empty" }, t("分页加载中...", "Loading items...")));
      fetchTopPage();
      return;
    }
    const d = state.topPageData;
    mount(
      body,
      h(
        "div",
        { class: "drill-bar" },
        h("span", { class: "drill-title" }, `${t("全请求步骤排行", "All Steps Ranking")} (${d.totalItems})`),
        h("button", { id: "top-sort-btn" }, state.topSort === "step" ? t("按时间", "By Time") : t("按占用", "By Size"))
      ),
      renderSearchBarNode(state.topQuery, t("搜索步骤工具名、文件名或内容...", "Search tool, file, or content...")),
      renderStepListNodes(d.items),
      renderPagerNode(d.page, d.totalPages, d.totalItems)
    );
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
    mount(
      body,
      req.deltaBaselineTurnIndex != null && req.deltaBaselineTurnIndex !== turn.turnIndex - 1
        ? h("div", { class: "track-note" }, `${t("同轨增量基线：轮次", "Same-track delta baseline: Turn")} #${req.deltaBaselineTurnIndex}${t("（非上一全局轮次）", " (not the previous global turn)")}`)
        : null,
      renderStepListNodes(slice),
      totalItems > pageSize ? renderPagerNode(state.deltaPage, totalPages, totalItems) : null
    );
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
