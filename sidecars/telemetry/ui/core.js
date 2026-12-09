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
  globalRange: "7d",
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

function fmtTtlShort(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const mins = s / 60;
  if (s % 60 === 0) return `${mins}m`;
  if (s % 30 === 0) return `${mins.toFixed(1)}m`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

function fmtCountdown(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function trackTimer(track) {
  const ttl = Number(track?.ttlSeconds) || Number(state.session?.thresholds?.ttlSeconds) || 300;
  const idle = track?.lastCreatedAt
    ? Math.max(0, Math.floor((Date.now() - new Date(track.lastCreatedAt).getTime()) / 1000))
    : NaN;
  if (!Number.isFinite(idle)) return { cold: true, label: "--" };
  const left = Math.max(0, ttl - idle);
  return {
    cold: idle >= ttl,
    label: idle >= ttl
      ? t(`已冷 ${Math.floor(idle / 60)}m`, `cold ${Math.floor(idle / 60)}m`)
      : t(`热态 ${fmtCountdown(left)}`, `warm ${fmtCountdown(left)}`)
  };
}

function roleName(role) {
  if (role === "planner") return t("规划", "Plan");
  if (role === "executor") return t("执行", "Exec");
  return t("单轨", "Single");
}

function localizeTransition(tr) {
  if (!tr) return "";
  if (tr === "manual_model_switch") return t("手动切换模型", "Model switch");
  if (tr === "orchestrator_handoff") return t("规划↔执行交接", "Plan↔Exec handoff");
  if (tr === "executor_model_change") return t("执行模型变更", "Executor model change");
  if (tr === "implicit_model_switch") return t("模型切换", "Model switch");
  return tr;
}

function segLabel(seg) {
  if (!seg) return "";
  return state.lang === "en" ? (seg.labelEn || seg.labelZh || seg.key || "") : (seg.labelZh || seg.labelEn || seg.key || "");
}

function localizeAlertReason(reason) {
  const s = String(reason || "");
  if (state.lang !== "en") return s;
  let m = s.match(/^缓存断档[（(](.+)[)）]$/);
  if (m) return `Cache break (${m[1]})`;
  m = s.match(/^缓存命中率低[（(](.+)[)）]$/);
  if (m) return `Low cache hit (${m[1]})`;
  if (s === "已超软提醒线") return "Over soft notice";
  m = s.match(/^(?:履约未确认|提醒未响应)[（(](\d+)\s*次[)）]$/);
  if (m) return `Unacknowledged signal (${m[1]}x)`;
  return s;
}

function formatAlertReasons(alertObj) {
  if (!alertObj) return [];
  if (state.lang === "en" && Array.isArray(alertObj.reasonsEn) && alertObj.reasonsEn.length > 0) {
    return alertObj.reasonsEn;
  }
  return Array.isArray(alertObj.reasons) ? alertObj.reasons.map(localizeAlertReason) : [];
}

const SVG_NS = "http://www.w3.org/2000/svg";

function appendChildSafe(parent, child) {
  if (child == null || child === false || child === true) return;
  if (Array.isArray(child)) {
    for (const item of child) appendChildSafe(parent, item);
    return;
  }
  if (child instanceof Node) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(document.createTextNode(String(child)));
}

function applyProps(el, props) {
  if (!props || typeof props !== "object") return;
  for (const [key, val] of Object.entries(props)) {
    if (val == null || val === false) continue;
    if (key === "style" && typeof val === "object") {
      for (const [sk, sv] of Object.entries(val)) {
        if (sv != null && sv !== "") el.style.setProperty(sk, String(sv));
      }
    } else if (key === "class" || key === "className") {
      if (val) el.setAttribute("class", String(val));
    } else if (key === "checked" && "checked" in el) {
      el.checked = Boolean(val);
    } else if (key === "disabled" && "disabled" in el) {
      el.disabled = Boolean(val);
    } else if (key === "selected" && "selected" in el) {
      el.selected = Boolean(val);
    } else if (key === "value" && "value" in el && !(el instanceof SVGElement)) {
      el.value = String(val);
    } else if (val === true) {
      el.setAttribute(key, "");
    } else {
      el.setAttribute(key, String(val));
    }
  }
}

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  applyProps(el, props);
  appendChildSafe(el, children);
  return el;
}

function svgEl(tag, props, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  applyProps(el, props);
  appendChildSafe(el, children);
  return el;
}

function mount(el, ...children) {
  if (!el) return;
  const frag = document.createDocumentFragment();
  appendChildSafe(frag, children);
  el.replaceChildren(frag);
}

function langIconSvg() {
  return svgEl(
    "svg",
    { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M2 3.5h6M5 2v1.5M6.8 3.5c-.4 2.3-1.8 4.2-4.3 5.3M3.3 5.8c.8 1.2 2 2.2 3.5 3" }),
    svgEl("path", { d: "M8.5 14l2.7-6.5L14 14M9.4 11.8h3.7" })
  );
}

function refreshIconSvg() {
  return svgEl(
    "svg",
    { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M13.5 8a5.5 5.5 0 1 1-1.4-3.7" }),
    svgEl("path", { d: "M13.5 2.5v3h-3" })
  );
}

function settingsIconSvg() {
  return svgEl(
    "svg",
    { width: "13", height: "13", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" }),
    svgEl("circle", { cx: "12", cy: "12", r: "3" })
  );
}

function chevronIconSvg() {
  return svgEl(
    "svg",
    { width: "12", height: "12", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M4 10l4-4 4 4" })
  );
}

const COLOR_PALETTES = Object.freeze([
  { id: "default", zh: "NOOA 默认", en: "NOOA Default", dark: ["#121a26", "#10b981", "#f59e0b", "#38bdf8"], light: ["#ffffff", "#059669", "#d97706", "#0284c7"] },
  { id: "catppuccin", zh: "Catppuccin", en: "Catppuccin", dark: ["#1e1e2e", "#a6e3a1", "#f9e2af", "#89dceb"], light: ["#eff1f5", "#40a02b", "#df8e1d", "#04a5e5"] },
  { id: "tokyo-night", zh: "Tokyo Night", en: "Tokyo Night", dark: ["#1a1b26", "#73daca", "#e0af68", "#7dcfff"], light: ["#e1e2e7", "#387068", "#8c6c3e", "#007197"] },
  { id: "nord", zh: "Nord", en: "Nord", dark: ["#2e3440", "#8fbcbb", "#ebcb8b", "#88c0d0"], light: ["#eceff4", "#2e7d6b", "#b8862b", "#3b7ea1"] },
  { id: "gruvbox", zh: "Gruvbox", en: "Gruvbox", dark: ["#282828", "#8ec07c", "#fabd2f", "#83a598"], light: ["#fbf1c7", "#427b58", "#b57614", "#076678"] }
]);

function paletteIconSvg() {
  return svgEl(
    "svg",
    { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.45", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M8 2a6 6 0 1 0 0 12h1.2a1.6 1.6 0 0 0 1.2-2.7 1.3 1.3 0 0 1 1-2.1h.8A2.8 2.8 0 0 0 15 6.4C15 3.9 11.9 2 8 2z" }),
    svgEl("circle", { cx: "5.4", cy: "6.4", r: ".7", fill: "currentColor", stroke: "none" }),
    svgEl("circle", { cx: "8", cy: "5", r: ".7", fill: "currentColor", stroke: "none" }),
    svgEl("circle", { cx: "10.7", cy: "6.2", r: ".7", fill: "currentColor", stroke: "none" }),
    svgEl("circle", { cx: "5.2", cy: "9.5", r: ".7", fill: "currentColor", stroke: "none" })
  );
}

function themeIconSvg(pref) {
  if (pref === "light") {
    return svgEl(
      "svg",
      { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "aria-hidden": "true" },
      svgEl("circle", { cx: "8", cy: "8", r: "3.2" }),
      svgEl("path", { d: "M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" })
    );
  }
  if (pref === "dark") {
    return svgEl(
      "svg",
      { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "aria-hidden": "true" },
      svgEl("path", { d: "M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.7 5.7 0 1 0 7 7z" })
    );
  }
  return svgEl(
    "svg",
    { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "aria-hidden": "true" },
    svgEl("circle", { cx: "8", cy: "8", r: "5.5" }),
    svgEl("path", { d: "M8 2.5a5.5 5.5 0 0 1 0 11z", fill: "currentColor", stroke: "none" })
  );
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
    mount(langBtn, langIconSvg());
    langBtn.title = t("当前语言：简体中文（点击切换英文）", "Language: English (Click to switch to Chinese)");
    langBtn.setAttribute("aria-label", langBtn.title);
  }
  syncAppearanceBtn();
  renderPaletteMenu();
  const settingsBtn = document.getElementById("settings-btn");
  if (settingsBtn) {
    mount(settingsBtn, settingsIconSvg());
    settingsBtn.title = t("设置（水位线、策略与阈值）", "Settings (Watermark, Policy & Thresholds)");
    settingsBtn.setAttribute("aria-label", settingsBtn.title);
  }
  const refreshBtn = document.getElementById("refresh-btn");
  if (refreshBtn) {
    mount(refreshBtn, refreshIconSvg());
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
    mount(
      sessionLegend,
      items.map(([key, color, zh, en, tipZh, tipEn]) => {
        const on = f[key] !== false;
        return h(
          "button",
          {
            type: "button",
            class: `legend-item${on ? "" : " inactive"}`,
            "data-series": key,
            "aria-pressed": String(on),
            title: tipZh ? t(tipZh, tipEn) : null
          },
          h("i", { class: "dot", style: `background:${color}` }),
          t(zh, en)
        );
      })
    );
  }

  setText("tab-compose-btn", "构成", "Mix");
  if (!state.request?.found) {
    setText("req-card-title", "轮次 -", "Turn -");
    setText("tab-diagnose-btn", "诊断", "Diagnose");
    setText("tab-delta-btn", "新增", "Delta");
    setText("tab-top-btn", "大体积", "Top");
    setText("tab-nooa-btn", "记忆", "Memory");
  }

  setText("global-range-label", "范围", "Range");
  setText("global-range-24h", "最近24h", "Last 24h");
  setText("global-range-today", "今天", "Today");
  setText("global-range-7d", "7天", "7 Days");
  setText("global-range-hint", "最多 7 天", "Max 7d");
  setText("global-chart-title", "跨会话峰值与命中", "Cross-Session Peak & Hit");
  const globalLegend = document.getElementById("global-chart-legend");
  if (globalLegend) {
    mount(
      globalLegend,
      h("span", null, h("i", { class: "dot", style: "background:var(--nc-cyan)" }), t("增量归档", "Archived")),
      h("span", null, h("i", { class: "dot", style: "background:var(--nc-amber)" }), t("超提醒线", "Over Notice")),
      h("span", null, h("i", { class: "dot", style: "background:var(--nc-green)" }), t("稳态命中", "Warm Hit"))
    );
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
    postJson("/api/config", { scope: "global", lang: state.lang }).catch(() => {});
  }
  applyStaticI18n();
  applyTheme(state.themePref, false);
  updatePickerHeader();
  updateTtlPill();
  if (state.convPickerOpen) renderConvDropdown();
  if (state.session) {
    renderHero();
    renderChart();
    if (state.drillFilter?.category === "system_prefix" && typeof fetchDrillPage === "function") {
      fetchDrillPage();
    } else {
      renderRequestPanel();
    }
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

function syncAppearanceBtn() {
  const btn = document.getElementById("theme-toggle-btn");
  if (!btn) return;
  const curPal = COLOR_PALETTES.find((p) => p.id === state.palette) || COLOR_PALETTES[0];
  const modeLabel = state.themePref === "auto"
    ? t(`跟随(${detectAppTheme() === "light" ? "浅色" : "深色"})`, `Auto (${detectAppTheme() === "light" ? "Light" : "Dark"})`)
    : state.themePref === "light"
      ? t("浅色", "Light")
      : t("深色", "Dark");
  mount(btn, paletteIconSvg());
  btn.title = t(`外观：${modeLabel} · ${curPal.zh} · 点击切换`, `Appearance: ${modeLabel} · ${curPal.en} · Click to switch`);
  btn.setAttribute("aria-label", btn.title);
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
  syncAppearanceBtn();
  renderPaletteMenu();
  if (prevEffective !== state.effectiveTheme) {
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
  const modes = [
    ["auto", "跟随", "Auto"],
    ["light", "浅色", "Light"],
    ["dark", "深色", "Dark"]
  ];
  mount(
    menu,
    h(
      "div",
      { class: "theme-mode-row", role: "group", "aria-label": t("外观模式", "Theme Mode") },
      modes.map(([pref, zh, en]) => {
        const active = state.themePref === pref;
        return h(
          "button",
          {
            type: "button",
            class: `theme-mode-btn${active ? " active" : ""}`,
            "aria-pressed": String(active),
            "data-theme-pref": pref
          },
          themeIconSvg(pref),
          h("span", null, t(zh, en))
        );
      })
    ),
    h(
      "div",
      { class: "palette-menu-head" },
      h("span", null, t("配色方案", "Color Palette")),
      h("span", { class: "mono" }, t("开源配色", "MIT"))
    ),
    COLOR_PALETTES.map((p) => {
      const active = p.id === state.palette;
      return h(
        "button",
        {
          type: "button",
          class: `palette-opt${active ? " active" : ""}`,
          role: "menuitemradio",
          "aria-checked": String(active),
          "data-palette-id": p.id
        },
        h(
          "span",
          { class: "palette-opt-left" },
          h(
            "span",
            { class: "palette-swatches" },
            p[modeKey].map((hex) => h("i", { class: "palette-swatch", style: `background:${hex}` }))
          ),
          h("span", null, t(p.zh, p.en))
        ),
        h("span", { class: "palette-check" }, active ? "✓" : "")
      );
    })
  );
  menu.querySelectorAll("[data-theme-pref]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyTheme(btn.getAttribute("data-theme-pref"), true);
    });
  });
  menu.querySelectorAll("[data-palette-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyPalette(btn.getAttribute("data-palette-id"), true);
    });
  });
}

function setPaletteMenuOpen(open) {
  state.paletteMenuOpen = Boolean(open);
  const menu = document.getElementById("palette-menu");
  const btn = document.getElementById("theme-toggle-btn");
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
  syncAppearanceBtn();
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

function formatCheckpointModalText(cp) {
  if (!cp) return "";
  const p = cp.payload && typeof cp.payload === "object" ? cp.payload : {};
  const invariants = Array.isArray(p.verified_invariants) ? p.verified_invariants : (cp.verifiedInvariants || []);
  const ruledOut = Array.isArray(p.ruled_out) ? p.ruled_out : (cp.ruledOut || []);
  const changedFiles = Array.isArray(p.changed_files) ? p.changed_files : (cp.changedFiles || []);
  const archiveTags = Array.isArray(p.archive_tags) ? p.archive_tags : (cp.archiveTags || []);
  const nextAction = p.next_action || cp.nextAction || "";
  return [
    `${t("[目标]", "[Goal]")}\n${cp.goal || p.goal || ""}`,
    invariants.length ? `${t("[已验证不变量]", "[Verified Invariants]")}\n${invariants.map((v) => `- ${v}`).join("\n")}` : "",
    ruledOut.length ? `${t("[已排除路径]", "[Ruled Out]")}\n${ruledOut.map((v) => `- ${v}`).join("\n")}` : "",
    changedFiles.length ? `${t("[已修改文件]", "[Changed Files]")}\n${changedFiles.map((v) => `- ${v}`).join("\n")}` : "",
    archiveTags.length ? `${t("[关联归档标签]", "[Archive Tags]")}\n${archiveTags.join(", ")}` : "",
    nextAction ? `${t("[下一步行动]", "[Next Action]")}\n${nextAction}` : ""
  ].filter(Boolean).join("\n\n");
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
