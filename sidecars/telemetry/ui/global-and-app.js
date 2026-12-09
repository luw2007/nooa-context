let globalLoadSeq = 0;

async function setMode(mode) {
  setConvDropdownOpen(false);
  state.mode = mode;
  document.getElementById("mode-session-btn").classList.toggle("active", mode === "session");
  document.getElementById("mode-global-btn").classList.toggle("active", mode === "global");
  document.getElementById("session-view").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-view").classList.toggle("hidden", mode !== "global");
  document.getElementById("conv-picker-wrap").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-range-bar").classList.toggle("hidden", mode !== "global");
  document.getElementById("ttl-pill").classList.toggle("hidden", mode !== "session");
  document.getElementById("global-health-pill").classList.toggle("hidden", mode !== "global");
  if (mode === "global") {
    syncGlobalRangeBar();
    await loadGlobal();
  }
}

async function jumpToSession(cid) {
  if (!cid) return;
  await setMode("session");
  await selectConversation(cid, { manual: true });
}

async function loadGlobal() {
  const reqSeq = ++globalLoadSeq;
  const globalView = document.getElementById("global-view");
  const roiCard = document.getElementById("global-roi-card");
  if (!state.globalData) {
    mount(
      roiCard,
      h("div", { class: "empty" }, t("正在汇总本地会话与归档数据库...", "Aggregating local sessions and archive store..."))
    );
  } else if (globalView) {
    globalView.classList.add("is-loading");
  }
  try {
    const q = new URLSearchParams({ range: state.globalRange });
    const [globalRes, cfgRes] = await Promise.all([
      fetchJson(`/api/global?${q.toString()}`),
      state.globalConfig ? Promise.resolve(state.globalConfig) : fetchJson("/api/config").catch(() => null)
    ]);
    if (reqSeq !== globalLoadSeq) return;
    if (cfgRes) state.globalConfig = cfgRes;
    state.globalData = globalRes;
    renderGlobalView();
  } catch (err) {
    if (reqSeq !== globalLoadSeq) return;
    mount(
      roiCard,
      h(
        "div",
        { class: "empty", style: "text-align:left;padding:6px 4px;line-height:1.5;" },
        h(
          "div",
          { style: "color:var(--nc-amber);font-weight:600;margin-bottom:4px;" },
          `${t("全局视图数据加载失败", "Failed to load Global view")} (${err?.message || "unknown"})`
        ),
        h(
          "div",
          null,
          t("若刚更新插件代码，后台侧边栏进程可能仍在运行旧版本路由：请在插件管理面板重新开关一次插件或重启窗口。", "If the plugin was just updated, toggle NOOA Context in Plugins Manager or reload the window to restart the sidecar.")
        ),
        h("div", { style: "margin-top:8px;" }, h("button", { id: "global-retry-btn" }, t("重试加载", "Retry")))
      )
    );
    mount(document.getElementById("global-chart-wrap"), h("div", { class: "empty" }, t("等待全局数据响应", "Waiting for /api/global")));
    mount(document.getElementById("global-detail-body"), h("div", { class: "empty" }, t("暂无明细", "No details")));
    const retryBtn = document.getElementById("global-retry-btn");
    if (retryBtn) retryBtn.addEventListener("click", () => loadGlobal());
  } finally {
    if (reqSeq === globalLoadSeq && globalView) {
      globalView.classList.remove("is-loading");
    }
  }
}

async function selectTurn(turnIndex) {
  state.selectedTurn = turnIndex;
  state.topPage = 1;
  state.topPageData = null;
  state.deltaPage = 1;
  renderChart();
  const q = new URLSearchParams({ conversationId: state.conversationId, turn: String(turnIndex) });
  state.request = await fetchJson(`/api/request?${q.toString()}`);
  if (state.drillFilter) {
    state.drillFilter.page = 1;
    await fetchDrillPage();
    return;
  }
  renderRequestPanel();
}

async function loadSession() {
  const requestedCid = state.conversationId;
  const q = requestedCid ? `?conversationId=${encodeURIComponent(requestedCid)}` : "";
  const sess = await fetchJson(`/api/session${q}`);
  if (requestedCid && state.conversationId !== requestedCid) return;
  state.session = sess;
  if (!state.conversationId) {
    state.conversationId = state.session.conversationId || "";
  }
  const curMeta = state.conversations.find((c) => c.conversationId === state.conversationId);
  if (curMeta?.updatedAt) state.lastSeenUpdatedAt = curMeta.updatedAt;
  const turns = state.session.turns || [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1].turnIndex : null;
  if (!state.selectedTurn || !turns.some((t) => t.turnIndex === state.selectedTurn)) {
    state.selectedTurn = latestTurn;
  }
  updatePickerHeader();
  updateTtlPill();
  state.cfgScope = state.session?.nooa?.config?.hasSessionOverride ? "session" : null;
  renderHero();
  renderChart();
  syncAllCardStates();
  if (state.selectedTurn) {
    await selectTurn(state.selectedTurn);
  } else {
    state.request = null;
    renderRequestPanel();
  }
  renderHero();
}

document.getElementById("mode-session-btn").addEventListener("click", () => setMode("session"));
document.getElementById("mode-global-btn").addEventListener("click", () => setMode("global"));
document.getElementById("lang-toggle-btn").addEventListener("click", toggleLang);
document.getElementById("theme-toggle-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  if (state.convPickerOpen) setConvDropdownOpen(false);
  setPaletteMenuOpen(!state.paletteMenuOpen);
});
document.getElementById("settings-btn").addEventListener("click", () => openSettingsModal());
document.getElementById("settings-modal-close-btn").addEventListener("click", closeSettingsModal);
document.getElementById("settings-modal-backdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeSettingsModal();
});

function bindCollapsibleContainers(rootEl) {
  if (!rootEl) return;
  rootEl.addEventListener("click", (e) => {
    if (e.target.closest(".tab-bar, .tab-bar-4, .env-preset-btn")) return;
    const headEl = e.target.closest("[data-card-head]");
    if (headEl) {
      const cid = headEl.getAttribute("data-card-head");
      if (cid) toggleCardCollapse(cid);
    }
  });
}
bindCollapsibleContainers(document.getElementById("session-view"));
bindCollapsibleContainers(document.getElementById("global-view"));

try {
  const savedMap = JSON.parse(localStorage.getItem("nooa-collapsed-cards") || "{}");
  if (savedMap && typeof savedMap === "object") {
    state.collapsedCards = savedMap;
  }
  if (state.collapsedCards["chart-card"] === undefined && localStorage.getItem("nooa-chart-collapsed") === "1") {
    state.collapsedCards["chart-card"] = true;
  }
} catch {}
syncAllCardStates();

let savedLang = "";
try { savedLang = localStorage.getItem("nooa-lang") || ""; } catch {}
if (savedLang !== "zh" && savedLang !== "en") {
  const navLang = String((typeof navigator !== "undefined" && navigator.language) || "").toLowerCase();
  savedLang = navLang.startsWith("zh") ? "zh" : "en";
}
let savedThemePref = "auto";
try { savedThemePref = localStorage.getItem("nooa-theme-pref") || "auto"; } catch {}
let savedPalette = "default";
try { savedPalette = localStorage.getItem("nooa-palette") || "default"; } catch {}
let savedGlobalRange = urlParams.get("range") || "";
if (!savedGlobalRange) {
  try { savedGlobalRange = localStorage.getItem("nooa-global-range") || ""; } catch {}
}
state.globalRange = normalizeGlobalRangeKey(savedGlobalRange);
state.lang = savedLang === "en" ? "en" : "zh";
applyStaticI18n();
syncGlobalRangeBar();
applyTheme(savedThemePref, false);
applyPalette(savedPalette, false);

new MutationObserver(() => {
  if (state.themePref === "auto") applyTheme("auto", false);
}).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

if (window.matchMedia) {
  const mql = window.matchMedia("(prefers-color-scheme: light)");
  const onMediaChange = () => {
    if (state.themePref === "auto") applyTheme("auto", false);
  };
  if (mql.addEventListener) mql.addEventListener("change", onMediaChange);
  else if (mql.addListener) mql.addListener(onMediaChange);
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.activeTab = btn.getAttribute("data-tab");
    renderRequestPanel();
  });
});

document.querySelectorAll(".gtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.globalTab = btn.getAttribute("data-gtab");
    renderGlobalDetail();
  });
});

document.querySelectorAll(".global-range-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const nextRange = normalizeGlobalRangeKey(btn.getAttribute("data-global-range"));
    if (nextRange === state.globalRange && state.globalData) return;
    state.globalRange = nextRange;
    try { localStorage.setItem("nooa-global-range", nextRange); } catch {}
    syncGlobalRangeBar();
    await loadGlobal();
  });
});

const sessionLegendEl = document.getElementById("session-chart-legend");
if (sessionLegendEl) {
  sessionLegendEl.addEventListener("click", (e) => {
    const item = e.target.closest(".legend-item[data-series]");
    if (!item) return;
    const key = item.getAttribute("data-series");
    if (!key) return;
    const next = state.chartFilters[key] === false;
    state.chartFilters[key] = next;
    item.classList.toggle("inactive", !next);
    item.setAttribute("aria-pressed", String(next));
    renderChart();
  });
}

const openIdeBtn = document.getElementById("open-ide-conv-btn");
if (window.sidecar && window.sidecar.ui && window.sidecar.ui.toggleConversation) {
  openIdeBtn.addEventListener("click", () => {
    if (state.conversationId) {
      window.sidecar.ui.toggleConversation(state.conversationId);
    }
  });
}

document.getElementById("back-current-btn").addEventListener("click", async () => {
  const anchorCid = getAnchorCurrentCid();
  if (!anchorCid) return;
  await selectConversation(anchorCid, { manual: true });
});

document.getElementById("conv-picker-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  setConvDropdownOpen(!state.convPickerOpen);
});
document.getElementById("conv-search-input").addEventListener("input", (e) => {
  state.convSearch = e.target.value;
  renderConvDropdown();
});
document.getElementById("conv-subagent-btn").addEventListener("click", () => {
  state.showSubagents = !state.showSubagents;
  updatePickerHeader();
  renderConvDropdown();
});
document.getElementById("conv-follow-btn").addEventListener("click", async () => {
  state.autoFollowLatest = !state.autoFollowLatest;
  if (state.autoFollowLatest) {
    const newestPrimary = state.conversations.find((c) => !c.isSubagent);
    if (newestPrimary && newestPrimary.conversationId !== state.conversationId) {
      setConvDropdownOpen(false);
      await selectConversation(newestPrimary.conversationId, { manual: false });
      return;
    }
  }
  updatePickerHeader();
  renderConvDropdown();
});
document.addEventListener("click", (e) => {
  if (state.convPickerOpen && !e.target.closest("#conv-picker-wrap")) {
    setConvDropdownOpen(false);
  }
  if (state.paletteMenuOpen && !e.target.closest("#palette-picker")) {
    setPaletteMenuOpen(false);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.paletteMenuOpen) {
    setPaletteMenuOpen(false);
  }
});
document.getElementById("refresh-btn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.classList.add("spinning");
  try {
    if (state.mode === "global") {
      await loadGlobal();
    } else {
      await loadConversations();
      await loadSession();
    }
  } finally {
    btn.classList.remove("spinning");
  }
});

document.getElementById("modal-copy-btn").addEventListener("click", (e) => {
  const text = document.getElementById("modal-text").textContent || "";
  copyTextWithFeedback(e.currentTarget, text, t("已复制", "Copied"));
});
document.getElementById("modal-close-btn").addEventListener("click", closeRawModal);
document.getElementById("raw-modal-backdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeRawModal();
});
document.getElementById("modal-load-more-btn").addEventListener("click", () => {
  loadMoreStepChunk(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.settingsOpen) closeSettingsModal();
    else if (modalState.open) closeRawModal();
    else if (state.convPickerOpen) setConvDropdownOpen(false);
  }
});

const SESSION_POLL_INTERVAL_MS = 15000;
let sessionPollInFlight = false;

async function pollSessionTick() {
  if (sessionPollInFlight) return;
  if (!document.hidden && window.innerWidth !== 0 && state.mode === "session" && !state.convPickerOpen) {
    sessionPollInFlight = true;
    try {
      await loadConversations();
      const newestPrimary = state.conversations.find((c) => !c.isSubagent);
      if (
        state.autoFollowLatest &&
        newestPrimary &&
        newestPrimary.conversationId !== state.conversationId &&
        newestPrimary.updatedAt &&
        state.bootLoadedAt &&
        newestPrimary.updatedAt > state.bootLoadedAt
      ) {
        state.bootLoadedAt = newestPrimary.updatedAt;
        await selectConversation(newestPrimary.conversationId, { manual: false });
      } else {
        const cur = state.conversations.find((c) => c.conversationId === state.conversationId);
        if (cur?.updatedAt && state.lastSeenUpdatedAt && cur.updatedAt > state.lastSeenUpdatedAt && !modalState.open && !state.settingsOpen && !state.drillFilter) {
          state.lastSeenUpdatedAt = cur.updatedAt;
          await loadSession();
        }
      }
    } catch {} finally {
      sessionPollInFlight = false;
    }
  }
  setTimeout(pollSessionTick, SESSION_POLL_INTERVAL_MS);
}

let uiEventLoopStopped = false;
window.addEventListener("pagehide", () => {
  uiEventLoopStopped = true;
});

async function startUiEventLoop() {
  if (!(window.sidecar && window.sidecar.ui && window.sidecar.ui.toggleConversation)) return;
  let seq = 0;
  try {
    const init = await fetchJson("/api/ui-events?init=1");
    if (typeof init?.seq === "number") seq = init.seq;
  } catch {}
  while (!uiEventLoopStopped) {
    try {
      const res = await fetchJson(`/api/ui-events?since=${encodeURIComponent(String(seq))}`);
      if (typeof res?.seq === "number" && res.seq > seq) {
        seq = res.seq;
      }
      const ev = res?.event;
      if (ev && ev.type === "switch_conversation" && ev.conversationId) {
        try {
          await window.sidecar.ui.toggleConversation(ev.conversationId);
        } catch {}
        try {
          await loadConversations();
          await selectConversation(ev.conversationId, { manual: false });
        } catch {}
      }
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

setInterval(updateTtlPill, 1000);
setTimeout(pollSessionTick, SESSION_POLL_INTERVAL_MS);

(async () => {
  try {
    const startGlobal =
      window.location.pathname.endsWith("/global") ||
      urlParams.get("mode") === "global";
    if (startGlobal) {
      await setMode("global");
    } else {
      await loadConversations();
      await loadSession();
    }
    startUiEventLoop();
  } catch (err) {
    mount(
      document.getElementById("hero-card"),
      h(
        "div",
        { class: "empty" },
        `${t("会话遥测加载失败", "Failed to load session telemetry")} (${err?.message || "unknown"})${t("，请点击右上角刷新重试。", ". Click refresh to retry.")}`
      )
    );
  }
})();
