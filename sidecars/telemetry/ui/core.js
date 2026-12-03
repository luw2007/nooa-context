const urlParams = new URLSearchParams(window.location.search);
const initialIframeCid = (window.sidecar && window.sidecar.conversationId) || urlParams.get("conversationId") || "";
const state = {
  mode: "session",
  conversationId: initialIframeCid,
  hostConversationId: initialIframeCid,
  conversations: [],
  convPickerOpen: false,
  convSearch: "",
  showSubagents: false,
  autoFollowLatest: false,
  bootLoadedAt: "",
  lastSeenUpdatedAt: "",
  session: null,
  selectedTurn: null,
  request: null,
  activeTab: "compose",
  drillFilter: null,
  drillPageData: null,
  topPage: 1,
  topSort: "tokens",
  topQuery: "",
  topPageData: null,
  deltaPage: 1,
  globalData: null,
  globalTab: "sessions",
  themePref: "auto",
  effectiveTheme: "dark",
  cfgScope: null,
  focusedCard: { session: "req-card", global: "global-detail-card" },
  collapsedCards: {}
};
let searchTimer = null;

function detectAppTheme() {
  const hostBg = document.documentElement.style.getPropertyValue("--background").trim();
  if (hostBg) {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;color:var(--background)";
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = c.startsWith("color(") ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return lum < 0.5 ? "dark" : "light";
    }
  }
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
    ? "light"
    : "dark";
}

function themeIconSvg(pref) {
  if (pref === "light") {
    return `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>`;
  }
  if (pref === "dark") {
    return `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.7 5.7 0 1 0 7 7z"/></svg>`;
  }
  return `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none"/></svg>`;
}

function applyTheme(pref = state.themePref, persist = false) {
  const normalized = pref === "light" || pref === "dark" ? pref : "auto";
  const prevEffective = state.effectiveTheme;
  state.themePref = normalized;
  state.effectiveTheme = normalized === "auto" ? detectAppTheme() : normalized;
  document.documentElement.setAttribute("data-theme", state.effectiveTheme);
  if (persist) {
    try { localStorage.setItem("nooa-theme-pref", normalized); } catch {}
  }
  const btn = document.getElementById("theme-toggle-btn");
  if (btn) {
    const label = normalized === "auto" ? "跟随" : normalized === "light" ? "浅色" : "深色";
    const appMode = detectAppTheme() === "light" ? "浅色" : "深色";
    btn.innerHTML = `${themeIconSvg(normalized)}<span>${label}</span>`;
    btn.title = normalized === "auto"
      ? `主题：跟随应用 (${appMode}) · 点击切换`
      : `主题：已固定为${label} · 点击切换`;
  }
  if (prevEffective !== state.effectiveTheme) {
    if (state.session) renderChart();
    if (state.globalData) renderGlobalChart(state.globalData.chartSessions || []);
  }
}

function cycleTheme() {
  const app = detectAppTheme();
  const opp = app === "dark" ? "light" : "dark";
  const next = state.themePref === "auto" ? opp : state.themePref === opp ? app : "auto";
  applyTheme(next, true);
}

function chartPalette() {
  if (state.effectiveTheme === "light") {
    return {
      axis: "#cbd5e1",
      muted: "#475569",
      activeLine: "#0f172a",
      normalDot: "#334155",
      cyan: "#0284c7",
      amber: "#d97706",
      green: "#059669",
      red: "#e11d48",
      purple: "#7c3aed",
      cacheArea: "rgba(5,150,105,0.18)",
      uncachedArea: "rgba(217,119,6,0.24)"
    };
  }
  return {
    axis: "#243247",
    muted: "#94a3b8",
    activeLine: "#e2e8f0",
    normalDot: "#e2e8f0",
    cyan: "#38bdf8",
    amber: "#f59e0b",
    green: "#10b981",
    red: "#f43f5e",
    purple: "#a78bfa",
    cacheArea: "rgba(16,185,129,0.22)",
    uncachedArea: "rgba(245,158,11,0.35)"
  };
}

async function copyTextWithFeedback(btn, text, okLabel = "已复制") {
  if (!text) return;
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {}
  if (!copied) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand("copy");
      ta.remove();
    } catch {}
  }
  if (btn) {
    const labelEl = btn.querySelector(".btn-label") || btn;
    const orig = btn.getAttribute("data-orig") || labelEl.textContent;
    btn.setAttribute("data-orig", orig);
    labelEl.textContent = copied ? okLabel : "复制失败";
    setTimeout(() => {
      labelEl.textContent = orig;
    }, 1600);
  }
}

function buildCompactCommand(sessionData, diag) {
  const archTagsStr = (sessionData?.nooa?.archives || []).map((a) => a.tag).slice(0, 4).join(", ") || "无";
  const dupNames = (diag?.duplicateReads || []).map((d) => `${d.basename}×${d.count}`).slice(0, 4).join(", ");
  return dupNames
    ? `/compact 保留目标与已验证不变量，并依据 NOOA 归档 [${archTagsStr}] 折叠冗余读取 (${dupNames})`
    : `/compact 保留目标与已验证不变量，并依据 NOOA 归档 [${archTagsStr}]`;
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtK(n) {
  if (n == null || !Number.isFinite(n)) return "-";
  const abs = Math.abs(n);
  if (abs >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
  if (abs >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

async function fetchJson(url) {
  const sidecarToken = urlParams.get("token") || "";
  const headers = sidecarToken ? { "X-Sidecar-Token": sidecarToken } : {};
  let targetUrl = url;
  if (sidecarToken && !(window.sidecar && window.sidecar.fetch)) {
    const sep = url.includes("?") ? "&" : "?";
    targetUrl = `${url}${sep}token=${encodeURIComponent(sidecarToken)}`;
  }
  const fetcher = window.sidecar && window.sidecar.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await fetcher(targetUrl, { method: "GET", headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function postJson(url, body) {
  const sidecarToken = urlParams.get("token") || "";
  const headers = { "Content-Type": "application/json" };
  if (sidecarToken) headers["X-Sidecar-Token"] = sidecarToken;
  let targetUrl = url;
  if (sidecarToken && !(window.sidecar && window.sidecar.fetch)) {
    const sep = url.includes("?") ? "&" : "?";
    targetUrl = `${url}${sep}token=${encodeURIComponent(sidecarToken)}`;
  }
  const fetcher = window.sidecar && window.sidecar.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await fetcher(targetUrl, { method: "POST", headers, body: JSON.stringify(body || {}) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function updateTtlPill() {
  const pill = document.getElementById("ttl-pill");
  const turns = state.session?.turns || [];
  const last = turns[turns.length - 1];
  const ttlSeconds = state.session?.thresholds?.ttlSeconds || 300;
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
  const mm = String(Math.floor(remain / 60)).padStart(2, "0");
  const ss = String(remain % 60).padStart(2, "0");
  const nowCold = idleSec >= ttlSeconds;
  if (idleSec < Math.floor(ttlSeconds * 0.6)) {
    pill.className = "pill pill-warm";
    pill.textContent = `TTL ${mm}:${ss}`;
  } else if (!nowCold) {
    pill.className = "pill pill-partial";
    pill.textContent = `TTL ${mm}:${ss} 预警`;
  } else {
    const mins = Math.floor(idleSec / 60);
    pill.className = "pill pill-cold-win";
    pill.textContent = `TTL 已冷 (${mins}m)`;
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
  const alertReasons = Array.isArray(liveAlert?.reasons) ? liveAlert.reasons : [];
  const alertPrefix = alertReasons.length > 0 ? "❗ " : "";
  const alertTitleLine = alertReasons.length > 0 ? `\n提醒: ${alertReasons.join(" · ")}` : "";

  if (current) {
    const prefix = viewingOther ? "[查看其他] " : (current.isSubagent ? "[Subagent] " : "");
    labelEl.textContent = `${alertPrefix}${prefix}${current.title}`;
    labelEl.title = `${current.title}\n${current.conversationId}${alertTitleLine}`;
  } else if (state.conversationId) {
    labelEl.textContent = `${alertPrefix}${viewingOther ? "[查看其他] " : "当前对话 "} (${state.conversationId.slice(0, 8)})`;
    labelEl.title = `${state.conversationId}${alertTitleLine}`;
  } else {
    labelEl.textContent = "暂无本地对话";
    labelEl.title = "";
  }

  if (pickerBtn) pickerBtn.classList.toggle("viewing-other", viewingOther);
  if (backBtn) {
    backBtn.classList.toggle("hidden", !viewingOther);
    if (viewingOther) {
      const anchorMeta = state.conversations.find((c) => c.conversationId === anchorCid);
      backBtn.title = anchorMeta
        ? `一键切回当前活跃会话：${anchorMeta.title}`
        : `一键切回当前活跃会话 (${anchorCid.slice(0, 8)})`;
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
    listEl.innerHTML = `<div class="empty">无匹配会话（可尝试勾选“含子代理”）</div>`;
    return;
  }

  listEl.innerHTML = filtered.map((c) => {
    const isSelected = c.conversationId === state.conversationId;
    const isHostCurrent = Boolean(anchorCid && c.conversationId === anchorCid);
    const when = c.updatedAt ? c.updatedAt.slice(5, 16).replace("T", " ") : "";
    const kb = c.fileBytes ? `${Math.max(1, Math.round(c.fileBytes / 1024))} KB` : "新会话";
    const kindTag = c.isSubagent ? "Subagent" : c.product;
    const curBadge = isHostCurrent ? `<span class="conv-cur-badge">当前会话</span>` : "";
    const reasons = Array.isArray(c.alert?.reasons) ? c.alert.reasons : [];
    const alertBadge = reasons.length > 0
      ? `<span class="conv-alert-badge" title="${esc(reasons.join(" · "))}">❗</span>`
      : "";
    const policyBadge = c.hasSessionOverride ? `<span class="scope-pill">独立策略</span>` : "";
    const alertMeta = reasons.length > 0
      ? `<span class="conv-alert-reason">${esc(reasons.join(" · "))}</span>`
      : "";
    const missTok = Number(c.totalMissTokens) || 0;
    const missColor = missTok >= 500000 ? "var(--nc-red)" : (missTok >= 200000 ? "var(--nc-amber)" : "var(--nc-muted)");
    const missTag = missTok > 0
      ? `<span class="mono" style="color:${missColor};font-weight:${missTok >= 200000 ? "600" : "400"}" title="本会话累计未命中 Token 总量 sum(token miss)">Miss ${esc(fmtK(missTok))}</span>`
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
