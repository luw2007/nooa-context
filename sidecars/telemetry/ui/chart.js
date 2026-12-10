let _chartResizeObserver = null;
let _chartResizeRaf = 0;
let _lastChartWrapWidth = 0;

function renderChart() {
  const wrap = document.getElementById("chart-wrap");
  if (!wrap) return;
  if (!_chartResizeObserver && typeof ResizeObserver !== "undefined") {
    _chartResizeObserver = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width || 0);
      if (w > 0 && Math.abs(w - _lastChartWrapWidth) >= 24 && state.session?.turns?.length) {
        if (_chartResizeRaf) cancelAnimationFrame(_chartResizeRaf);
        _chartResizeRaf = requestAnimationFrame(() => {
          _chartResizeRaf = 0;
          renderChart();
        });
      }
    });
    _chartResizeObserver.observe(wrap);
  }
  const mode = state.session?.summary?.sessionMode || "single";
  const multi = mode !== "single";
  const activeFilter = mode === "orchestrator" && (state.chartTrackFilter === "planner" || state.chartTrackFilter === "executor")
    ? state.chartTrackFilter
    : null;
  const trackBar = document.getElementById("chart-track-bar");
  if (trackBar) {
    trackBar.classList.toggle("hidden", mode !== "orchestrator");
    if (mode === "orchestrator") {
      const tracks = state.session?.summary?.tracks || [];
      mount(
        trackBar,
        [
          ["planner", roleName("planner"), "plan", "var(--nc-cyan)"],
          ["executor", roleName("executor"), "exec", "var(--nc-purple)"]
        ].map(([role, label, cls, dotColor]) => {
          const track = tracks.find((item) => item.role === role);
          const timer = trackTimer(track);
          const isActive = activeFilter === role;
          const isDimmed = Boolean(activeFilter && activeFilter !== role);
          const hitText = track?.lastHitPct != null ? `${track.lastHitPct}%` : "--";
          const tip = track
            ? `${label} · ${track.model || t("未知模型", "unknown")} · ${fmtK(track.activeTokens)} · ${t("最新", "Last")} ${track.lastHitPct ?? "--"}% / ${t("稳态", "Warm")} ${track.warmHitPct ?? "--"}% · ${timer.label}（${t("点击筛选，再次点击恢复混合", "Click to filter, click again for mixed")}）`
            : label;
          return h(
            "button",
            {
              type: "button",
              "data-track": role,
              "aria-pressed": String(isActive),
              class: `track-tag track-tag-${cls}${isActive ? " active" : ""}${isDimmed ? " dimmed" : ""}`,
              title: tip
            },
            h("i", { class: "dot", style: `background:${dotColor}` }),
            h("span", null, label),
            h("span", { class: "mono track-tag-pct" }, hitText)
          );
        })
      );
      trackBar.querySelectorAll("[data-track]").forEach((btn) => btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const role = btn.dataset.track;
        state.chartTrackFilter = state.chartTrackFilter === role ? null : role;
        renderChart();
      }));
    } else {
      mount(trackBar);
    }
  }
  const allTurns = state.session?.turns || [];
  const thresholds = state.session?.thresholds || { envelopeTokens: 350000, ttftCliff: 150000, cacheHitWatermarkPct: 90 };
  if (allTurns.length === 0) {
    mount(wrap, h("div", { class: "empty" }, t("当前会话暂无模型请求记录", "No model requests in this session yet")));
    return;
  }

  let turns = allTurns;
  if (state.chartRange) {
    const filtered = allTurns.filter(
      (item) => item.turnIndex >= state.chartRange.startTurn && item.turnIndex <= state.chartRange.endTurn
    );
    if (filtered.length >= 2) {
      turns = filtered;
    } else {
      state.chartRange = null;
    }
  }

  if (activeFilter) turns = turns.filter((item) => item.role === activeFilter);
  const makeRangeBarNode = (spanText = "") => state.chartRange
    ? h(
      "div",
      { class: "chart-range-bar" },
      h("span", { class: "mono" }, `${t("区间", "Range")}: #${state.chartRange.startTurn}–#${state.chartRange.endTurn} (${turns.length}${t("轮", "t")}${spanText ? ` · ${spanText}` : ""})`),
      h("button", { type: "button", id: "chart-range-reset-btn" }, t("重置区间", "Reset"))
    )
    : null;
  if (!turns.length) {
    mount(wrap, makeRangeBarNode(), h("div", { class: "empty" }, t("此轨道暂无请求", "No requests in this track")));
    wrap.querySelector("#chart-range-reset-btn")?.addEventListener("click", () => {
      state.chartRange = null;
      renderChart();
    });
    return;
  }

  const f = state.chartFilters || {};
  const showCached = f.cached !== false;
  const showMiss = f.miss !== false;
  const showHit = f.hit !== false;
  const showBreak = f.break !== false;
  const showCompact = f.compact !== false;
  const showActiveLine = showCached || showMiss;

  const measuredW = Math.round(wrap.clientWidth || 0);
  if (measuredW > 0) _lastChartWrapWidth = measuredW;
  const W = Math.max(360, Math.min(760, measuredW || 380));
  const H = 160, padL = 36, padR = 32, padT = 10, padB = 18;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const envTok = Number(thresholds.envelopeTokens) || 0;
  const ttftCliff = Number(thresholds.ttftCliff) || 150000;
  const hitWatermark = Math.max(1, Math.min(100, Number(thresholds.cacheHitWatermarkPct) || 90));
  const maxActive = Math.max(0, ...turns.map((item) => item.activeTokens));
  const peak = state.chartRange
    ? Math.max(1000, maxActive * 1.12)
    : (activeFilter
        ? Math.max(1000, maxActive)
        : (envTok > 0 ? Math.max(envTok, maxActive) : Math.max(ttftCliff * 1.08, maxActive)));
  const scale = buildTimelineScale(turns, padL, plotW);
  const xFor = scale.xFor;
  const yTok = (v) => padT + plotH - (Math.max(0, v) / peak) * plotH;
  const yPct = (p) => padT + plotH - (Math.max(0, Math.min(100, p)) / 100) * plotH;
  const rangeBarNode = makeRangeBarNode(scale.isTimeLinear ? fmtGapDuration(scale.spanMs) : "");

  const pal = chartPalette();

  const classifyTurnDrop = (item, i) => {
    const isZeroDrop = Boolean(!item.isCompactionDrop && item.isCacheBreak && item.hitPct <= 0);
    const isWatermarkDrop = Boolean(!item.isCompactionDrop && !isZeroDrop && (
      item.isCacheBreak || (!item.isTrackFirstTurn && item.hitPct < hitWatermark &&
        (item.prefixRetentionPct == null || item.prefixRetentionPct < hitWatermark))
    ));
    return { isZeroDrop, isWatermarkDrop };
  };

  const yWmNum = yPct(hitWatermark);
  const wmLabelY = yWmNum > padT + 13 ? (yWmNum - 2.5).toFixed(1) : (yWmNum + 9).toFixed(1);
  const hitWatermarkNodes = showHit
    ? [
      svgEl("line", { x1: padL, y1: yWmNum.toFixed(1), x2: W - padR, y2: yWmNum.toFixed(1), stroke: pal.amber, "stroke-dasharray": "4 3", "stroke-opacity": "0.72" }),
      svgEl("text", { x: W - padR - 3, y: wmLabelY, fill: pal.amber, "font-size": "8", "text-anchor": "end" }, `${hitWatermark}%`)
    ]
    : [];

  const refSpecs = [];
  if (envTok <= 0 || Math.abs(envTok - ttftCliff) >= 1000) {
    refSpecs.push({ val: ttftCliff, label: fmtK(ttftCliff), color: pal.cyan });
  }
  if (envTok > 0) {
    refSpecs.push({ val: envTok, label: fmtK(envTok), color: pal.red });
  }
  const peakIsEnvelope = !state.chartRange && !activeFilter && envTok > 0 && peak === envTok;
  const refLines = refSpecs.filter((r) => r.val <= peak).flatMap((r) => {
    const yNum = yTok(r.val);
    const y = yNum.toFixed(1);
    const nodes = [
      svgEl("line", { x1: padL, y1: y, x2: W - padR, y2: y, stroke: r.color, "stroke-dasharray": "3 3", "stroke-opacity": "0.55" })
    ];
    if (yNum - padT >= 11) {
      nodes.push(svgEl("text", { x: padL - 3, y: yNum + 3, fill: r.color, "font-size": "8.5", "text-anchor": "end" }, r.label));
    }
    return nodes;
  });

  const tickSpecs = buildTimelineTicks(turns, scale, padL, plotW);
  const xGridLines = tickSpecs.filter((tk) => tk.showGrid).map((tk) =>
    svgEl("line", {
      class: "chart-time-grid",
      x1: tk.x.toFixed(1),
      y1: padT,
      x2: tk.x.toFixed(1),
      y2: padT + plotH,
      stroke: pal.axis,
      "stroke-opacity": "0.28",
      "stroke-dasharray": "2 3",
      "pointer-events": "none"
    })
  );
  const xTicks = tickSpecs.flatMap((tk) => {
    const x = tk.x.toFixed(1);
    return [
      svgEl("line", { x1: x, y1: padT + plotH, x2: x, y2: padT + plotH + 3, stroke: pal.axis }),
      svgEl("text", { x, y: padT + plotH + 12, fill: pal.muted, "font-size": "8.5", "text-anchor": tk.anchor }, tk.label)
    ];
  });

  const { isIdleGap, gaps: idleGaps } = buildIdleGapInfo(turns, scale, thresholds.ttlSeconds);
  const idleGapNodes = idleGaps.flatMap((g) => {
    const gapW = g.x2 - g.x1;
    const nodes = [
      svgEl("rect", {
        class: "chart-idle-gap",
        x: g.x1.toFixed(1),
        y: padT,
        width: gapW.toFixed(1),
        height: plotH,
        fill: pal.axis,
        "fill-opacity": "0.14",
        "pointer-events": "none"
      })
    ];
    if (gapW >= 36) {
      nodes.push(
        svgEl(
          "text",
          {
            class: "chart-idle-gap-label",
            x: ((g.x1 + g.x2) / 2).toFixed(1),
            y: (padT + plotH - 5).toFixed(1),
            fill: pal.muted,
            "fill-opacity": "0.85",
            "font-size": "8",
            "text-anchor": "middle",
            "pointer-events": "none"
          },
          fmtGapDuration(g.dtMs)
        )
      );
    }
    return nodes;
  });

  const roleColorFor = (role) => role === "planner" ? pal.cyan : (role === "executor" ? pal.purple : pal.muted);
  const dots = turns.flatMap((item, i) => {
    const { isZeroDrop, isWatermarkDrop } = classifyTurnDrop(item, i);
    const isRedBreak = Boolean(showBreak && isZeroDrop);
    const isYellowDrop = Boolean(showBreak && isWatermarkDrop);
    const isCompact = Boolean(!isRedBreak && !isYellowDrop && item.isCompactionDrop && showCompact);
    if (!showActiveLine && !isRedBreak && !isYellowDrop && !isCompact) return [];
    const x = xFor(i).toFixed(1), y = yTok(item.activeTokens).toFixed(1);
    const isSel = item.turnIndex === state.selectedTurn;
    const normalFill = mode === "orchestrator" ? roleColorFor(item.role) : pal.normalDot;
    const fill = isRedBreak ? pal.red : (isYellowDrop ? pal.amber : (isCompact ? pal.purple : normalFill));
    const dotNodes = [];
    if (isSel) dotNodes.push(svgEl("circle", { cx: x, cy: y, r: "6", fill: "none", stroke: pal.cyan, "stroke-width": "1.8" }));
    dotNodes.push(svgEl("circle", {
      class: "turn-dot",
      "data-idx": String(i),
      "data-turn": String(item.turnIndex),
      cx: x,
      cy: y,
      r: isSel ? "3.8" : "2.5",
      fill
    }));
    return dotNodes;
  });

  const dataPlot = multi
    ? buildMultiTrackPlot(turns, { mode, activeFilter, xFor, yTok, yPct, padT, plotH, W, padL, padR, pal, showCached, showMiss, showHit, showActiveLine, hitWatermark, roleColorFor, isIdleGap })
    : buildSingleTrackPlot(turns, { xFor, yTok, yPct, padT, plotH, pal, showCached, showMiss, showHit, showActiveLine, hitWatermark, isIdleGap });

  mount(
    wrap,
    rangeBarNode,
    svgEl(
      "svg",
      { class: "chart", id: "session-trend-svg", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "xMidYMid meet" },
      idleGapNodes,
      xGridLines,
      svgEl("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: pal.axis }),
      svgEl("line", { x1: padL, y1: padT + plotH, x2: W - padR, y2: padT + plotH, stroke: pal.axis }),
      xTicks,
      svgEl("text", { x: padL - 3, y: padT + 7, fill: peakIsEnvelope ? pal.red : pal.muted, "font-size": "8.5", "text-anchor": "end" }, fmtK(Math.round(peak))),
      svgEl("text", { x: padL - 3, y: padT + plotH, fill: pal.muted, "font-size": "8.5", "text-anchor": "end" }, "0"),
      svgEl("text", { x: W - padR + 3, y: padT + 7, fill: pal.cyan, "fill-opacity": showHit ? "1" : "0.35", "font-size": "8.5" }, "100%"),
      svgEl("text", { x: W - padR + 3, y: padT + plotH, fill: pal.cyan, "fill-opacity": showHit ? "1" : "0.35", "font-size": "8.5" }, "0%"),
      refLines,
      hitWatermarkNodes,
      dataPlot,
      svgEl("line", { id: "chart-hover-line", class: "chart-hover-line", x1: "0", y1: padT, x2: "0", y2: padT + plotH, stroke: pal.cyan, "stroke-opacity": "0" }),
      svgEl("circle", { id: "chart-hover-ring", class: "chart-hover-ring", cx: "0", cy: "0", r: "5.5", fill: "none", stroke: pal.cyan, "stroke-width": "1.5", "stroke-opacity": "0" }),
      dots,
      svgEl("rect", { id: "chart-brush-rect", class: "chart-brush-rect hidden", x: "0", y: padT, width: "0", height: plotH })
    ),
    h("div", { id: "chart-tooltip", class: "chart-tooltip" })
  );

  let suppressDotClick = false;
  wrap.querySelectorAll(".turn-dot").forEach((el) => {
    el.addEventListener("click", () => {
      if (suppressDotClick) return;
      selectTurn(Number(el.getAttribute("data-turn")));
    });
  });

  const resetBtn = document.getElementById("chart-range-reset-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      state.chartRange = null;
      renderChart();
    });
  }

  const svg = document.getElementById("session-trend-svg");
  const brushRect = document.getElementById("chart-brush-rect");
  const tooltipEl = document.getElementById("chart-tooltip");
  const hoverLine = document.getElementById("chart-hover-line");
  const hoverRing = document.getElementById("chart-hover-ring");
  if (svg && brushRect) {
    const toSvgPos = (clientX, clientY) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: padL, y: padT + plotH / 2 };
      const rawX = ((clientX - rect.left) / rect.width) * W;
      const rawY = ((clientY - rect.top) / rect.height) * H;
      return {
        x: Math.max(padL, Math.min(W - padR, rawX)),
        y: Math.max(padT, Math.min(padT + plotH, rawY))
      };
    };

    const findNearestTurn = (svgX, svgY) => {
      let bestIdx = 0;
      let bestDistX = Infinity;
      let bestDistY = Infinity;
      for (let i = 0; i < turns.length; i++) {
        const dx = Math.abs(xFor(i) - svgX);
        const dy = Math.abs(yTok(turns[i].activeTokens) - svgY);
        if (dx < bestDistX - 0.5 || (Math.abs(dx - bestDistX) <= 0.5 && dy < bestDistY)) {
          bestDistX = dx;
          bestDistY = dy;
          bestIdx = i;
        }
      }
      return { idx: bestIdx, distX: bestDistX };
    };

    const hideHover = () => {
      if (tooltipEl) tooltipEl.classList.remove("visible");
      if (hoverLine) hoverLine.setAttribute("stroke-opacity", "0");
      if (hoverRing) hoverRing.setAttribute("stroke-opacity", "0");
      wrap.querySelectorAll(".turn-dot.is-hovered").forEach((d) => d.classList.remove("is-hovered"));
    };

    const showHoverAt = (svgX, svgY) => {
      const { idx: bestIdx } = findNearestTurn(svgX, svgY);
      const item = turns[bestIdx];
      const tx = xFor(bestIdx);
      const ty = yTok(item.activeTokens);
      const { isZeroDrop, isWatermarkDrop } = classifyTurnDrop(item, bestIdx);
      const isRedBreak = Boolean(showBreak && isZeroDrop);
      const isYellowDrop = Boolean(showBreak && isWatermarkDrop);
      const isCompact = Boolean(!isRedBreak && !isYellowDrop && item.isCompactionDrop && showCompact);
      const dotColor = isRedBreak ? pal.red : (isYellowDrop ? pal.amber : (isCompact ? pal.purple : pal.cyan));

      if (hoverLine) {
        hoverLine.setAttribute("x1", tx.toFixed(1));
        hoverLine.setAttribute("x2", tx.toFixed(1));
        hoverLine.setAttribute("stroke-opacity", "0.42");
      }
      if (hoverRing) {
        hoverRing.setAttribute("cx", tx.toFixed(1));
        hoverRing.setAttribute("cy", ty.toFixed(1));
        hoverRing.setAttribute("stroke", dotColor);
        hoverRing.setAttribute("stroke-opacity", "0.9");
      }
      wrap.querySelectorAll(".turn-dot.is-hovered").forEach((d) => d.classList.remove("is-hovered"));
      const activeDot = wrap.querySelector(`.turn-dot[data-idx="${bestIdx}"]`);
      if (activeDot) activeDot.classList.add("is-hovered");

      if (tooltipEl) {
        const exactTime = fmtDateTimeTooltip(item.createdAt, scale.isMultiDay);
        const prevGapMs = bestIdx > 0 && scale.isTimeLinear
          ? Math.max(0, scale.times[bestIdx] - scale.times[bestIdx - 1])
          : 0;
        const gapText = prevGapMs >= 60000 ? ` · ${t("间隔", "gap")} ${fmtGapDuration(prevGapMs)}` : "";
        const deltaStr = item.deltaTokens >= 0 ? `+${fmtK(item.deltaTokens)}` : `-${fmtK(Math.abs(item.deltaTokens))}`;
        const svgRect = svg.getBoundingClientRect();
        const wrapRect = wrap.getBoundingClientRect();
        const rawLeft = (svgRect.left - wrapRect.left) + (tx / W) * svgRect.width;
        const rawTop = (svgRect.top - wrapRect.top) + (ty / H) * svgRect.height;
        const placeBelow = rawTop < 58;
        const hitSpanColor = hitRateColor(item.hitPct, hitWatermark);
        mount(
          tooltipEl,
          h(
            "div",
            { class: "dm-tooltip-head" },
            h("i", { class: "dot", style: `background:${dotColor}` }),
            h("span", null, `${t("轮次", "Turn")} #${item.turnIndex}${multi ? ` · ${roleName(item.role)}` : ""}`),
            exactTime ? h("span", { class: "mono", style: "color:var(--nc-cyan);margin-left:3px;" }, exactTime) : null
          ),
          h(
            "div",
            { class: "dm-tooltip-sub" },
            `${fmtK(item.activeTokens)} · `,
            h(
              "span",
              { style: `color:${hitSpanColor};font-weight:600;` },
              `${t("命中", "Hit")} ${item.hitPct}%${multi && item.prefixRetentionPct != null ? ` (${t("前缀", "Prefix")} ${item.prefixRetentionPct}%)` : ""}`
            ),
            ` · ${t("增量", "Δ")} ${deltaStr} · ${t("输出", "Out")} ${fmtK(item.outputTokens)}`
          ),
          h(
            "div",
            { class: "dm-tooltip-sub", style: "color:var(--nc-text);opacity:0.82;" },
            `${item.model || t("未知模型", "unknown")}${multi && item.transition ? ` · ${localizeTransition(item.transition)}` : ""}${gapText}`
          )
        );
        const tipHalf = Math.min(wrapRect.width / 2, Math.ceil((tooltipEl.offsetWidth || 156) / 2) + 4);
        const clampedLeft = Math.max(tipHalf, Math.min(wrapRect.width - tipHalf, rawLeft));
        tooltipEl.style.left = `${clampedLeft.toFixed(1)}px`;
        tooltipEl.style.top = `${rawTop.toFixed(1)}px`;
        tooltipEl.classList.toggle("below", placeBelow);
        tooltipEl.classList.add("visible");
      }
    };

    let isDraggingNow = false;
    svg.addEventListener("pointermove", (e) => {
      if (isDraggingNow) return;
      const pos = toSvgPos(e.clientX, e.clientY);
      showHoverAt(pos.x, pos.y);
    });
    svg.addEventListener("pointerleave", () => {
      if (!isDraggingNow) hideHover();
    });

    if (turns.length >= 2) {
      svg.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        const startPos = toSvgPos(e.clientX, e.clientY);
        const startX = startPos.x;
        let curX = startX;
        let dragging = false;

        const onMove = (me) => {
          curX = toSvgPos(me.clientX, me.clientY).x;
          if (!dragging && Math.abs(curX - startX) > 4) {
            dragging = true;
            isDraggingNow = true;
            hideHover();
          }
          if (dragging) {
            const x = Math.min(startX, curX);
            const w = Math.abs(curX - startX);
            brushRect.setAttribute("x", x.toFixed(1));
            brushRect.setAttribute("width", w.toFixed(1));
            brushRect.classList.remove("hidden");
          }
        };

        const onUp = (ue) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          brushRect.classList.add("hidden");
          isDraggingNow = false;
          if (!dragging) {
            if (!e.target.closest(".turn-dot")) {
              const upPos = toSvgPos(ue.clientX, ue.clientY);
              const { idx, distX } = findNearestTurn(upPos.x, upPos.y);
              if (distX <= 10) selectTurn(turns[idx].turnIndex);
            }
            return;
          }
          suppressDotClick = true;
          setTimeout(() => { suppressDotClick = false; }, 0);
          const minX = Math.min(startX, curX);
          const maxX = Math.max(startX, curX);
          const selected = turns.filter((_, i) => {
            const tx = xFor(i);
            return tx >= minX - 2 && tx <= maxX + 2;
          });
          if (selected.length >= 2) {
            state.chartRange = {
              startTurn: selected[0].turnIndex,
              endTurn: selected[selected.length - 1].turnIndex
            };
            renderChart();
          }
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      });

      svg.addEventListener("dblclick", () => {
        if (state.chartRange) {
          state.chartRange = null;
          renderChart();
        }
      });
    }
  }
}

function buildDotMatrixNode(segments, windowInfo = null) {
  const TOTAL_CELLS = 100;
  const activeTokens = segments.reduce((acc, s) => acc + Math.max(0, Number(s.tokens) || 0), 0);
  const maxTokens = Math.max(
    1,
    Number(windowInfo?.maxTokens) || Number(state.session?.thresholds?.modelWindowTokens) || 500000
  );
  const isOverflow = activeTokens > maxTokens;
  const remainingTokens = Math.max(0, maxTokens - activeTokens);
  const remainingPct = Math.round((remainingTokens / maxTokens) * 1000) / 10;

  let occupiedCells = 0;
  if (activeTokens > 0) {
    occupiedCells = isOverflow
      ? TOTAL_CELLS
      : Math.min(TOTAL_CELLS, Math.max(1, Math.round((activeTokens / maxTokens) * TOTAL_CELLS)));
  }
  const freeCells = TOTAL_CELLS - occupiedCells;

  const counts = segments.map(() => 0);
  if (occupiedCells > 0 && activeTokens > 0) {
    const remainders = segments.map((seg, idx) => {
      const tok = Math.max(0, Number(seg.tokens) || 0);
      const exact = (tok / activeTokens) * occupiedCells;
      const base = Math.floor(exact);
      counts[idx] = base;
      return { idx, rem: exact - base, tokens: tok };
    });
    let leftover = occupiedCells - counts.reduce((a, b) => a + b, 0);
    remainders.sort((a, b) => (b.rem - a.rem) || (b.tokens - a.tokens));
    for (let i = 0; i < leftover && i < remainders.length; i++) {
      counts[remainders[i].idx] += 1;
    }
  }

  const cells = [];
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    const count = counts[idx] || 0;
    const lbl = segLabel(seg);
    const winPct = seg.windowSharePct ?? (Math.round(((Number(seg.tokens) || 0) / maxTokens) * 1000) / 10);
    for (let i = 0; i < count; i++) {
      cells.push(h("div", {
        class: "dm-cell",
        "data-category": seg.key,
        "data-title": lbl,
        "data-tokens": String(seg.tokens),
        "data-pct": String(winPct),
        "data-active-pct": String(seg.sharePct),
        "data-count": String(seg.itemCount),
        "data-color": seg.color,
        style: `background:${seg.color}`
      }));
    }
  }

  const freeLbl = t("剩余可用空间", "Free Space");
  for (let i = 0; i < freeCells; i++) {
    cells.push(h("div", {
      class: "dm-cell dm-empty",
      "data-category": "free_space",
      "data-title": freeLbl,
      "data-tokens": String(remainingTokens),
      "data-pct": String(remainingPct),
      "data-count": "0"
    }));
  }

  return h(
    "div",
    { class: "dm-wrap", id: "dm-wrap" },
    h("div", { class: "dot-matrix", id: "dot-matrix" }, cells.slice(0, TOTAL_CELLS)),
    h("div", { class: "dm-tooltip hidden", id: "dm-tooltip" })
  );
}

const CARD_REGISTRY = {
  "chart-card": { bodyId: "chart-body", btnId: "toggle-chart-btn" },
  "req-card": { bodyId: "req-card-body", btnId: "toggle-req-btn" },
  "global-roi-card": { bodyId: "global-roi-body", btnId: "toggle-global-roi-btn" },
  "global-chart-card": { bodyId: "global-chart-body", btnId: "toggle-global-chart-btn" }
};

function persistCollapsedCards() {
  try {
    localStorage.setItem("nooa-collapsed-cards", JSON.stringify(state.collapsedCards));
    localStorage.setItem("nooa-chart-collapsed", state.collapsedCards["chart-card"] ? "1" : "0");
  } catch {}
}

function syncAllCardStates() {
  for (const [cardId, meta] of Object.entries(CARD_REGISTRY)) {
    const bodyEl = document.getElementById(meta.bodyId);
    const btnEl = document.getElementById(meta.btnId);
    const collapsed = Boolean(state.collapsedCards[cardId]);

    if (bodyEl) bodyEl.classList.toggle("hidden", collapsed);
    if (btnEl) {
      btnEl.className = "chart-toggle-btn";
      mount(btnEl, chevronIconSvg());
      btnEl.setAttribute("aria-expanded", String(!collapsed));
      const label = collapsed ? t("展开", "Expand") : t("收起", "Collapse");
      btnEl.setAttribute("aria-label", label);
      btnEl.title = collapsed ? t("点击标题展开", "Click header to expand") : t("点击标题收起", "Click header to collapse");
    }
  }

  const chartHint = document.getElementById("chart-head-hint");
  if (chartHint) {
    const total = state.session?.turns?.length || 0;
    const chartCollapsed = Boolean(state.collapsedCards["chart-card"]);
    chartHint.textContent = chartCollapsed
      ? (state.selectedTurn ? `${t("轮次", "Turn")} ${state.selectedTurn}/${total}` : t("已收起", "Collapsed"))
      : (total > 0 ? `${total} ${t("轮", "turns")}` : "");
  }
}

function toggleCardCollapse(cardId) {
  if (!CARD_REGISTRY[cardId]) return;
  state.collapsedCards[cardId] = !Boolean(state.collapsedCards[cardId]);
  persistCollapsedCards();
  syncAllCardStates();
}
