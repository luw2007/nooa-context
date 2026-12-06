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
  palette: "default",
  paletteMenuOpen: false,
  lang: "zh",
  cfgScope: null,
  settingsOpen: false,
  globalConfig: null,
  focusedCard: { session: "req-card", global: "global-detail-card" },
  collapsedCards: {},
  chartFilters: { cached: true, miss: true, hit: true, break: true, compact: true },
  chartTrackFilter: null,
  chartRange: null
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

function t(zh, en) {
  return state.lang === "en" ? en : zh;
}

function shortModelName(model) {
  return String(model || "unknown").replace(/^gemini-4-/, "");
}

function trackTimer(track) {
  const ttl = Number(state.session?.thresholds?.ttlSeconds) || 300;
  const idle = track?.lastCreatedAt
    ? Math.max(0, Math.floor((Date.now() - new Date(track.lastCreatedAt).getTime()) / 1000))
    : NaN;
  if (!Number.isFinite(idle)) return { cold: true, label: "--" };
  const left = Math.max(0, ttl - idle);
  return { cold: idle >= ttl, label: idle >= ttl ? `cold ${Math.floor(idle / 60)}m` : `warm ${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}` };
}

function segLabel(seg) {
  if (!seg) return "";
  return state.lang === "en" ? (seg.labelEn || seg.labelZh || seg.key || "") : (seg.labelZh || seg.labelEn || seg.key || "");
}

function localizeAlertReason(reason) {
  const s = String(reason || "");
  if (state.lang !== "en") return s;
  let m = s.match(/^缓存断档\s*\((.+)\)$/);
  if (m) return `Cache break (${m[1]})`;
  m = s.match(/^缓存命中率低\s*\((.+)\)$/);
  if (m) return `Low cache hit (${m[1]})`;
  if (s === "已超软提醒线") return "Over notice line";
  m = s.match(/^履约未确认\s*\((\d+)次\)$/);
  if (m) return `Unacked signal (${m[1]}x)`;
  return s;
}

function langIconSvg() {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3.5h6M5 2v1.5M6.8 3.5c-.4 2.3-1.8 4.2-4.3 5.3M3.3 5.8c.8 1.2 2 2.2 3.5 3"/><path d="M8.5 14l2.7-6.5L14 14M9.4 11.8h3.7"/></svg>`;
}

function refreshIconSvg() {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.5v3h-3"/></svg>`;
}

function settingsIconSvg() {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.3"/><path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/></svg>`;
}

function chevronIconSvg() {
  return `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>`;
}

const COLOR_PALETTES = Object.freeze([
  { id: "default", zh: "NOOA 默认", en: "NOOA Default", dark: ["#121a26", "#10b981", "#f59e0b", "#38bdf8"], light: ["#ffffff", "#059669", "#d97706", "#0284c7"] },
  { id: "catppuccin", zh: "Catppuccin", en: "Catppuccin", dark: ["#1e1e2e", "#a6e3a1", "#f9e2af", "#89dceb"], light: ["#eff1f5", "#40a02b", "#df8e1d", "#04a5e5"] },
  { id: "tokyo-night", zh: "Tokyo Night", en: "Tokyo Night", dark: ["#1a1b26", "#73daca", "#e0af68", "#7dcfff"], light: ["#e1e2e7", "#387068", "#8c6c3e", "#007197"] },
  { id: "nord", zh: "Nord", en: "Nord", dark: ["#2e3440", "#8fbcbb", "#ebcb8b", "#88c0d0"], light: ["#eceff4", "#2e7d6b", "#b8862b", "#3b7ea1"] },
  { id: "gruvbox", zh: "Gruvbox", en: "Gruvbox", dark: ["#282828", "#8ec07c", "#fabd2f", "#83a598"], light: ["#fbf1c7", "#427b58", "#b57614", "#076678"] }
]);

function paletteIconSvg() {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2a6 6 0 1 0 0 12h1.2a1.6 1.6 0 0 0 1.2-2.7 1.3 1.3 0 0 1 1-2.1h.8A2.8 2.8 0 0 0 15 6.4C15 3.9 11.9 2 8 2z"/><circle cx="5.4" cy="6.4" r=".7" fill="currentColor" stroke="none"/><circle cx="8" cy="5" r=".7" fill="currentColor" stroke="none"/><circle cx="10.7" cy="6.2" r=".7" fill="currentColor" stroke="none"/><circle cx="5.2" cy="9.5" r=".7" fill="currentColor" stroke="none"/></svg>`;
}

function themeIconSvg(pref) {
  if (pref === "light") {
    return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>`;
  }
  if (pref === "dark") {
    return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.7 5.7 0 1 0 7 7z"/></svg>`;
  }
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none"/></svg>`;
}

function applyStaticI18n() {
  document.documentElement.lang = state.lang === "en" ? "en" : "zh-CN";
  const setText = (id, zh, en) => {
    const el = document.getElementById(id);
    if (el) el.textContent = t(zh, en);
  };
  const setTitle = (id, zh, en) => {
    const el = document.getElementById(id);
    if (el) el.title = t(zh, en);
  };

  setText("mode-session-btn", "当前会话", "Session");
  setText("mode-global-btn", "全局视图", "Global");

  const langBtn = document.getElementById("lang-toggle-btn");
  if (langBtn) {
    langBtn.innerHTML = langIconSvg();
    langBtn.title = t("语言：中文 · 点击切换为 English", "Language: English · Click to switch to 中文");
    langBtn.setAttribute("aria-label", langBtn.title);
  }
  const paletteBtn = document.getElementById("palette-toggle-btn");
  if (paletteBtn) {
    const curPal = COLOR_PALETTES.find((p) => p.id === state.palette) || COLOR_PALETTES[0];
    paletteBtn.innerHTML = paletteIconSvg();
    paletteBtn.title = t(`配色：${curPal.zh} · 点击切换`, `Palette: ${curPal.en} · Click to switch`);
    paletteBtn.setAttribute("aria-label", paletteBtn.title);
  }
  renderPaletteMenu();
  const settingsBtn = document.getElementById("settings-btn");
  if (settingsBtn) {
    settingsBtn.innerHTML = settingsIconSvg();
    settingsBtn.title = t("设置（水位线、策略与阈值）", "Settings (Watermark, Policy & Thresholds)");
    settingsBtn.setAttribute("aria-label", settingsBtn.title);
  }
  const refreshBtn = document.getElementById("refresh-btn");
  if (refreshBtn) {
    refreshBtn.innerHTML = refreshIconSvg();
    refreshBtn.title = t("刷新", "Refresh");
    refreshBtn.setAttribute("aria-label", refreshBtn.title);
  }

  setText("back-current-btn", "回当前", "Current");
  setText("open-ide-conv-btn", "主窗打开", "Open");
  setTitle("open-ide-conv-btn", "在 IDE 主窗口打开当前选中的历史会话", "Open selected conversation in IDE");
  const searchInput = document.getElementById("conv-search-input");
  if (searchInput) searchInput.placeholder = t("搜索会话标题或 ID...", "Search title or ID...");
  setText("conv-follow-btn", "跟随活跃", "Follow");
  setTitle(
    "conv-follow-btn",
    "默认关闭：锁定当前会话不自动替换；开启后自动跟随最新活跃主对话",
    "Off by default: stay pinned to current session; when on, auto-follow latest active conversation"
  );
  setText("conv-subagent-btn", "含子代理", "Subagents");
  setTitle("conv-subagent-btn", "显示或隐藏子代理对话", "Show or hide subagent conversations");

  setText("chart-card-title", "上下文与缓存趋势", "Context & Cache Trend");
  const sessionLegend = document.getElementById("session-chart-legend");
  if (sessionLegend) {
    const f = state.chartFilters || {};
    const items = [
      ["cached", "var(--nc-green)", "热缓存", "Cached", "", ""],
      ["miss", "var(--nc-amber)", "未命中", "Miss", "", ""],
      ["hit", "var(--nc-cyan)", "命中率", "Hit %", "含水位线（低于水位黄，掉零红）", "Includes watermark (amber below, red at 0%)"],
      ["break", "var(--nc-red)", "中断", "Break", "掉零标红，低于水位下降标黄", "Red at 0%, amber on drops below watermark"],
      ["compact", "var(--nc-purple)", "压缩", "Compact", "", ""]
    ];
    sessionLegend.innerHTML = items.map(([key, color, zh, en, tipZh, tipEn]) => {
      const on = f[key] !== false;
      const tipAttr = tipZh ? ` title="${esc(t(tipZh, tipEn))}"` : "";
      return `<button type="button" class="legend-item${on ? "" : " inactive"}" data-series="${key}" aria-pressed="${on}"${tipAttr}><i class="dot" style="background:${color}"></i>${t(zh, en)}</button>`;
    }).join("");
  }

  setText("tab-compose-btn", "构成", "Mix");
  if (!state.request?.found) {
    setText("req-card-title", "Turn -", "Turn -");
    setText("tab-diagnose-btn", "诊断", "Diagnose");
    setText("tab-delta-btn", "新增", "Delta");
    setText("tab-top-btn", "大体积", "Top");
    setText("tab-nooa-btn", "记忆", "Memory");
  }

  setText("global-chart-title", "跨会话峰值与命中", "Cross-Session Peak & Hit");
  const globalLegend = document.getElementById("global-chart-legend");
  if (globalLegend) {
    globalLegend.innerHTML = `
      <span><i class="dot" style="background:var(--nc-cyan)"></i>${t("增量归档", "Archived")}</span>
      <span><i class="dot" style="background:var(--nc-amber)"></i>${t("超提醒线", "Over Notice")}</span>
      <span><i class="dot" style="background:var(--nc-green)"></i>${t("稳态命中", "Warm Hit")}</span>
    `;
  }
  setText("global-detail-title", "会话巡检", "Sessions");
  setText("gtab-compare-btn", "对比", "Compare");
  if (!state.globalData) {
    setText("gtab-sessions-btn", "会话", "Sessions");
    setText("gtab-archives-btn", "归档", "Archives");
    setText("gtab-checkpoints-btn", "检查点", "CP");
  }

  setText("modal-copy-btn", "复制", "Copy");
  setText("modal-close-btn", "关闭", "Close");
  setText("settings-modal-title", "设置", "Settings");
  setText("settings-modal-close-btn", "关闭", "Close");
}

function applyLang(lang = state.lang, persist = false) {
  state.lang = lang === "en" ? "en" : "zh";
  if (persist) {
    try { localStorage.setItem("nooa-lang", state.lang); } catch {}
  }
  applyStaticI18n();
  applyTheme(state.themePref, false);
  updatePickerHeader();
  updateTtlPill();
  if (state.convPickerOpen) renderConvDropdown();
  if (state.session) {
    renderHero();
    renderChart();
    renderRequestPanel();
  }
  if (state.globalData) {
    renderGlobalView();
  }
  if (state.settingsOpen && typeof renderSettingsModal === "function") {
    renderSettingsModal();
  }
  syncAllCardStates();
}

function toggleLang() {
  applyLang(state.lang === "en" ? "zh" : "en", true);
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
    const label = normalized === "auto"
      ? t("跟随", "Auto")
      : normalized === "light"
        ? t("浅色", "Light")
        : t("深色", "Dark");
    const appMode = detectAppTheme() === "light" ? t("浅色", "Light") : t("深色", "Dark");
    btn.innerHTML = themeIconSvg(normalized);
    btn.title = normalized === "auto"
      ? t(`主题：跟随应用 (${appMode}) · 点击切换`, `Theme: Auto (${appMode}) · Click to switch`)
      : t(`主题：已固定为${label} · 点击切换`, `Theme: ${label} · Click to switch`);
    btn.setAttribute("aria-label", btn.title);
  }
  if (prevEffective !== state.effectiveTheme) {
    renderPaletteMenu();
    if (state.session) renderChart();
    if (state.globalData) renderGlobalChart(state.globalData.chartSessions || []);
  }
  if (state.settingsOpen && typeof renderSettingsModal === "function") {
    renderSettingsModal();
  }
}

function renderPaletteMenu() {
  const menu = document.getElementById("palette-menu");
  if (!menu) return;
  const modeKey = state.effectiveTheme === "light" ? "light" : "dark";
  menu.innerHTML = `
    <div class="palette-menu-head">
      <span>${t("配色方案", "Color Palette")}</span>
      <span class="mono">MIT</span>
    </div>
    ${COLOR_PALETTES.map((p) => {
      const active = p.id === state.palette;
      const swatches = p[modeKey].map((hex) => `<i class="palette-swatch" style="background:${hex}"></i>`).join("");
      return `<button type="button" class="palette-opt${active ? " active" : ""}" role="menuitemradio" aria-checked="${active}" data-palette-id="${p.id}">
        <span class="palette-opt-left">
          <span class="palette-swatches">${swatches}</span>
          <span>${esc(t(p.zh, p.en))}</span>
        </span>
        <span class="palette-check">${active ? "✓" : ""}</span>
      </button>`;
    }).join("")}
  `;
  menu.querySelectorAll("[data-palette-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyPalette(btn.getAttribute("data-palette-id"), true);
      setPaletteMenuOpen(false);
    });
  });
}

function setPaletteMenuOpen(open) {
  state.paletteMenuOpen = Boolean(open);
  const menu = document.getElementById("palette-menu");
  const btn = document.getElementById("palette-toggle-btn");
  if (menu) menu.classList.toggle("hidden", !state.paletteMenuOpen);
  if (btn) btn.setAttribute("aria-expanded", String(state.paletteMenuOpen));
  if (state.paletteMenuOpen) renderPaletteMenu();
}

function applyPalette(paletteId = state.palette, persist = false) {
  const match = COLOR_PALETTES.find((p) => p.id === paletteId) || COLOR_PALETTES[0];
  state.palette = match.id;
  if (match.id === "default") {
    document.documentElement.removeAttribute("data-palette");
  } else {
    document.documentElement.setAttribute("data-palette", match.id);
  }
  if (persist) {
    try { localStorage.setItem("nooa-palette", match.id); } catch {}
  }
  const btn = document.getElementById("palette-toggle-btn");
  if (btn) {
    btn.innerHTML = paletteIconSvg();
    btn.title = t(`配色：${match.zh} · 点击切换`, `Palette: ${match.en} · Click to switch`);
    btn.setAttribute("aria-label", btn.title);
  }
  renderPaletteMenu();
  if (state.session) renderChart();
  if (state.globalData) renderGlobalChart(state.globalData.chartSessions || []);
}

function hitRateColor(pct, watermark = 90, { zeroIsMuted = false } = {}) {
  const val = Number(pct) || 0;
  if (zeroIsMuted && val <= 0) return "var(--nc-muted)";
  const wm = Math.max(50, Math.min(100, Number(watermark) || 90));
  if (val >= wm) return "var(--nc-green)";
  if (val >= Math.max(70, wm - 10)) return "var(--nc-lime)";
  if (val >= 65) return "var(--nc-amber)";
  if (val >= 45) return "var(--nc-orange)";
  return "var(--nc-red)";
}

function contextPressureColor(activeTokens, envTokens, { unacked = false } = {}) {
  if (unacked) return "var(--nc-red)";
  const active = Number(activeTokens) || 0;
  const ref = Number(envTokens) > 0 ? Number(envTokens) : 250000;
  const ratio = ref > 0 ? active / ref : 0;
  if (ratio >= 1) return "var(--nc-red)";
  if (ratio >= 0.85) return "var(--nc-orange)";
  if (ratio >= 0.65 || active >= 150000) return "var(--nc-amber)";
  if (ratio >= 0.4) return "var(--nc-lime)";
  return "var(--nc-green)";
}

function missTokensColor(tokens, { neutral = "var(--nc-text)" } = {}) {
  const miss = Number(tokens) || 0;
  if (miss >= 1000000) return "var(--nc-red)";
  if (miss >= 500000) return "var(--nc-orange)";
  if (miss >= 250000) return "var(--nc-amber)";
  if (miss >= 100000) return "var(--nc-lime)";
  return neutral;
}

function cycleTheme() {
  const app = detectAppTheme();
  const opp = app === "dark" ? "light" : "dark";
  const next = state.themePref === "auto" ? opp : state.themePref === opp ? app : "auto";
  applyTheme(next, true);
}

function chartPalette() {
  const isLight = state.effectiveTheme === "light";
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
  const cv = (name, fb) => (cs ? cs.getPropertyValue(name).trim() : "") || fb;
  const green = cv("--nc-green", isLight ? "#059669" : "#10b981");
  const amber = cv("--nc-amber", isLight ? "#d97706" : "#f59e0b");
  return {
    axis: cv("--nc-border", isLight ? "#cbd5e1" : "#243247"),
    muted: cv("--nc-muted", isLight ? "#475569" : "#94a3b8"),
    activeLine: cv("--nc-text", isLight ? "#0f172a" : "#e2e8f0"),
    normalDot: cv("--nc-text", isLight ? "#334155" : "#e2e8f0"),
    cyan: cv("--nc-cyan", isLight ? "#0284c7" : "#38bdf8"),
    lime: cv("--nc-lime", isLight ? "#65a30d" : "#84cc16"),
    amber,
    orange: cv("--nc-orange", isLight ? "#ea580c" : "#f97316"),
    green,
    red: cv("--nc-red", isLight ? "#e11d48" : "#f43f5e"),
    purple: cv("--nc-purple", isLight ? "#7c3aed" : "#a78bfa"),
    cacheArea: `color-mix(in srgb, ${green} ${isLight ? "18%" : "22%"}, transparent)`,
    uncachedArea: `color-mix(in srgb, ${amber} ${isLight ? "24%" : "35%"}, transparent)`
  };
}

async function copyTextWithFeedback(btn, text, okLabel = t("已复制", "Copied")) {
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
    const orig = labelEl.textContent;
    labelEl.textContent = copied ? okLabel : t("复制失败", "Copy failed");
    setTimeout(() => {
      labelEl.textContent = orig;
    }, 1600);
  }
}

function buildCompactCommand(sessionData, diag) {
  const archTagsStr = (sessionData?.nooa?.archives || []).map((a) => a.tag).slice(0, 4).join(", ") || t("无", "none");
  const dupNames = (diag?.duplicateReads || []).map((d) => `${d.basename}×${d.count}`).slice(0, 4).join(", ");
  const cmdPrefix = "[/compact](slashCommand;compact)";
  if (state.lang === "en") {
    return dupNames
      ? `${cmdPrefix} Preserve goal and verified invariants, fold redundant reads (${dupNames}) based on NOOA archives [${archTagsStr}]`
      : `${cmdPrefix} Preserve goal and verified invariants based on NOOA archives [${archTagsStr}]`;
  }
  return dupNames
    ? `${cmdPrefix} 保留目标与已验证不变量，并依据 NOOA 归档 [${archTagsStr}] 折叠冗余读取 (${dupNames})`
    : `${cmdPrefix} 保留目标与已验证不变量，并依据 NOOA 归档 [${archTagsStr}]`;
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

function fmtTimeHHMM(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function fmtTimeHHMMSS(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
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
  const summary = state.session?.summary;
  const orchestrator = summary?.sessionMode === "orchestrator";
  const last = orchestrator && summary.incomingTrack?.lastCreatedAt
    ? { createdAt: summary.incomingTrack.lastCreatedAt }
    : turns[turns.length - 1];
  const ttlSeconds = state.session?.thresholds?.ttlSeconds || 300;
  pill.title = "";
  if (orchestrator) {
    const tracks = summary.tracks || [];
    pill.title = ["planner", "executor"].map((role) => `${role === "planner" ? "Plan" : "Exec"}: ${trackTimer(tracks.find((track) => track.role === role)).label}`).join(" · ");
    document.querySelectorAll(".track-tag[data-track]").forEach((el) => {
      const role = el.dataset.track;
      const track = tracks.find((item) => item.role === role);
      if (!track) return;
      const timer = trackTimer(track);
      const label = role === "planner" ? "Plan" : "Exec";
      el.title = `${label} · ${track.model || "unknown"} · ${fmtK(track.activeTokens)} · ${t("最新", "Last")} ${track.lastHitPct ?? "--"}% / ${t("稳态", "Warm")} ${track.warmHitPct ?? "--"}% · ${timer.label}`;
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
  const mm = String(Math.floor(remain / 60)).padStart(2, "0");
  const ss = String(remain % 60).padStart(2, "0");
  const ratio = ttlSeconds > 0 ? idleSec / ttlSeconds : 1;
  const nowCold = idleSec >= ttlSeconds;
  if (ratio < 0.35) {
    pill.className = "pill pill-warm";
    pill.textContent = `TTL ${mm}:${ss}`;
  } else if (ratio < 0.6) {
    pill.className = "pill pill-ttl-mild";
    pill.textContent = `TTL ${mm}:${ss}`;
  } else if (ratio < 0.8) {
    pill.className = "pill pill-partial";
    pill.textContent = `TTL ${mm}:${ss}`;
  } else if (!nowCold) {
    pill.className = "pill pill-ttl-urgent";
    pill.textContent = t(`TTL ${mm}:${ss} 预警`, `TTL ${mm}:${ss} Warn`);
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
