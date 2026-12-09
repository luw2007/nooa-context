const MODAL_CHUNK_LIMIT = 2048;
const modalState = {
  open: false,
  reqSeq: 0,
  mode: "step",
  stepIndex: null,
  rowSeq: null,
  nextOffset: 0,
  totalChars: 0,
  loadedChars: 0,
  staticFullText: ""
};

function updateModalFooter(loaded, total, hasMore) {
  const progEl = document.getElementById("modal-progress");
  const moreBtn = document.getElementById("modal-load-more-btn");
  if (hasMore) {
    const remain = Math.max(0, total - loaded);
    const nextChunk = Math.min(MODAL_CHUNK_LIMIT, remain);
    progEl.textContent = t(
      `已加载 ${loaded.toLocaleString()} / ${total.toLocaleString()} 字符`,
      `Loaded ${loaded.toLocaleString()} / ${total.toLocaleString()} chars`
    );
    moreBtn.classList.remove("hidden");
    moreBtn.disabled = false;
    moreBtn.textContent = t(
      `加载更多 (+${nextChunk.toLocaleString()} 字符)`,
      `Load more (+${nextChunk.toLocaleString()} chars)`
    );
  } else {
    progEl.textContent = total > 0
      ? t(`已加载全部 ${total.toLocaleString()} 字符`, `Loaded all ${total.toLocaleString()} chars`)
      : t("无原文内容", "No raw content");
    moreBtn.classList.add("hidden");
    moreBtn.disabled = false;
  }
}

function openStaticTextModal({ title, meta, fullText }) {
  modalState.reqSeq += 1;
  modalState.open = true;
  modalState.mode = "static";
  modalState.stepIndex = null;
  modalState.rowSeq = null;
  modalState.staticFullText = String(fullText || "");
  modalState.totalChars = modalState.staticFullText.length;
  modalState.nextOffset = 0;
  modalState.loadedChars = 0;

  document.getElementById("modal-title").textContent = title || t("原文详情", "Raw Content");
  document.getElementById("modal-meta").textContent = meta || "";
  document.getElementById("modal-text").textContent = "";
  document.getElementById("modal-body").scrollTop = 0;
  document.getElementById("raw-modal-backdrop").classList.remove("hidden");

  loadMoreStepChunk(true);
}

function openStepModal(item) {
  if (!item) return;
  const sizeKb = item.rawBytes ? `${(item.rawBytes / 1024).toFixed(1)} KB` : "";
  const title = item.stepIndex >= 0 ? `#${item.stepIndex} · ${item.label}` : item.label;
  const metaParts = [item.category || t("步骤", "step")];
  if (item.tokens != null) metaParts.push(t(`${fmtK(item.tokens)} 令牌`, `${fmtK(item.tokens)} tokens`));
  if (sizeKb) metaParts.push(sizeKb);

  if (item.stepIndex < 0) {
    openStaticTextModal({
      title,
      meta: metaParts.join(" · "),
      fullText: item.preview || t("（空）", "(empty)")
    });
    return;
  }

  modalState.reqSeq += 1;
  modalState.open = true;
  modalState.mode = "step";
  modalState.stepIndex = item.stepIndex;
  modalState.rowSeq = Number.isFinite(Number(item.rowSeq)) ? Number(item.rowSeq) : null;
  modalState.nextOffset = 0;
  modalState.totalChars = 0;
  modalState.loadedChars = 0;
  modalState.staticFullText = "";

  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-meta").textContent = metaParts.join(" · ");
  document.getElementById("modal-text").textContent = t("加载原文中...", "Loading content...");
  document.getElementById("modal-progress").textContent = t("请求中...", "Fetching...");
  document.getElementById("modal-load-more-btn").classList.add("hidden");
  document.getElementById("modal-body").scrollTop = 0;
  document.getElementById("raw-modal-backdrop").classList.remove("hidden");

  loadMoreStepChunk(true);
}

async function loadMoreStepChunk(isInitial = false) {
  const seq = modalState.reqSeq;
  const textEl = document.getElementById("modal-text");
  const moreBtn = document.getElementById("modal-load-more-btn");

  if (modalState.mode === "static") {
    const start = isInitial ? 0 : modalState.nextOffset;
    const chunk = modalState.staticFullText.slice(start, start + MODAL_CHUNK_LIMIT);
    if (isInitial) {
      textEl.textContent = chunk || t("（空）", "(empty)");
    } else {
      textEl.textContent += chunk;
    }
    modalState.nextOffset = start + chunk.length;
    modalState.loadedChars = modalState.nextOffset;
    updateModalFooter(modalState.loadedChars, modalState.totalChars, modalState.nextOffset < modalState.totalChars);
    return;
  }

  const offset = isInitial ? 0 : modalState.nextOffset;
  moreBtn.disabled = true;
  if (!isInitial) {
    moreBtn.textContent = t("加载中...", "Loading...");
  }

  try {
    const q = new URLSearchParams({
      conversationId: state.conversationId,
      stepIndex: String(modalState.stepIndex),
      offset: String(offset),
      limit: String(MODAL_CHUNK_LIMIT)
    });
    if (modalState.rowSeq !== null) q.set("rowSeq", String(modalState.rowSeq));
    const res = await fetchJson(`/api/step?${q.toString()}`);
    if (seq !== modalState.reqSeq) return;
    if (!res.found) {
      textEl.textContent = t("(未找到该步骤原文)", "(Step content not found)");
      updateModalFooter(0, 0, false);
      return;
    }
    if (isInitial) {
      textEl.textContent = res.content || t("（空）", "(empty)");
    } else {
      textEl.textContent += res.content || "";
    }
    modalState.nextOffset = res.nextOffset;
    modalState.totalChars = res.totalChars;
    modalState.loadedChars = res.nextOffset;
    updateModalFooter(res.nextOffset, res.totalChars, res.hasMore);
  } catch {
    if (seq !== modalState.reqSeq) return;
    if (isInitial) {
      textEl.textContent = t("加载原文失败，请重试。", "Failed to load content. Please retry.");
      document.getElementById("modal-progress").textContent = t("加载失败", "Load failed");
    } else {
      moreBtn.disabled = false;
      moreBtn.textContent = t("加载失败，点击重试", "Failed, click to retry");
    }
  }
}

function closeRawModal() {
  modalState.reqSeq += 1;
  modalState.open = false;
  document.getElementById("raw-modal-backdrop").classList.add("hidden");
}

function openConfirmModal({ title, message, confirmText, cancelText }) {
  return new Promise((resolve) => {
    const backdrop = h(
      "div",
      { class: "modal-backdrop" },
      h(
        "div",
        { class: "modal-dialog confirm-modal-dialog", role: "alertdialog", "aria-modal": "true" },
        h(
          "div",
          { class: "modal-header" },
          h("div", { class: "modal-head-text" }, h("div", { class: "modal-title" }, title))
        ),
        h("div", { class: "confirm-modal-body" }, message),
        h(
          "div",
          { class: "modal-footer", style: "justify-content:flex-end;" },
          h("button", { type: "button", class: "confirm-cancel-btn" }, cancelText || t("取消", "Cancel")),
          h("button", { type: "button", class: "btn-relay-rec confirm-ok-btn" }, confirmText || t("确认", "Confirm"))
        )
      )
    );
    const cleanup = (result) => {
      window.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
      resolve(result);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") cleanup(false);
    };
    window.addEventListener("keydown", onKeyDown);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) cleanup(false);
    });
    backdrop.querySelector(".confirm-cancel-btn").addEventListener("click", () => cleanup(false));
    backdrop.querySelector(".confirm-ok-btn").addEventListener("click", () => cleanup(true));
    document.body.appendChild(backdrop);
    backdrop.querySelector(".confirm-cancel-btn").focus();
  });
}

function renderStepListNodes(items) {
  if (!items || items.length === 0) {
    return [h("div", { class: "empty" }, t("无记录", "No items"))];
  }
  return items.map((it, idx) => {
    const sizeKb = it.rawBytes ? `${(it.rawBytes / 1024).toFixed(1)} KB` : "";
    const snippet = String(it.preview || t("（空）", "(empty)")).replace(/\s+/g, " ").trim();
    const hint = it.stepIndex < 0
      ? t("查看说明", "View note")
      : `${sizeKb ? `${sizeKb} · ` : ""}${t("查看原文", "View raw")}`;
    return h(
      "div",
      { class: "step-item", "data-item-idx": String(idx), "data-step-index": String(it.stepIndex) },
      h(
        "div",
        { class: "step-head" },
        h("span", { class: "step-label" }, it.label),
        h("span", { class: "mono" }, `${fmtK(it.tokens)} (${it.sharePct}%)`)
      ),
      h(
        "div",
        { class: "step-sub" },
        h("span", { class: "step-snippet" }, snippet),
        h("span", { class: "step-open-hint" }, hint)
      )
    );
  });
}

function renderPagerNode(page, totalPages, totalItems) {
  if (totalItems === 0) return null;
  return h(
    "div",
    { class: "pager" },
    h("button", { id: "page-prev-btn", disabled: page <= 1 }, t("上一页", "Prev")),
    h(
      "span",
      { id: "page-indicator", class: "mono" },
      t(`第 ${page} / ${totalPages} 页 · 共 ${totalItems} 项`, `Page ${page} / ${totalPages} · ${totalItems} items`)
    ),
    h("button", { id: "page-next-btn", disabled: page >= totalPages }, t("下一页", "Next"))
  );
}

function attachStepListHandlers(container, items) {
  container.querySelectorAll(".step-item[data-item-idx]").forEach((el) => {
    el.addEventListener("click", () => {
      const idx = Number(el.getAttribute("data-item-idx"));
      if (Number.isInteger(idx) && items[idx]) {
        openStepModal(items[idx]);
      }
    });
  });
}

function renderSearchBarNode(value, placeholder) {
  return h(
    "div",
    { class: "search-row" },
    h("input", {
      id: "step-search-input",
      class: "search-input",
      type: "search",
      value: value || "",
      placeholder,
      autocomplete: "off"
    }),
    value ? h("button", { id: "step-search-clear" }, t("清空", "Clear")) : null
  );
}

function bindSearchBar(onSearch, restoreFocus = false) {
  const input = document.getElementById("step-search-input");
  if (!input) return;
  if (restoreFocus) {
    input.focus();
    const len = input.value.length;
    try { input.setSelectionRange(len, len); } catch {}
  }
  input.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const val = input.value;
    searchTimer = setTimeout(() => {
      onSearch(val, true);
    }, 220);
  });
  const clearBtn = document.getElementById("step-search-clear");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      clearTimeout(searchTimer);
      onSearch("", true);
    });
  }
}

async function fetchDrillPage(restoreFocus = false) {
  if (!state.drillFilter || !state.selectedTurn) return;
  const body = document.getElementById("req-body");
  try {
    const q = new URLSearchParams({
      conversationId: state.conversationId,
      turn: String(state.selectedTurn),
      category: state.drillFilter.category || "all",
      sort: state.drillFilter.sort || "tokens",
      page: String(state.drillFilter.page || 1),
      pageSize: "12",
      lang: state.lang
    });
    if (state.drillFilter.toolName) {
      q.set("toolName", state.drillFilter.toolName);
    }
    if (state.drillFilter.searchQuery) {
      q.set("q", state.drillFilter.searchQuery);
    }
    state.drillPageData = await fetchJson(`/api/items?${q.toString()}`);
    renderRequestPanel(restoreFocus);
  } catch (err) {
    const title = state.drillFilter?.title || t("明细", "Details");
    state.drillFilter = null;
    state.drillPageData = null;
    if (body) {
      mount(
        body,
        h(
          "div",
          { class: "empty", style: "text-align:left;padding:8px;" },
          h(
            "div",
            { style: "color:var(--nc-amber);font-weight:600;margin-bottom:4px;" },
            `${t(`下钻「${title}」失败`, `Failed to inspect "${title}"`)} (${err?.message || "unknown"})`
          ),
          h(
            "div",
            null,
            t("后台侧边栏进程可能仍在运行旧版本路由，请在插件管理面板重新开关一次插件后重试。", "The background sidecar may be running an older route. Toggle NOOA Context in Plugins Manager and retry.")
          ),
          h("div", { style: "margin-top:8px;" }, h("button", { id: "drill-err-back-btn" }, t("返回构成", "Back to Mix")))
        )
      );
      const backBtn = document.getElementById("drill-err-back-btn");
      if (backBtn) backBtn.addEventListener("click", () => renderRequestPanel());
    }
  }
}

async function fetchTopPage(restoreFocus = false) {
  if (!state.selectedTurn) return;
  const body = document.getElementById("req-body");
  try {
    const q = new URLSearchParams({
      conversationId: state.conversationId,
      turn: String(state.selectedTurn),
      category: "all",
      sort: state.topSort || "tokens",
      page: String(state.topPage || 1),
      pageSize: "12",
      lang: state.lang
    });
    if (state.topQuery) {
      q.set("q", state.topQuery);
    }
    state.topPageData = await fetchJson(`/api/items?${q.toString()}`);
    renderRequestPanel(restoreFocus);
  } catch (err) {
    if (body) {
      mount(body, h("div", { class: "empty" }, `${t("加载步骤列表失败", "Failed to load step list")} (${err?.message || "unknown"})`));
    }
  }
}
