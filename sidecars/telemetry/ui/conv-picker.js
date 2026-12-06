function updateTtlPill() {
  const pill = document.getElementById("ttl-pill");
  const turns = state.session?.turns || [];
  const summary = state.session?.summary;
  const orchestrator = summary?.sessionMode === "orchestrator";
  const last = orchestrator && summary.incomingTrack?.lastCreatedAt
    ? { createdAt: summary.incomingTrack.lastCreatedAt }
    : turns[turns.length - 1];
  const ttlSeconds = state.session?.thresholds?.ttlSeconds || 300;
  const ttlMeta = summary?.ttl || state.session?.thresholds?.ttlMeta || null;
  let ttlSourceDesc;
  if (ttlMeta?.source === "history_model") {
    ttlSourceDesc = t(
      `动态 TTL ${fmtTtlShort(ttlSeconds)} (${ttlMeta.matchedKey} · ${ttlMeta.sampleCount} 样本: ${ttlMeta.warmCount}热/${ttlMeta.coldCount}冷)`,
      `Dynamic TTL ${fmtTtlShort(ttlSeconds)} (${ttlMeta.matchedKey} · ${ttlMeta.sampleCount} samples: ${ttlMeta.warmCount} warm/${ttlMeta.coldCount} cold)`
    );
  } else if (ttlMeta?.source === "history_family") {
    ttlSourceDesc = t(
      `动态 TTL ${fmtTtlShort(ttlSeconds)} (同族 ${ttlMeta.matchedKey} · ${ttlMeta.sampleCount} 样本)`,
      `Dynamic TTL ${fmtTtlShort(ttlSeconds)} (family ${ttlMeta.matchedKey} · ${ttlMeta.sampleCount} samples)`
    );
  } else if (ttlMeta?.source === "history_overall") {
    ttlSourceDesc = t(
      `动态 TTL ${fmtTtlShort(ttlSeconds)} (全局 ${ttlMeta.sampleCount} 样本)`,
      `Dynamic TTL ${fmtTtlShort(ttlSeconds)} (overall ${ttlMeta.sampleCount} samples)`
    );
  } else if (ttlMeta?.source === "manual") {
    ttlSourceDesc = t(`手动 TTL ${fmtTtlShort(ttlSeconds)}`, `Manual TTL ${fmtTtlShort(ttlSeconds)}`);
  } else {
    ttlSourceDesc = t(
      `默认 TTL ${fmtTtlShort(ttlSeconds)} (历史样本不足: ${ttlMeta?.sampleCount || 0} 条)`,
      `Default TTL ${fmtTtlShort(ttlSeconds)} (insufficient history: ${ttlMeta?.sampleCount || 0})`
    );
  }
  pill.title = ttlSourceDesc;
  if (orchestrator) {
    const tracks = summary.tracks || [];
    const trackSummary = ["planner", "executor"]
      .map((role) => `${role === "planner" ? "Plan" : "Exec"}: ${trackTimer(tracks.find((track) => track.role === role)).label}`)
      .join(" · ");
    pill.title = `${ttlSourceDesc} | ${trackSummary}`;
    document.querySelectorAll(".track-tag[data-track]").forEach((el) => {
      const role = el.dataset.track;
      const track = tracks.find((item) => item.role === role);
      if (!track) return;
      const timer = trackTimer(track);
      const label = role === "planner" ? "Plan" : "Exec";
      el.title = `${label} · ${track.model || "unknown"} · ${fmtK(track.activeTokens)} · ${t("最新", "Last")} ${track.lastHitPct ?? "--"}% / ${t("稳态", "Warm")} ${track.warmHitPct ?? "--"}% · ${timer.label} (TTL ${fmtTtlShort(track.ttlSeconds || ttlSeconds)})`;
    });
  }
  if (!last || !last.createdAt) {
    pill.className = "pill pill-cold";
    pill.textContent = "TTL --";
    return;
  }
  const idleSec = Math.max(0, Math.floor((Date.now() - new Date(last.createdAt).getTime()) / 1000));
  if (!Number.isFinite(idleSec)) {
    pill.className = "pill pill-cold";
    pill.textContent = "TTL --";
    return;
  }
  const remain = Math.max(0, ttlSeconds - idleSec);
  const cd = fmtCountdown(remain);
  const ratio = ttlSeconds > 0 ? idleSec / ttlSeconds : 1;
  const nowCold = idleSec >= ttlSeconds;
  if (ratio < 0.35) {
    pill.className = "pill pill-warm";
    pill.textContent = `TTL ${cd}`;
  } else if (ratio < 0.6) {
    pill.className = "pill pill-ttl-mild";
    pill.textContent = `TTL ${cd}`;
  } else if (ratio < 0.8) {
    pill.className = "pill pill-partial";
    pill.textContent = `TTL ${cd}`;
  } else if (!nowCold) {
    pill.className = "pill pill-ttl-urgent";
    pill.textContent = t(`TTL ${cd} 预警`, `TTL ${cd} Warn`);
  } else {
    const mins = Math.floor(idleSec / 60);
    pill.className = "pill pill-cold";
    pill.textContent = t(`TTL 已冷 (${mins}m)`, `TTL Cold (${mins}m)`);
  }
  // Pre-emptive UI flip the moment cache crosses TTL while idle
  if (state.wasColdByTimer !== nowCold && state.session?.found) {
    state.wasColdByTimer = nowCold;
    renderHero();
  }
}

function getAnchorCurrentCid() {
  if (state.hostConversationId) return state.hostConversationId;
  const newestPrimary = state.conversations.find((c) => !c.isSubagent) || state.conversations[0];
  return newestPrimary ? newestPrimary.conversationId : "";
}

function updatePickerHeader() {
  const labelEl = document.getElementById("conv-picker-label");
  const pickerBtn = document.getElementById("conv-picker-btn");
  const backBtn = document.getElementById("back-current-btn");
  const ideBtn = document.getElementById("open-ide-conv-btn");
  const anchorCid = getAnchorCurrentCid();
  const viewingOther = Boolean(anchorCid && state.conversationId && state.conversationId !== anchorCid);

  const current = state.conversations.find((c) => c.conversationId === state.conversationId);
  const liveAlert =
    state.session && state.session.conversationId === state.conversationId
      ? state.session.alert
      : current?.alert;
  const alertReasons = Array.isArray(liveAlert?.reasons) ? liveAlert.reasons.map(localizeAlertReason) : [];
  const alertPrefix = alertReasons.length > 0 ? "❗ " : "";
  const alertTitleLine = alertReasons.length > 0 ? `\n${t("提醒", "Alert")}: ${alertReasons.join(" · ")}` : "";

  if (current) {
    const prefix = viewingOther ? t("[查看其他] ", "[Other] ") : (current.isSubagent ? "[Subagent] " : "");
    labelEl.textContent = `${alertPrefix}${prefix}${current.title}`;
    labelEl.title = `${current.title}\n${current.conversationId}${alertTitleLine}`;
  } else if (state.conversationId) {
    labelEl.textContent = `${alertPrefix}${viewingOther ? t("[查看其他] ", "[Other] ") : t("当前对话 ", "Current ")} (${state.conversationId.slice(0, 8)})`;
    labelEl.title = `${state.conversationId}${alertTitleLine}`;
  } else {
    labelEl.textContent = t("暂无本地对话", "No local conversations");
    labelEl.title = "";
  }

  if (pickerBtn) pickerBtn.classList.toggle("viewing-other", viewingOther);
  if (backBtn) {
    backBtn.classList.toggle("hidden", !viewingOther);
    if (viewingOther) {
      const anchorMeta = state.conversations.find((c) => c.conversationId === anchorCid);
      backBtn.title = anchorMeta
        ? t(`一键切回当前活跃会话：${anchorMeta.title}`, `Return to active session: ${anchorMeta.title}`)
        : t(`一键切回当前活跃会话 (${anchorCid.slice(0, 8)})`, `Return to active session (${anchorCid.slice(0, 8)})`);
    }
  }
  if (ideBtn && window.sidecar && window.sidecar.ui && window.sidecar.ui.toggleConversation) {
    ideBtn.classList.toggle("hidden", !viewingOther);
  }

  const followBtn = document.getElementById("conv-follow-btn");
  if (followBtn) followBtn.classList.toggle("active-toggle", state.autoFollowLatest);
  const subBtn = document.getElementById("conv-subagent-btn");
  if (subBtn) subBtn.classList.toggle("active-toggle", state.showSubagents);
}

function renderConvDropdown() {
  const listEl = document.getElementById("conv-options-list");
  if (!listEl) return;
  const anchorCid = getAnchorCurrentCid();
  const needle = (state.convSearch || "").trim().toLowerCase();
  const filtered = state.conversations.filter((c) => {
    if (!state.showSubagents && c.isSubagent && c.conversationId !== state.conversationId && c.conversationId !== anchorCid && !needle) {
      return false;
    }
    if (!needle) return true;
    return (
      (c.title && c.title.toLowerCase().includes(needle)) ||
      (c.conversationId && c.conversationId.toLowerCase().includes(needle))
    );
  });

  // Pin the current active host conversation at the top of the list for instant 1-click return
  filtered.sort((a, b) => {
    if (a.conversationId === anchorCid) return -1;
    if (b.conversationId === anchorCid) return 1;
    return 0;
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty">${t("无匹配会话（可尝试勾选“含子代理”）", 'No matching sessions (try enabling "Subagents")')}</div>`;
    return;
  }

  listEl.innerHTML = filtered.map((c) => {
    const isSelected = c.conversationId === state.conversationId;
    const isHostCurrent = Boolean(anchorCid && c.conversationId === anchorCid);
    const when = c.updatedAt ? c.updatedAt.slice(5, 16).replace("T", " ") : "";
    const kb = c.fileBytes ? `${Math.max(1, Math.round(c.fileBytes / 1024))} KB` : t("新会话", "New");
    const kindTag = c.isSubagent ? "Subagent" : c.product;
    const curBadge = isHostCurrent ? `<span class="conv-cur-badge">${t("当前会话", "Current")}</span>` : "";
    const reasons = Array.isArray(c.alert?.reasons) ? c.alert.reasons.map(localizeAlertReason) : [];
    const alertBadge = reasons.length > 0
      ? `<span class="conv-alert-badge" title="${esc(reasons.join(" · "))}">❗</span>`
      : "";
    const policyBadge = c.hasSessionOverride ? `<span class="scope-pill">${t("独立策略", "Custom")}</span>` : "";
    const alertMeta = reasons.length > 0
      ? `<span class="conv-alert-reason">${esc(reasons.join(" · "))}</span>`
      : "";
    const missTok = Number(c.totalMissTokens) || 0;
    const missColor = missTokensColor(missTok, { neutral: "var(--nc-muted)" });
    const missTag = missTok > 0
      ? `<span class="mono" style="color:${missColor};font-weight:${missTok >= 200000 ? "600" : "400"}" title="${t("本会话累计未命中 Token 总量 sum(token miss)", "Total uncached tokens across session sum(token miss)")}">Miss ${esc(fmtK(missTok))}</span>`
      : "";
    return `
      <button type="button" class="conv-opt ${isSelected ? "active" : ""}" data-cid="${esc(c.conversationId)}">
        <span class="conv-opt-title">${alertBadge}${curBadge}${esc(c.title)}${policyBadge}</span>
        <span class="conv-opt-meta">
          <span>${esc(kindTag)} · ${esc(c.conversationId.slice(0, 8))}</span>
          <span>${missTag}${missTag ? " · " : ""}${esc(kb)}${when ? ` · ${esc(when)}` : ""}</span>
        </span>
        ${alertMeta}
      </button>
    `;
  }).join("");

  listEl.querySelectorAll(".conv-opt[data-cid]").forEach((opt) => {
    opt.addEventListener("click", async () => {
      const cid = opt.getAttribute("data-cid");
      await selectConversation(cid, { manual: true });
    });
  });
}

function setConvDropdownOpen(open) {
  state.convPickerOpen = Boolean(open);
  const dd = document.getElementById("conv-dropdown");
  const btn = document.getElementById("conv-picker-btn");
  if (dd) dd.classList.toggle("hidden", !state.convPickerOpen);
  if (btn) btn.setAttribute("aria-expanded", String(state.convPickerOpen));
  if (state.convPickerOpen) {
    renderConvDropdown();
    const inp = document.getElementById("conv-search-input");
    if (inp) setTimeout(() => inp.focus(), 10);
  }
}

async function loadConversations() {
  const data = await fetchJson("/api/conversations");
  const list = data.conversations || [];
  state.conversations = list;
  const liveIframeCid =
    (window.sidecar && (window.sidecar.conversationId || window.sidecar.config?.conversationId)) ||
    urlParams.get("conversationId") ||
    "";
  if (liveIframeCid) {
    state.hostConversationId = liveIframeCid;
  } else if (data.hostConversationId) {
    state.hostConversationId = data.hostConversationId;
  }
  const firstPrimary = list.find((c) => !c.isSubagent) || list[0];
  if (!state.bootLoadedAt && firstPrimary?.updatedAt) {
    state.bootLoadedAt = firstPrimary.updatedAt;
  }
  if (!state.conversationId) {
    state.conversationId = state.hostConversationId || (firstPrimary ? firstPrimary.conversationId : "");
  }
  updatePickerHeader();
  if (state.convPickerOpen) {
    renderConvDropdown();
  }
}

async function selectConversation(cid, { manual = false } = {}) {
  if (!cid) return;
  state.conversationId = cid;
  state.selectedTurn = null;
  state.chartTrackFilter = null;
  state.chartRange = null;
  state.drillFilter = null;
  state.drillPageData = null;
  state.topPage = 1;
  state.topQuery = "";
  state.topPageData = null;
  state.deltaPage = 1;
  state.lastSeenUpdatedAt = "";
  if (manual) {
    state.autoFollowLatest = false;
    setConvDropdownOpen(false);
  }
  updatePickerHeader();
  await loadSession();
}
