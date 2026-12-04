function renderChart() {
  const wrap = document.getElementById("chart-wrap");
  const turns = state.session?.turns || [];
  const thresholds = state.session?.thresholds || { envelopeTokens: 350000, ttftCliff: 150000 };
  if (turns.length === 0) {
    wrap.innerHTML = `<div class="empty">${t("当前会话暂无模型请求记录", "No model requests in this session yet")}</div>`;
    return;
  }

  const W = 380, H = 156, padL = 36, padR = 30, padT = 10, padB = 18;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const envTok = Number(thresholds.envelopeTokens) || 0;
  const ttftCliff = Number(thresholds.ttftCliff) || 150000;
  const maxActive = Math.max(0, ...turns.map((t) => t.activeTokens));
  const peak = envTok > 0 ? Math.max(envTok, maxActive) : Math.max(ttftCliff * 1.08, maxActive);
  const xFor = (i) => turns.length === 1 ? padL + plotW / 2 : padL + (i / (turns.length - 1)) * plotW;
  const yTok = (v) => padT + plotH - (Math.max(0, v) / peak) * plotH;
  const yPct = (p) => padT + plotH - (Math.max(0, Math.min(100, p)) / 100) * plotH;

  const activePts = turns.map((t, i) => `${xFor(i).toFixed(1)},${yTok(t.activeTokens).toFixed(1)}`);
  const cachePts = turns.map((t, i) => `${xFor(i).toFixed(1)},${yTok(t.cacheReadTokens).toFixed(1)}`);
  const hitPts = turns.map((t, i) => `${xFor(i).toFixed(1)},${yPct(t.hitPct).toFixed(1)}`);
  const baseY = (padT + plotH).toFixed(1);
  const cacheArea = `${xFor(0).toFixed(1)},${baseY} ${cachePts.join(" ")} ${xFor(turns.length - 1).toFixed(1)},${baseY}`;
  const uncachedArea = `${activePts.join(" ")} ${[...cachePts].reverse().join(" ")}`;

  const pal = chartPalette();
  const refSpecs = [];
  if (envTok <= 0 || Math.abs(envTok - ttftCliff) >= 1000) {
    refSpecs.push({ val: ttftCliff, label: fmtK(ttftCliff), color: pal.cyan });
  }
  if (envTok > 0) {
    refSpecs.push({ val: envTok, label: fmtK(envTok), color: pal.red });
  }
  const peakIsEnvelope = envTok > 0 && peak === envTok;
  const refLines = refSpecs.filter((r) => r.val <= peak).map((r) => {
    const yNum = yTok(r.val);
    const y = yNum.toFixed(1);
    const label = yNum - padT >= 11
      ? `<text x="${padL - 3}" y="${yNum + 3}" fill="${r.color}" font-size="8.5" text-anchor="end">${r.label}</text>`
      : "";
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${r.color}" stroke-dasharray="3 3" stroke-opacity="0.55" />
      ${label}
    `;
  }).join("");

  const dots = turns.map((t, i) => {
    const x = xFor(i).toFixed(1), y = yTok(t.activeTokens).toFixed(1);
    const isSel = t.turnIndex === state.selectedTurn;
    const fill = t.isCacheBreak ? pal.red : (t.isCompactionDrop ? pal.purple : pal.normalDot);
    const ring = isSel ? `<circle cx="${x}" cy="${y}" r="6" fill="none" stroke="${pal.cyan}" stroke-width="1.8" />` : "";
    return `${ring}<circle class="turn-dot" data-turn="${t.turnIndex}" cx="${x}" cy="${y}" r="${isSel ? 3.8 : 2.6}" fill="${fill}"><title>Turn #${t.turnIndex} · ${t.activeTokens.toLocaleString()} tok · Hit ${t.hitPct}%</title></circle>`;
  }).join("");

  wrap.innerHTML = `
    <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="${pal.axis}" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="${pal.axis}" />
      <text x="${padL - 3}" y="${padT + 7}" fill="${peakIsEnvelope ? pal.red : pal.muted}" font-size="8.5" text-anchor="end">${fmtK(Math.round(peak))}</text>
      <text x="${padL - 3}" y="${padT + plotH}" fill="${pal.muted}" font-size="8.5" text-anchor="end">0</text>
      <text x="${W - padR + 3}" y="${padT + 7}" fill="${pal.cyan}" font-size="8.5">100%</text>
      <text x="${W - padR + 3}" y="${padT + plotH}" fill="${pal.cyan}" font-size="8.5">0%</text>
      ${refLines}
      <polygon points="${cacheArea}" fill="${pal.cacheArea}" />
      <polygon points="${uncachedArea}" fill="${pal.uncachedArea}" />
      <polyline points="${activePts.join(" ")}" fill="none" stroke="${pal.activeLine}" stroke-width="1.5" />
      <polyline points="${hitPts.join(" ")}" fill="none" stroke="${pal.cyan}" stroke-width="1.2" stroke-dasharray="3 2" />
      ${dots}
    </svg>
  `;

  wrap.querySelectorAll(".turn-dot").forEach((el) => {
    el.addEventListener("click", () => {
      selectTurn(Number(el.getAttribute("data-turn")));
    });
  });
}

function buildDotMatrixHtml(segments) {
  const cells = [];
  for (const seg of segments) {
    const count = Math.max(0, Math.round(seg.sharePct));
    const lbl = segLabel(seg);
    for (let i = 0; i < count && cells.length < 100; i++) {
      cells.push(
        `<div class="dm-cell" data-category="${esc(seg.key)}" data-title="${esc(lbl)}" data-tokens="${seg.tokens}" data-pct="${seg.sharePct}" data-count="${seg.itemCount}" data-color="${seg.color}" style="background:${seg.color}"></div>`
      );
    }
  }
  const fallback = segments[0] || { key: "system_prefix", labelZh: "静态前缀", labelEn: "Static Prefix", tokens: 0, sharePct: 0, itemCount: 0, color: "#64748b" };
  const fallbackLbl = segLabel(fallback);
  while (cells.length < 100) {
    cells.push(
      `<div class="dm-cell" data-category="${esc(fallback.key)}" data-title="${esc(fallbackLbl)}" data-tokens="${fallback.tokens}" data-pct="${fallback.sharePct}" data-count="${fallback.itemCount}" data-color="${fallback.color}" style="background:${fallback.color}"></div>`
    );
  }
  return `
    <div class="dm-wrap" id="dm-wrap">
      <div class="dot-matrix" id="dot-matrix">${cells.slice(0, 100).join("")}</div>
      <div class="dm-tooltip hidden" id="dm-tooltip"></div>
    </div>
  `;
}

const CARD_REGISTRY = {
  "chart-card": { bodyId: "chart-body", btnId: "toggle-chart-btn" },
  "action-card": { bodyId: "action-card-body", btnId: "toggle-action-btn" },
  "req-card": { bodyId: "req-card-body", btnId: "toggle-req-btn" },
  "global-roi-card": { bodyId: "global-roi-body", btnId: "toggle-global-roi-btn" },
  "global-exec-card": { bodyId: "global-exec-body", btnId: "toggle-global-exec-btn" },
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
      btnEl.textContent = collapsed ? t("展开 ▾", "Expand ▾") : t("收起 ▴", "Collapse ▴");
      btnEl.setAttribute("aria-expanded", String(!collapsed));
      btnEl.title = collapsed ? t("点击标题展开", "Click header to expand") : t("点击标题收起", "Click header to collapse");
    }
  }

  const chartHint = document.getElementById("chart-head-hint");
  if (chartHint) {
    const total = state.session?.turns?.length || 0;
    const chartCollapsed = Boolean(state.collapsedCards["chart-card"]);
    chartHint.textContent = chartCollapsed
      ? (state.selectedTurn ? `Turn ${state.selectedTurn}/${total}` : t("已收起", "Collapsed"))
      : t("点击节点下钻", "Click node to inspect");
  }
}

function toggleCardCollapse(cardId) {
  if (!CARD_REGISTRY[cardId]) return;
  state.collapsedCards[cardId] = !Boolean(state.collapsedCards[cardId]);
  persistCollapsedCards();
  syncAllCardStates();
}
