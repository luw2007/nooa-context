const TIME_TICK_STEPS_MS = [
  1000,
  2000,
  5000,
  10000,
  15000,
  30000,
  60000,
  2 * 60000,
  5 * 60000,
  10 * 60000,
  15 * 60000,
  30 * 60000,
  3600000,
  2 * 3600000,
  3 * 3600000,
  6 * 3600000,
  12 * 3600000,
  24 * 3600000,
  2 * 24 * 3600000,
  3 * 24 * 3600000,
  5 * 24 * 3600000,
  7 * 24 * 3600000,
  14 * 24 * 3600000
];

function fmtGapDuration(ms) {
  const totalSec = Math.max(0, Math.round(Number(ms) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d}d ${rh}h` : `${d}d`;
}

function fmtDateTimeTooltip(iso, includeDate) {
  if (!iso) return "";
  if (!includeDate) return fmtTimeHHMMSS(iso);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mo}/${dd} ${hh}:${mm}:${ss}`;
}

function fmtTimeTickLabel(ms, { showSeconds, showDate, isDayStep }) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  if (isDayStep) return `${mo}/${dd}`;
  if (showDate) return `${mo}/${dd} ${hh}:${mm}`;
  if (showSeconds) return `${hh}:${mm}:${ss}`;
  return `${hh}:${mm}`;
}

function generateLocalTimeTicks(minTs, maxTs, stepMs) {
  const ticks = [];
  if (stepMs >= 24 * 3600000) {
    const stepDays = Math.round(stepMs / (24 * 3600000));
    const d = new Date(minTs);
    d.setHours(0, 0, 0, 0);
    if (d.getTime() < minTs) d.setDate(d.getDate() + 1);
    while (d.getTime() <= maxTs && ticks.length < 32) {
      ticks.push(d.getTime());
      d.setDate(d.getDate() + stepDays);
    }
    return ticks;
  }
  const anchor = new Date(minTs);
  anchor.setHours(0, 0, 0, 0);
  const anchorMs = anchor.getTime();
  const firstK = Math.ceil((minTs - anchorMs) / stepMs);
  for (let ts = anchorMs + firstK * stepMs; ts <= maxTs && ticks.length < 32; ts += stepMs) {
    ticks.push(ts);
  }
  return ticks;
}

function buildTimelineScale(turns, padL, plotW) {
  const indexXFor = (i) => turns.length <= 1 ? padL + plotW / 2 : padL + (i / (turns.length - 1)) * plotW;
  if (!Array.isArray(turns) || turns.length < 2) {
    return {
      isTimeLinear: false,
      times: [],
      minTs: NaN,
      maxTs: NaN,
      spanMs: 0,
      isMultiDay: false,
      xFor: indexXFor,
      xForTime: () => padL + plotW / 2
    };
  }
  const rawTimes = turns.map((item) => {
    const ms = item?.createdAt ? Date.parse(item.createdAt) : NaN;
    return Number.isFinite(ms) ? ms : NaN;
  });
  const validIndices = [];
  for (let i = 0; i < rawTimes.length; i++) {
    if (Number.isFinite(rawTimes[i])) validIndices.push(i);
  }
  if (validIndices.length < 2) {
    return {
      isTimeLinear: false,
      times: [],
      minTs: NaN,
      maxTs: NaN,
      spanMs: 0,
      isMultiDay: false,
      xFor: indexXFor,
      xForTime: () => padL + plotW / 2
    };
  }
  const times = rawTimes.slice();
  const firstValid = validIndices[0];
  const lastValid = validIndices[validIndices.length - 1];
  for (let i = 0; i < firstValid; i++) times[i] = rawTimes[firstValid];
  for (let i = lastValid + 1; i < times.length; i++) times[i] = rawTimes[lastValid];
  for (let v = 0; v < validIndices.length - 1; v++) {
    const a = validIndices[v];
    const b = validIndices[v + 1];
    if (b - a > 1) {
      for (let k = a + 1; k < b; k++) {
        times[k] = rawTimes[a] + ((k - a) / (b - a)) * (rawTimes[b] - rawTimes[a]);
      }
    }
  }
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const ts of times) {
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  const spanMs = maxTs - minTs;
  if (!(spanMs > 0)) {
    return {
      isTimeLinear: false,
      times,
      minTs,
      maxTs,
      spanMs: 0,
      isMultiDay: false,
      xFor: indexXFor,
      xForTime: () => padL + plotW / 2
    };
  }
  const d0 = new Date(minTs);
  const d1 = new Date(maxTs);
  const isMultiDay =
    d0.getFullYear() !== d1.getFullYear() ||
    d0.getMonth() !== d1.getMonth() ||
    d0.getDate() !== d1.getDate();
  const xForTime = (ms) => padL + ((ms - minTs) / spanMs) * plotW;
  return {
    isTimeLinear: true,
    times,
    minTs,
    maxTs,
    spanMs,
    isMultiDay,
    xFor: (i) => xForTime(times[i]),
    xForTime
  };
}

function buildTimelineTicks(turns, scale, padL, plotW) {
  if (!scale.isTimeLinear) {
    const tickIndices = turns.length === 1
      ? [0]
      : [...new Set([0, 0.25, 0.5, 0.75, 1].map((r) => Math.round(r * (turns.length - 1))))];
    return tickIndices.map((idx) => ({
      x: scale.xFor(idx),
      label: fmtTimeHHMM(turns[idx].createdAt) || `#${turns[idx].turnIndex}`,
      anchor: turns.length === 1 ? "middle" : (idx === 0 ? "start" : (idx === turns.length - 1 ? "end" : "middle")),
      showGrid: false
    }));
  }

  const { minTs, maxTs, spanMs, xForTime } = scale;
  const showSeconds = spanMs < 3 * 60 * 1000;
  const showDate = spanMs >= 18 * 3600 * 1000;
  const minGapPx = showDate ? 84 : (showSeconds ? 64 : 54);
  const edgePad = showDate ? 30 : (showSeconds ? 24 : 18);
  const minStepMs = (minGapPx / Math.max(1, plotW)) * spanMs;

  let chosenStep = TIME_TICK_STEPS_MS[TIME_TICK_STEPS_MS.length - 1];
  let tickTimes = [];
  for (let i = 0; i < TIME_TICK_STEPS_MS.length; i++) {
    const step = TIME_TICK_STEPS_MS[i];
    if (step < minStepMs) continue;
    const cand = generateLocalTimeTicks(minTs, maxTs, step);
    if (cand.length >= 2) {
      chosenStep = step;
      tickTimes = cand;
      break;
    }
    if (i > 0) {
      const prevStep = TIME_TICK_STEPS_MS[i - 1];
      if ((prevStep / spanMs) * plotW >= minGapPx * 0.72) {
        const prevCand = generateLocalTimeTicks(minTs, maxTs, prevStep);
        if (prevCand.length >= 2) {
          chosenStep = prevStep;
          tickTimes = prevCand;
          break;
        }
      }
    }
  }
  if (tickTimes.length < 2) {
    tickTimes = plotW >= minGapPx * 2 ? [minTs, minTs + spanMs / 2, maxTs] : [minTs, maxTs];
    chosenStep = spanMs / Math.max(1, tickTimes.length - 1);
  }

  const isDayStep = chosenStep >= 24 * 3600000;
  return tickTimes.map((ts) => {
    const x = xForTime(ts);
    const anchor = (x - padL) < edgePad
      ? "start"
      : ((padL + plotW) - x) < edgePad
        ? "end"
        : "middle";
    return {
      x,
      label: fmtTimeTickLabel(ts, { showSeconds, showDate, isDayStep }),
      anchor,
      showGrid: x > padL + 2 && x < padL + plotW - 2
    };
  });
}

function buildIdleGapInfo(turns, scale, ttlSeconds) {
  const ttlMs = (Number(ttlSeconds) || 300) * 1000;
  const gapThresholdMs = Math.max(60000, Math.min(ttlMs, 15 * 60 * 1000));
  const isIdleGap = (a, b) => {
    if (!scale.isTimeLinear || a < 0 || b <= a || b >= turns.length) return false;
    const dtMs = scale.times[b] - scale.times[a];
    const dx = scale.xFor(b) - scale.xFor(a);
    return dtMs >= gapThresholdMs && dx >= 20;
  };
  const gaps = [];
  if (scale.isTimeLinear) {
    for (let i = 1; i < turns.length; i++) {
      if (isIdleGap(i - 1, i)) {
        gaps.push({
          prevIdx: i - 1,
          nextIdx: i,
          x1: scale.xFor(i - 1),
          x2: scale.xFor(i),
          dtMs: scale.times[i] - scale.times[i - 1]
        });
      }
    }
  }
  return { gapThresholdMs, isIdleGap, gaps };
}

function buildSingleTrackPlot(turns, opts) {
  const { xFor, yTok, yPct, padT, plotH, pal, showCached, showMiss, showHit, showActiveLine, hitWatermark, isIdleGap } = opts;
  const out = [];
  const base = (padT + plotH).toFixed(1);
  const point = (i, field) => `${xFor(i).toFixed(1)},${yTok(turns[i][field]).toFixed(1)}`;
  const runs = [];
  let run = [];
  for (let i = 0; i < turns.length; i++) {
    if (i > 0 && isIdleGap(i - 1, i)) {
      if (run.length) runs.push(run);
      run = [];
      if (showActiveLine) {
        out.push(svgEl("line", {
          x1: xFor(i - 1).toFixed(1),
          y1: yTok(turns[i - 1].activeTokens).toFixed(1),
          x2: xFor(i).toFixed(1),
          y2: yTok(turns[i].activeTokens).toFixed(1),
          stroke: pal.activeLine,
          "stroke-width": "1.2",
          "stroke-opacity": "0.45",
          "stroke-dasharray": "4 3"
        }));
      }
    }
    run.push(i);
  }
  if (run.length) runs.push(run);

  runs.forEach((group, runIdx) => {
    const first = group[0], last = group[group.length - 1];
    if (group.length === 1) {
      const item = turns[first];
      const x = xFor(first).toFixed(1);
      const cacheY = yTok(item.cacheReadTokens).toFixed(1);
      const activeY = yTok(item.activeTokens).toFixed(1);
      if (showCached) out.push(svgEl("line", { x1: x, y1: base, x2: x, y2: cacheY, stroke: pal.cacheArea, "stroke-width": "2.5" }));
      if (showMiss) out.push(svgEl("line", { x1: x, y1: cacheY, x2: x, y2: activeY, stroke: pal.uncachedArea, "stroke-width": "2.5" }));
      if (showHit) {
        const isZero = item.hitPct <= 0;
        const isBelow = !isZero && item.hitPct < hitWatermark;
        const hitColor = isZero ? pal.red : (isBelow ? pal.amber : pal.cyan);
        out.push(svgEl("circle", { cx: x, cy: yPct(item.hitPct).toFixed(1), r: isZero ? "2.5" : "2.2", fill: hitColor }));
      }
      return;
    }
    const active = group.map((i) => point(i, "activeTokens")).join(" ");
    const cache = group.map((i) => point(i, "cacheReadTokens")).join(" ");
    if (showCached) out.push(svgEl("polygon", { points: `${xFor(first).toFixed(1)},${base} ${cache} ${xFor(last).toFixed(1)},${base}`, fill: pal.cacheArea }));
    if (showMiss) out.push(svgEl("polygon", { points: `${active} ${[...group].reverse().map((i) => point(i, "cacheReadTokens")).join(" ")}`, fill: pal.uncachedArea }));
    if (showActiveLine) out.push(svgEl("polyline", { points: active, fill: "none", stroke: pal.activeLine, "stroke-width": "1.5" }));
    if (showHit) {
      if (runIdx > 0) {
        const head = turns[first];
        if (head.hitPct <= 0 || head.hitPct < hitWatermark) {
          out.push(svgEl("circle", {
            cx: xFor(first).toFixed(1),
            cy: yPct(head.hitPct).toFixed(1),
            r: head.hitPct <= 0 ? "2.5" : "2.2",
            fill: head.hitPct <= 0 ? pal.red : pal.amber
          }));
        }
      }
      for (let j = 1; j < group.length; j++) {
        const p = group[j - 1], i = group[j];
        const prev = turns[p], item = turns[i];
        const x1 = xFor(p).toFixed(1), y1 = yPct(prev.hitPct).toFixed(1);
        const x2 = xFor(i).toFixed(1), y2 = yPct(item.hitPct).toFixed(1);
        const isZero = item.hitPct <= 0;
        const isDropBelow = !isZero && item.hitPct < hitWatermark && item.hitPct < prev.hitPct;
        const isBelow = !isZero && item.hitPct < hitWatermark;
        const stroke = isZero ? pal.red : (isBelow ? pal.amber : pal.cyan);
        const sw = isZero ? "1.6" : (isDropBelow ? "1.5" : "1.2");
        out.push(svgEl("line", {
          x1,
          y1,
          x2,
          y2,
          stroke,
          "stroke-width": sw,
          "stroke-dasharray": isZero || isDropBelow ? null : "3 2"
        }));
        if (isZero) out.push(svgEl("circle", { cx: x2, cy: y2, r: "2.5", fill: pal.red }));
        else if (isDropBelow) out.push(svgEl("circle", { cx: x2, cy: y2, r: "2.2", fill: pal.amber }));
      }
    }
  });
  return out;
}

// Multi-model overlay geometry: single shared canvas with independent lines per role/model.
// Indices always refer to the displayed global turns array.
function buildMultiTrackPlot(turns, opts) {
  const { mode, activeFilter, xFor, yTok, yPct, padT, plotH, W, padL, padR, pal,
    showCached, showMiss, showHit, showActiveLine, hitWatermark, roleColorFor, isIdleGap } = opts;
  const out = [];
  const base = padT + plotH;
  const isMixedOrch = mode === "orchestrator" && !activeFilter;
  const point = (i, field) => `${xFor(i).toFixed(1)},${yTok(turns[i][field]).toFixed(1)}`;
  const breaks = (a, b) => a.model !== b.model || a.role !== b.role || b.isCompactionDrop ||
    ["manual_model_switch", "executor_model_change"].includes(b.transition) ||
    (a.epochId != null && b.epochId != null && a.epochId !== b.epochId) ||
    (a.windowStartRowSeq != null && b.windowStartRowSeq != null && a.windowStartRowSeq !== b.windowStartRowSeq);

  const seriesList = isMixedOrch
    ? ["single", "executor", "planner"]
        .map((role) => ({
          role,
          color: roleColorFor(role),
          indices: turns.map((_, i) => i).filter((i) => (turns[i].role || "single") === role)
        }))
        .filter((s) => s.indices.length > 0)
    : [{
        role: activeFilter || "single",
        color: activeFilter ? roleColorFor(activeFilter) : pal.activeLine,
        indices: turns.map((_, i) => i)
      }];

  const areaOpacity = isMixedOrch ? "0.48" : null;
  const barOpacity = isMixedOrch ? "0.55" : null;

  seriesList.forEach(({ color, indices }) => {
    const runs = [];
    let run = [];
    let runAfterGap = false;
    indices.forEach((i, pos) => {
      const prevIndex = indices[pos - 1];
      const prev = turns[prevIndex], item = turns[i];
      const boundary = prev && breaks(prev, item);
      const idleGap = prev && typeof isIdleGap === "function" && isIdleGap(prevIndex, i);
      if (prev && (boundary || idleGap || i !== prevIndex + 1)) {
        if (run.length) runs.push({ indices: run, afterGap: runAfterGap });
        run = [];
        runAfterGap = Boolean(idleGap);
        if (!boundary && showActiveLine) {
          out.push(svgEl("line", {
            x1: xFor(prevIndex).toFixed(1),
            y1: yTok(prev.activeTokens).toFixed(1),
            x2: xFor(i).toFixed(1),
            y2: yTok(item.activeTokens).toFixed(1),
            stroke: color,
            "stroke-width": "1.25",
            "stroke-opacity": idleGap ? "0.45" : "0.65",
            "stroke-dasharray": "4 2.5"
          }));
        }
        if (!boundary && !idleGap && showHit) {
          const hitColor = item.hitPct <= 0 ? pal.red : (item.hitPct < hitWatermark ? pal.amber : (isMixedOrch ? color : pal.cyan));
          out.push(svgEl("line", {
            x1: xFor(prevIndex).toFixed(1),
            y1: yPct(prev.hitPct).toFixed(1),
            x2: xFor(i).toFixed(1),
            y2: yPct(item.hitPct).toFixed(1),
            stroke: hitColor,
            "stroke-width": "1",
            "stroke-opacity": "0.55",
            "stroke-dasharray": "2 3"
          }));
        }
      }
      if (!isMixedOrch && prev && prev.model !== item.model) {
        const x = ((xFor(prevIndex) + xFor(i)) / 2).toFixed(1);
        out.push(
          svgEl("line", { x1: x, y1: padT, x2: x, y2: base, stroke: pal.muted, "stroke-dasharray": "3 3" }),
          svgEl("text", { x, y: padT + 10, fill: pal.muted, "font-size": "10", "text-anchor": "middle" }, "⇄")
        );
      }
      run.push(i);
    });
    if (run.length) runs.push({ indices: run, afterGap: runAfterGap });

    runs.forEach(({ indices: group, afterGap }) => {
      const first = group[0], last = group[group.length - 1];
      if (group.length === 1) {
        const item = turns[first], x = xFor(first).toFixed(1), cacheY = yTok(item.cacheReadTokens).toFixed(1), activeY = yTok(item.activeTokens).toFixed(1);
        if (showCached) out.push(svgEl("line", { x1: x, y1: base, x2: x, y2: cacheY, stroke: pal.cacheArea, "stroke-width": "2.5", "stroke-opacity": barOpacity }));
        if (showMiss) out.push(svgEl("line", { x1: x, y1: cacheY, x2: x, y2: activeY, stroke: pal.uncachedArea, "stroke-width": "2.5", "stroke-opacity": barOpacity }));
        if (showHit) {
          const hitColor = item.hitPct <= 0 ? pal.red : (item.hitPct < hitWatermark ? pal.amber : (isMixedOrch ? color : pal.cyan));
          out.push(svgEl("circle", { cx: x, cy: yPct(item.hitPct).toFixed(1), r: "2.2", fill: hitColor }));
        }
      } else {
        const active = group.map((i) => point(i, "activeTokens")).join(" ");
        const cache = group.map((i) => point(i, "cacheReadTokens")).join(" ");
        if (showCached) out.push(svgEl("polygon", { points: `${xFor(first).toFixed(1)},${base} ${cache} ${xFor(last).toFixed(1)},${base}`, fill: pal.cacheArea, "fill-opacity": areaOpacity }));
        if (showMiss) out.push(svgEl("polygon", { points: `${active} ${[...group].reverse().map((i) => point(i, "cacheReadTokens")).join(" ")}`, fill: pal.uncachedArea, "fill-opacity": areaOpacity }));
        if (showActiveLine) out.push(svgEl("polyline", { points: active, fill: "none", stroke: color, "stroke-width": isMixedOrch ? "1.65" : "1.5" }));
        if (showHit) {
          if (afterGap) {
            const head = turns[first];
            if (head.hitPct <= 0 || head.hitPct < hitWatermark) {
              out.push(svgEl("circle", {
                cx: xFor(first).toFixed(1),
                cy: yPct(head.hitPct).toFixed(1),
                r: head.hitPct <= 0 ? "2.3" : "2",
                fill: head.hitPct <= 0 ? pal.red : pal.amber
              }));
            }
          }
          group.slice(1).forEach((i, j) => {
            const p = group[j], item = turns[i], prev = turns[p];
            const isZero = item.hitPct <= 0;
            const isDropBelow = !isZero && item.hitPct < hitWatermark && item.hitPct < prev.hitPct;
            const stroke = isZero ? pal.red : (item.hitPct < hitWatermark ? pal.amber : (isMixedOrch ? color : pal.cyan));
            const x2 = xFor(i).toFixed(1), y2 = yPct(item.hitPct).toFixed(1);
            out.push(svgEl("line", {
              x1: xFor(p).toFixed(1),
              y1: yPct(prev.hitPct).toFixed(1),
              x2,
              y2,
              stroke,
              "stroke-width": isZero ? "1.6" : "1.2",
              "stroke-dasharray": isZero || isDropBelow ? null : "3 2"
            }));
            if (isZero) out.push(svgEl("circle", { cx: x2, cy: y2, r: "2.3", fill: pal.red }));
            else if (isDropBelow) out.push(svgEl("circle", { cx: x2, cy: y2, r: "2", fill: pal.amber }));
          });
        }
      }
    });
  });

  if (mode === "model_switch") {
    const models = [...new Set(turns.map((item) => item.model))];
    const colors = [pal.cyan, pal.purple, pal.amber, pal.activeLine];
    turns.forEach((item, i) => {
      const left = i ? (xFor(i - 1) + xFor(i)) / 2 : padL;
      const right = i < turns.length - 1 ? (xFor(i) + xFor(i + 1)) / 2 : W - padR;
      const color = colors[models.indexOf(item.model) % colors.length];
      out.push(svgEl(
        "rect",
        { x: left.toFixed(1), y: padT, width: Math.max(1, right - left).toFixed(1), height: "3", fill: color, "fill-opacity": "0.65" },
        svgEl("title", null, item.model)
      ));
    });
  }
  return out;
}
