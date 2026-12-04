function renderHero() {
  const s = state.session?.summary || {};
  const nooa = state.session?.nooa || {};
  const turns = state.session?.turns || [];
  const last = turns[turns.length - 1];
  const thresholds = state.session?.thresholds || {
    modelWindowTokens: 500000,
    envelopeTokens: 350000,
    deltaVarTokens: 25000,
    ttlSeconds: 300,
    ttftCliff: 150000
  };
  const sig = nooa.signalState || {};
  const diag = state.request?.diagnostics;
  const active = s.activeContextTokens || 0;
  const envTok = Number(thresholds.envelopeTokens) || 0;
  const ttlSeconds = Number(thresholds.ttlSeconds) || 300;

  const liveIdleSec = last?.createdAt
    ? Math.max(0, Math.floor((Date.now() - new Date(last.createdAt).getTime()) / 1000))
    : (s.idleSecondsNow || 0);
  const liveColdByTtl = active > 0 && liveIdleSec >= ttlSeconds;

  const reg = s.regime || {
    key: "cruise",
    labelZh: "热缓存巡航",
    severity: "healthy",
    deltaVarTokens: 0,
    envelopeExceeded: false,
    unackedOverEnvelope: false
  };
  const be = s.breakEven || {
    isColdNow: liveColdByTtl,
    stayCostTokens: 0,
    kStar: 0,
    coldSaveFirstTurnTokens: 0
  };

  const effectiveColdOpportunity =
    liveColdByTtl && ((diag?.reclaimableTokens || 0) >= 20000 || active >= 60000);
  const effectiveRegimeKey = reg.unackedOverEnvelope
    ? "envelope_notice"
    : effectiveColdOpportunity
      ? "cold"
      : reg.key;
  const effectiveRegimeLabel = reg.unackedOverEnvelope
    ? t("超提醒线未履约", "Over Notice (Unacked)")
    : effectiveColdOpportunity
      ? t("零成本冷窗", "Zero-Cost Cold Window")
      : (state.lang === "en" ? (reg.key || "cruise") : reg.labelZh);
  const regimePillCls =
    effectiveRegimeKey === "envelope_notice"
      ? "pill-danger"
      : effectiveRegimeKey === "cold"
        ? "pill-cold-win"
        : effectiveRegimeKey === "storm"
          ? "pill-partial"
          : "pill-warm";

  const cap = Math.max(envTok > 0 ? envTok * 1.12 : 200000, active * 1.08, 200000);
  const cached = last ? last.cacheReadTokens : 0;
  const uncached = last ? last.uncachedTokens : 0;
  const cacheW = Math.min(100, (cached / cap) * 100).toFixed(1);
  const uncachedW = Math.min(100 - Number(cacheW), (uncached / cap) * 100).toFixed(1);
  const ttftPos = Math.min(96, (150000 / cap) * 100).toFixed(1);
  const envPos = envTok > 0 ? Math.min(98, (envTok / cap) * 100).toFixed(1) : null;

  const kind = liveColdByTtl ? "cold" : (s.lastTurnStartKind || "cold");
  const kindCls = kind === "warm" ? "pill-warm" : (kind === "partial" ? "pill-partial" : "pill-cold");
  const archCount = (nooa.archives || []).length;
  const cpLabel = nooa.latestCheckpoint ? `CP#${nooa.latestCheckpoint.id}` : t("无CP", "No CP");
  const runway = s.runway || {};
  const burnRate = runway.burnRatePerTurn || 0;
  const sentCount = sig.totalSignalsSent || 0;
  const ackedCount = sig.totalSignalsAcked || 0;
  const compLabel = sentCount > 0 ? `${ackedCount}/${sentCount}` : t("静默", "Idle");

  const coldFirstSave = liveColdByTtl
    ? Math.max(0, Math.round(active - Math.max(4000, Math.round(active * 0.16))))
    : (be.coldSaveFirstTurnTokens || 0);
  const roiCls = effectiveRegimeKey === "envelope_notice"
    ? "danger"
    : effectiveColdOpportunity
      ? "cold"
      : "win";
  const roiLeft = effectiveColdOpportunity
    ? `TTL 已冷 · K*=1 首轮接力立省 ~${fmtK(coldFirstSave)}`
    : effectiveRegimeKey === "envelope_notice"
      ? `已超软提醒线 ${fmtK(envTok)}（不强制拦截）· 已备好交接摘要`
      : `0.1x 热前缀保护 · 压缩需 K*=${be.kStar || 1} 轮回本`;
  const roiRight = liveColdByTtl
    ? `续聊全价 ${fmtK(active)}`
    : `单轮 ${fmtK(be.stayCostTokens || 0)}`;

  const cfgObj = nooa.config || {};
  const activePreset = cfgObj.preset || thresholds.preset || "balanced";
  const hasSessionOverride = Boolean(cfgObj.hasSessionOverride);
  const activeCfgScope = state.cfgScope || (hasSessionOverride ? "session" : "global");
  const presetMap = {
    tight: {
      label: t("省流精控", "Tight"),
      sub: "120K · 180K",
      desc: t(
        "适配 200K 或严控成本：120K 起效 · 180K 提醒 · 30K 归档 · 8K/轮增速 · 5轮冷却",
        "For 200K or tight budgets: 120K floor · 180K notice · 30K archive · 8K/turn velocity · 5t cooldown"
      )
    },
    balanced: {
      label: t("平衡推荐", "Balanced"),
      sub: "250K · 350K",
      desc: t(
        "适配 500K 主力研发：250K 起效 · 350K 提醒 · 50K 归档 · 12K/轮增速 · 8轮冷却",
        "For 500K daily dev: 250K floor · 350K notice · 50K archive · 12K/turn velocity · 8t cooldown"
      )
    },
    relaxed: {
      label: t("长程免扰", "Relaxed"),
      sub: "300K · 460K",
      desc: t(
        "适配 500K–1M 低打扰长跑：300K 起效 · 460K 提醒 · 80K 归档 · 20K/轮增速 · 12轮冷却",
        "For 500K–1M long runs: 300K floor · 460K notice · 80K archive · 20K/turn velocity · 12t cooldown"
      )
    }
  };
  const curMinActiveTok = cfgObj.minActiveTokens ?? thresholds.minActiveTokens ?? 250000;
  const presetBadgeLabel = presetMap[activePreset] ? presetMap[activePreset].label : t("自定义", "Custom");
  const presetDesc = presetMap[activePreset]
    ? presetMap[activePreset].desc
    : t(
        `自定义策略：起效 ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "不限"} · 提醒 ${envTok > 0 ? fmtK(envTok) : "关"} · 步长 ${fmtK(thresholds.deltaVarTokens || 50000)} · 冷却 ${thresholds.cooldownTurns || 8}轮`,
        `Custom: floor ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "none"} · notice ${envTok > 0 ? fmtK(envTok) : "off"} · step ${fmtK(thresholds.deltaVarTokens || 50000)} · cooldown ${thresholds.cooldownTurns || 8}t`
      );
  const envLabel = envTok > 0 ? fmtK(envTok) : t("关", "Off");
  const cfgOpen = Boolean(state.envCfgOpen);
  const fineOpen = Boolean(state.fineCfgOpen);
  const curVelTok = cfgObj.toolVelocityTokens ?? thresholds.toolVelocityTokens ?? 12000;
  const curDupTok = cfgObj.dupReclaimTokens ?? thresholds.dupReclaimTokens ?? 8000;
  const curColdTok = cfgObj.minColdReclaimTokens ?? thresholds.minColdReclaimTokens ?? 30000;
  const curCooldown = cfgObj.cooldownTurns ?? thresholds.cooldownTurns ?? 8;
  const curTtl = state.pendingTtlSec ?? cfgObj.ttlSeconds ?? thresholds.ttlSeconds ?? 300;
  const heroHintText = `${fmtK(active)} · Hit ${liveColdByTtl ? 0 : (s.lastTurnCacheHitPct ?? 0)}% · ${effectiveRegimeLabel}`;

  const compactCmd = buildCompactCommand(state.session, diag);

  const plainStatusMap = {
    cruise: t("热缓存巡航", "Warm Cruise"),
    storm: t("增长较快", "Fast Growth"),
    cold: t("冷窗可接力", "Cold Relay Ready"),
    envelope_notice: t("已超提醒线", "Over Notice")
  };
  const displayRegimeLabel = plainStatusMap[effectiveRegimeKey] || effectiveRegimeLabel;
  const missTotal = Number(s.totalMissTokens) || 0;
  const missColor = missTotal >= 500000 ? "var(--nc-red)" : (missTotal >= 200000 ? "var(--nc-amber)" : "var(--nc-text)");
  const missSubColor = missTotal >= 500000 ? "var(--nc-red)" : (missTotal >= 200000 ? "var(--nc-amber)" : "inherit");

  document.getElementById("hero-card").innerHTML = `
    <div class="section-head" id="hero-card-head" style="margin-bottom:0;">
      <span class="section-title">${t("上下文概览与策略", "Context Overview & Policy")}</span>
      <span class="pin-tag" title="${t("核心锚点区块常驻展开，不可收起", "Pinned anchor card")}">${t("常驻", "Pinned")}</span>
    </div>
    <div id="hero-card-body" class="card-body-wrap">
    <div class="hero-top">
      <div>
        <div class="hero-num">${esc(fmtK(active))} <span class="pill ${regimePillCls}">${esc(displayRegimeLabel)}</span></div>
        <div class="hero-sub">${t(`上限 ${esc(fmtK(thresholds.modelWindowTokens || 500000))} · ${esc(s.totalTurns || 0)} 轮 · 均增 +${esc(fmtK(burnRate))}/轮`, `Cap ${esc(fmtK(thresholds.modelWindowTokens || 500000))} · ${esc(s.totalTurns || 0)} turns · +${esc(fmtK(burnRate))}/turn`)} · <span style="color:${missSubColor}">${t(`总计 Miss ${esc(fmtK(missTotal))}`, `Total Miss ${esc(fmtK(missTotal))}`)}</span></div>
      </div>
      <div style="text-align:right">
        <div class="mono" style="font-size:15px;font-weight:700;color:${liveColdByTtl ? "var(--nc-muted)" : "var(--nc-green)"}">${esc(liveColdByTtl ? 0 : (s.lastTurnCacheHitPct ?? 0))}%</div>
        <div style="font-size:9.5px;color:var(--nc-muted)">${liveColdByTtl ? t("续聊需全价重算", "Full-price cold recompute") : t("热缓存省 90%", "Warm cache 90% off")}</div>
      </div>
    </div>
    <div class="budget-wrap">
      <div style="width:${cacheW}%;background:var(--nc-green)"></div>
      <div style="width:${uncachedW}%;background:var(--nc-amber)"></div>
      <div class="budget-tick" style="left:${ttftPos}%" title="${t("150K 响应延迟拐点", "150K TTFT latency cliff")}"></div>
      ${envPos ? `<div class="budget-tick" style="left:${envPos}%;background:var(--nc-red)" title="${t(`可配置提醒线: ${esc(fmtK(envTok))}`, `Notice line: ${esc(fmtK(envTok))}`)}"></div>` : ""}
    </div>
    <div class="budget-labels">
      <span>0</span>
      <span>${t("150K 拐点", "150K Cliff")}</span>
      ${envTok > 0 ? `<span style="color:var(--nc-red)">${t("提醒", "Notice")} ${esc(fmtK(envTok))}</span>` : `<span>${t("提醒关闭", "Notice Off")}</span>`}
      <span>${esc(fmtK(Math.round(cap)))}</span>
    </div>
    <div class="micro-grid">
      <div class="micro-box" title="${t(`本会话所有轮次未命中缓存的 Token 总和 sum(token miss)；当前新增变量 +${esc(fmtK(reg.deltaVarTokens || 0))}`, `Total uncached tokens sum(token miss); Δvar +${esc(fmtK(reg.deltaVarTokens || 0))}`)}">
        <div class="micro-k">${t("累计未命中", "Total Miss")}</div>
        <div class="micro-v" style="color:${missColor}">${esc(fmtK(missTotal))}</div>
      </div>
      <button id="jump-break-btn" class="micro-btn" title="${t("点击跳转到最近一次缓存中断；右侧为建议响应情况", "Jump to latest cache break; right shows signal acks")}">
        <div class="micro-k">${t("中断 / 响应", "Breaks / Ack")}</div>
        <div class="micro-v" style="color:${(s.cacheBreakCount || 0) > 0 ? "var(--nc-red)" : "var(--nc-text)"}">${esc(s.cacheBreakCount ?? 0)}${t("次", "x")} · ${esc(compLabel)}</div>
      </button>
      <div class="micro-box" title="${t("已保存的记忆归档条数与最新检查点", "Saved milestone archives and latest checkpoint")}">
        <div class="micro-k">${t("归档 / 检查点", "Archives / CP")}</div>
        <div class="micro-v">${esc(archCount)}${t("归", "a")} · ${esc(cpLabel)}</div>
      </div>
    </div>
    <div class="env-cfg-row">
      <span>${t("策略", "Policy")} <strong class="mono">${esc(presetBadgeLabel)}</strong>${hasSessionOverride ? `<span class="scope-pill">${t("本会话", "Session")}</span>` : ""} · ${t("起效", "Floor")} <span class="mono">${esc(curMinActiveTok > 0 ? fmtK(curMinActiveTok) : t("不限", "None"))}</span> · ${t("提醒", "Notice")} <span class="mono">${esc(envLabel)}</span> · ${t("步长", "Step")} <span class="mono">${esc(fmtK(thresholds.deltaVarTokens || 50000))}</span></span>
      <button id="toggle-env-cfg" class="env-preset-btn">${cfgOpen ? t("收起", "Close") : t("策略配置", "Policy")}</button>
    </div>
    ${cfgOpen ? `
      <div class="env-cfg-panel">
        <div class="scope-row">
          <div class="scope-seg">
            <button type="button" data-cfg-scope="session" class="${activeCfgScope === "session" ? "active" : ""}">${t("仅当前会话", "This Session")}</button>
            <button type="button" data-cfg-scope="global" class="${activeCfgScope === "global" ? "active" : ""}">${t("全局默认", "Global Default")}</button>
          </div>
          ${hasSessionOverride ? `<button type="button" id="clear-session-cfg-btn" class="env-preset-btn" title="${t("清除本会话独立覆盖，恢复继承全局策略", "Clear session override and inherit global policy")}">${t("继承全局", "Inherit Global")}</button>` : ""}
        </div>
        <div class="preset-grid">
          ${["tight", "balanced", "relaxed"].map((pid) => `
            <button type="button" class="preset-card ${activePreset === pid ? "active" : ""}" data-strategy-preset="${pid}">
              <span>${esc(presetMap[pid].label)}</span>
              <span class="preset-sub">${esc(presetMap[pid].sub)}</span>
            </button>
          `).join("")}
        </div>
        <div class="preset-desc">${esc(presetDesc)}${activeCfgScope === "session" ? t("（保存仅作用于当前会话）", " (applies to this session only)") : t("（保存为全局默认策略）", " (saves as global default)")}</div>
        <button type="button" id="toggle-fine-cfg" class="fine-toggle-btn">
          <span>${t("精细化调整（6 维物理阈值）", "Fine-Tune (6 Physical Thresholds)")}</span>
          <span>${fineOpen ? t("收起 ▴", "Collapse ▴") : t("展开 ▾", "Expand ▾")}</span>
        </button>
        ${fineOpen ? `
          <div class="fine-grid">
            <div class="fine-field">
              <label for="cfg-min-active-k">${t("0. 治理起效门槛 (K, 0=不限)", "0. Active Floor (K, 0=none)")}</label>
              <input id="cfg-min-active-k" type="number" min="0" step="10" value="${Math.round(curMinActiveTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-envelope-k">${t("1. 提醒线 (K, 0=关)", "1. Notice Line (K, 0=off)")}</label>
              <input id="cfg-envelope-k" type="number" min="0" step="10" value="${Math.round(envTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-delta-k">${t("2. 归档步长 (K)", "2. Archive Step (K)")}</label>
              <input id="cfg-delta-k" type="number" min="5" step="5" value="${Math.round((thresholds.deltaVarTokens || 50000) / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-vel-k">${t("3a. 工具增速门槛 (K/轮)", "3a. Tool Velocity (K/turn)")}</label>
              <input id="cfg-vel-k" type="number" min="0" step="1" value="${Math.round(curVelTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-dup-k">${t("3b. 重复读门槛 (K, 0=关)", "3b. Dup Read Floor (K, 0=off)")}</label>
              <input id="cfg-dup-k" type="number" min="0" step="1" value="${Math.round(curDupTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-cooldown">${t("4. 退避冷却 (轮, 2-30)", "4. Cooldown (turns, 2-30)")}</label>
              <input id="cfg-cooldown" type="number" min="2" max="30" step="1" value="${curCooldown}" />
            </div>
            <div class="fine-field">
              <label for="cfg-cold-k">${t("5a. 冷窗最低冗余 (K)", "5a. Cold Reclaim Min (K)")}</label>
              <input id="cfg-cold-k" type="number" min="0" step="5" value="${Math.round(curColdTok / 1000)}" />
            </div>
          </div>
          <div class="fine-field">
            <label>${t("5b. 云端缓存 TTL 档位（需匹配模型服务端真实 TTL）", "5b. Cloud Cache TTL (match provider TTL)")}</label>
            <div class="ttl-seg">
              <button type="button" data-ttl-opt="300" class="${curTtl <= 600 ? "active" : ""}">${t("标准 5 分钟 (300s)", "Standard 5m (300s)")}</button>
              <button type="button" data-ttl-opt="3600" class="${curTtl > 600 ? "active" : ""}">${t("扩展 1 小时 (3600s)", "Extended 1h (3600s)")}</button>
            </div>
          </div>
          <div class="hero-cta-row" style="margin-top:2px;">
            <button type="button" id="fine-save-btn" class="btn-primary">${t("保存微调", "Save")}</button>
            <button type="button" id="fine-reset-btn">${activeCfgScope === "session" ? t("恢复继承全局", "Inherit Global") : t("恢复默认 (平衡)", "Reset (Balanced)")}</button>
          </div>
        ` : ""}
        <div id="env-cfg-status" style="font-size:10px;color:var(--nc-red);display:none;"></div>
      </div>
    ` : ""}
    </div>
  `;

  // Render standalone Action / Recommendation module right above trend chart
  const actionCardEl = document.getElementById("action-card");
  if (actionCardEl) {
    const ICON_COPY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.4"/><path d="M10.5 5.5V3.7A1.2 1.2 0 0 0 9.3 2.5H3.7A1.2 1.2 0 0 0 2.5 3.7v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8"/></svg>`;
    const ICON_INSPECT = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.3"/><path d="M10.3 10.3l3.2 3.2"/></svg>`;
    const ICON_RELAY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3"/></svg>`;
    const ICON_EXPORT = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9 2.5v3.5h3.5M5.5 9h5M5.5 11.5h3.5"/></svg>`;

    let toneCls = "tone-green";
    let dotColor = "var(--nc-green)";
    let badgeCls = regimePillCls;
    let badgeText = displayRegimeLabel;
    let summaryHtml = t(
      `热缓存生效中（省 90% 费用，热缓存命中 <span class="mono">${esc(s.warmCacheHitPct ?? 0)}%</span>），保持正常对话即可，<strong>暂不建议压缩</strong>。`,
      `Warm cache active (90% off, hit rate <span class="mono">${esc(s.warmCacheHitPct ?? 0)}%</span>). Keep going; <strong>compacting is not recommended</strong>.`
    );
    let bullets = [t(
      `· 当前单轮成本约 ${fmtK(be.stayCostTokens || 0)}（强行压缩需 ${be.kStar || 1} 轮回本）`,
      `· Est. stay cost ~${fmtK(be.stayCostTokens || 0)}/turn (compacting needs K*=${be.kStar || 1} turns to break even)`
    )];
    let relayCls = "btn-ai-demoted";
    let relayTitle = t(
      "当前热缓存生效中，暂不建议新开对话（仍可随时点击使用）",
      "Warm cache active; relaying now isn't needed (still available anytime)"
    );
    let inspectCls = "btn-user";
    let compactCls = "btn-user-demoted";

    if (effectiveColdOpportunity) {
      toneCls = "tone-accent";
      dotColor = "var(--nc-cyan)";
      badgeCls = "pill-cold-win";
      badgeText = `${displayRegimeLabel} · ${t("首轮立省", "Turn-1 Save")} ~${fmtK(coldFirstSave)}`;
      summaryHtml = t(
        `会话静置已超过缓存有效期，续聊将按全价 <span class="mono">${esc(fmtK(active))}</span> 重算。此时<strong>新开对话继续</strong>不会损失缓存。`,
        `Session idle past cache TTL; continuing will recompute full <span class="mono">${esc(fmtK(active))}</span>. <strong>Start a relay session</strong> with zero cache loss.`
      );
      bullets = [
        t(
          `· 已汇总 ${archCount} 条归档与最新进度，本地免费整理交接摘要`,
          `· Merged ${archCount} archive(s) & latest state locally at 0 tokens`
        ),
        t(
          `· 也可复制 /compact 压缩指令，在当前窗口内压缩上下文`,
          `· Or copy /compact to compress in this window`
        )
      ];
      relayCls = "btn-relay-rec";
      relayTitle = t(
        "当前推荐：缓存已过期，新开干净对话零缓存损失",
        "Recommended: cache expired, relay to a clean session with zero cache loss"
      );
      compactCls = "btn-user-accent";
    } else if (reg.unackedOverEnvelope || reg.envelopeExceeded) {
      toneCls = "tone-red";
      dotColor = "var(--nc-red)";
      badgeCls = "pill-danger";
      badgeText = `${displayRegimeLabel} · ${fmtK(envTok)}`;
      summaryHtml = t(
        `当前上下文已超过配置的 <span class="mono">${esc(fmtK(envTok))}</span> 提醒线（不强制拦截）。当前步骤收尾后建议新开对话继续或压缩。`,
        `Context exceeded configured <span class="mono">${esc(fmtK(envTok))}</span> notice line (non-blocking). Relay or compact after the current step.`
      );
      bullets = [
        t(
          `· 累计未命中 ${fmtK(missTotal)} · 已备好交接摘要（0 Token）`,
          `· Total miss ${fmtK(missTotal)} · Handoff pack ready (0 tokens)`
        ),
        t(
          `· 归档 ${archCount} 条 · 检查点 ${cpLabel}`,
          `· ${archCount} archive(s) · Checkpoint ${cpLabel}`
        )
      ];
      relayCls = "btn-relay-rec";
      relayTitle = t(
        "当前推荐：已超提醒线，新建干净对话并自动带入当前进度",
        "Recommended: over notice line, start a clean session with current progress"
      );
      compactCls = "btn-user-accent";
    } else if (diag && (diag.issueCount > 0 || effectiveRegimeKey === "storm")) {
      toneCls = "tone-amber";
      dotColor = "var(--nc-amber)";
      badgeCls = "pill-partial";
      badgeText = `${displayRegimeLabel} · ${t("可省", "Reclaim")} ~${fmtK(diag.reclaimableTokens || 0)}`;
      summaryHtml = t(
        `热缓存仍在生效（省 90% 费用），<strong>不建议现在强行压缩</strong>；但检测到新增冗余较多，建议查看冗余明细。`,
        `Warm cache still active (90% off); <strong>avoid forced compaction</strong>, but inspect detected redundancy below.`
      );
      const dupTop = (diag.duplicateReads || []).slice(0, 2).map((d) => `${d.basename} (×${d.count})`).join(t("、", ", "));
      bullets = [
        dupTop
          ? t(`· 重复读取 ${diag.duplicateReads.length} 项：${dupTop}`, `· ${diag.duplicateReads.length} duplicate read(s): ${dupTop}`)
          : t(`· 检测到 ${diag.issueCount} 项上下文冗余`, `· Detected ${diag.issueCount} redundancy issue(s)`),
        t(
          `· 新增变量上下文 +${fmtK(reg.deltaVarTokens || 0)}（步长 ${fmtK(thresholds.deltaVarTokens || 25000)}）`,
          `· Variable growth +${fmtK(reg.deltaVarTokens || 0)} (step ${fmtK(thresholds.deltaVarTokens || 25000)})`
        )
      ];
      inspectCls = "btn-user-accent";
    }

    const ctasHtml = `
      <div class="action-lanes">
        <div class="action-lane-btns quad">
          <button id="hero-relay-btn" class="${relayCls}" title="${esc(relayTitle)}">${ICON_RELAY}<span class="btn-label">${t("新开对话", "Relay")}</span></button>
          <button id="action-view-pack" class="btn-user" title="${t("查看 / 复制零推理保底包（LSM 归档合并 · 0 Token）", "View / copy zero-inference recovery pack (LSM merged · 0 tokens)")}">${ICON_EXPORT}<span class="btn-label">${t("导出", "Export")}</span></button>
          <button id="opt-banner" class="${inspectCls}" title="${t("展开下方诊断面板查看冗余明细", "Open Diagnose tab to inspect redundancy")}">${ICON_INSPECT}<span class="btn-label">${t("冗余明细", "Inspect")}</span></button>
          <button id="hero-compact-btn" class="${compactCls}" title="${t("复制带进度摘要的 /compact 指令，粘贴到对话即可压缩上下文", "Copy /compact command with progress summary")}">${ICON_COPY}<span class="btn-label">/compact</span></button>
        </div>
      </div>
    `;

    actionCardEl.className = `card action-card ${toneCls}`;
    actionCardEl.innerHTML = `
      <div class="section-head card-head-clickable" id="action-card-head" data-card-head="action-card">
        <span class="section-title" style="display:inline-flex;align-items:center;gap:6px;">
          <i class="dot" style="background:${dotColor};margin-right:0;"></i>
          <span>${t("建议操作", "Recommended Action")}</span>
          <span class="pill ${badgeCls}">${esc(badgeText)}</span>
        </span>
        <button id="toggle-action-btn" class="chart-toggle-btn" type="button" aria-expanded="true">${t("收起 ▴", "Collapse ▴")}</button>
      </div>
      <div id="action-card-body" class="card-body-wrap" data-card-body="action-card">
        <div class="action-summary">${summaryHtml}</div>
        <div class="action-bullets mono">${bullets.map((b) => `<div>${esc(b)}</div>`).join("")}</div>
        ${ctasHtml}
      </div>
    `;
  }

  const jumpBtn = document.getElementById("jump-break-btn");
  if (jumpBtn) {
    jumpBtn.addEventListener("click", () => {
      const brk = [...turns].reverse().find((t) => t.isCacheBreak);
      if (brk) selectTurn(brk.turnIndex);
    });
  }
  const optBanner = document.getElementById("opt-banner");
  if (optBanner) {
    optBanner.addEventListener("click", () => {
      if (state.collapsedCards["req-card"]) {
        state.collapsedCards["req-card"] = false;
        persistCollapsedCards();
        syncAllCardStates();
      }
      state.activeTab = "diagnose";
      renderRequestPanel();
      document.getElementById("req-header").scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }
  const actionViewPackBtn = document.getElementById("action-view-pack");
  if (actionViewPackBtn) {
    actionViewPackBtn.addEventListener("click", async () => {
      try {
        const pack = await fetchJson(`/api/recovery-pack?conversationId=${encodeURIComponent(state.conversationId)}`);
        openStaticTextModal({
          title: t(
            `会话交接摘要（已合并 ${pack.archiveCount} 条归档 · 0 Token）`,
            `Session Handoff Pack (${pack.archiveCount} archives merged · 0 tokens)`
          ),
          meta: t(
            `conversation ${state.conversationId.slice(0, 8)} · 本地免费生成`,
            `conversation ${state.conversationId.slice(0, 8)} · generated locally`
          ),
          fullText: pack.markdown || ""
        });
      } catch {}
    });
  }
  const heroCompactBtn = document.getElementById("hero-compact-btn");
  if (heroCompactBtn) {
    heroCompactBtn.addEventListener("click", (e) => {
      copyTextWithFeedback(e.currentTarget, compactCmd, t("已复制 /compact", "Copied /compact"));
    });
  }
  const heroRelayBtn = document.getElementById("hero-relay-btn");
  if (heroRelayBtn) {
    heroRelayBtn.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const labelEl = btn.querySelector(".btn-label") || btn;
      btn.disabled = true;
      labelEl.textContent = t("拼装接力中...", "Relaying...");
      try {
        const res = await postJson("/api/relay", { conversationId: state.conversationId });
        if (res.ok && res.conversationId) {
          labelEl.textContent = t(`已新开 ${res.conversationId.slice(0, 8)}`, `Started ${res.conversationId.slice(0, 8)}`);
          if (window.sidecar?.ui?.toggleConversation) {
            await window.sidecar.ui.toggleConversation(res.conversationId);
          }
        } else if (res.markdown) {
          await copyTextWithFeedback(btn, res.markdown, t("已复制交接摘要", "Copied Handoff"));
        } else {
          labelEl.textContent = t("新开对话失败", "Relay Failed");
        }
      } catch {
        labelEl.textContent = t("新开对话失败", "Relay Failed");
      } finally {
        btn.disabled = false;
      }
    });
  }
  const toggleCfgBtn = document.getElementById("toggle-env-cfg");
  if (toggleCfgBtn) {
    toggleCfgBtn.addEventListener("click", () => {
      state.envCfgOpen = !state.envCfgOpen;
      if (!state.envCfgOpen) {
        state.fineCfgOpen = false;
        state.pendingTtlSec = null;
      }
      renderHero();
    });
  }
  const toggleFineBtn = document.getElementById("toggle-fine-cfg");
  if (toggleFineBtn) {
    toggleFineBtn.addEventListener("click", () => {
      state.fineCfgOpen = !state.fineCfgOpen;
      state.pendingTtlSec = null;
      renderHero();
    });
  }
  const saveConfigPatch = async (patch, closeAfter = false) => {
    const statusEl = document.getElementById("env-cfg-status");
    try {
      if (statusEl) {
        statusEl.style.display = "block";
        statusEl.style.color = "var(--nc-muted)";
        statusEl.textContent = t("保存中...", "Saving...");
      }
      const payload = {
        ...patch,
        scope: patch.scope || activeCfgScope,
        conversationId: state.conversationId
      };
      await postJson("/api/config", payload);
      state.pendingTtlSec = null;
      if (payload.clearSessionOverride) {
        state.cfgScope = "global";
      }
      if (closeAfter) {
        state.fineCfgOpen = false;
        state.envCfgOpen = false;
      }
      await loadSession();
      await loadConversations();
    } catch (err) {
      if (statusEl) {
        statusEl.style.display = "block";
        statusEl.style.color = "var(--nc-red)";
        statusEl.textContent = t(
          `保存失败 (${err?.message || "unknown"})：请刷新或重启 NOOA 侧边栏进程`,
          `Save failed (${err?.message || "unknown"}): refresh or restart NOOA sidecar`
        );
      }
    }
  };
  document.querySelectorAll("[data-cfg-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.cfgScope = btn.getAttribute("data-cfg-scope") === "session" ? "session" : "global";
      renderHero();
    });
  });
  const clearSessionBtn = document.getElementById("clear-session-cfg-btn");
  if (clearSessionBtn) {
    clearSessionBtn.addEventListener("click", () => {
      saveConfigPatch({ scope: "session", clearSessionOverride: true }, false);
    });
  }
  document.querySelectorAll("[data-strategy-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-strategy-preset");
      if (pid) saveConfigPatch({ preset: pid }, false);
    });
  });
  document.querySelectorAll("[data-ttl-opt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pendingTtlSec = Number(btn.getAttribute("data-ttl-opt")) || 300;
      renderHero();
    });
  });
  const fineSaveBtn = document.getElementById("fine-save-btn");
  if (fineSaveBtn) {
    fineSaveBtn.addEventListener("click", () => {
      const readK = (id, minVal) => {
        const v = Number(document.getElementById(id)?.value);
        return Number.isFinite(v) && v >= minVal ? Math.round(v * 1000) : undefined;
      };
      const cd = Number(document.getElementById("cfg-cooldown")?.value);
      const patch = {
        minActiveTokens: readK("cfg-min-active-k", 0),
        envelopeTokens: readK("cfg-envelope-k", 0),
        deltaVarTokens: readK("cfg-delta-k", 5),
        toolVelocityTokens: readK("cfg-vel-k", 0),
        dupReclaimTokens: readK("cfg-dup-k", 0),
        minColdReclaimTokens: readK("cfg-cold-k", 0),
        cooldownTurns: Number.isFinite(cd) ? Math.max(2, Math.min(30, Math.round(cd))) : undefined,
        ttlSeconds: curTtl
      };
      saveConfigPatch(patch, true);
    });
  }
  const fineResetBtn = document.getElementById("fine-reset-btn");
  if (fineResetBtn) {
    fineResetBtn.addEventListener("click", () => {
      if (activeCfgScope === "session") {
        saveConfigPatch({ scope: "session", clearSessionOverride: true }, false);
      } else {
        saveConfigPatch({ scope: "global", reset: true }, false);
      }
    });
  }
  syncAllCardStates();
}
