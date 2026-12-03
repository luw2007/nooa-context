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
    ? "超提醒线未履约"
    : effectiveColdOpportunity
      ? "零成本冷窗"
      : reg.labelZh;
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
  const cpLabel = nooa.latestCheckpoint ? `CP#${nooa.latestCheckpoint.id}` : "无CP";
  const runway = s.runway || {};
  const burnRate = runway.burnRatePerTurn || 0;
  const sentCount = sig.totalSignalsSent || 0;
  const ackedCount = sig.totalSignalsAcked || 0;
  const compLabel = sentCount > 0 ? `${ackedCount}/${sentCount}` : "静默";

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
    tight: { label: "省流精控", sub: "120K · 180K", desc: "适配 200K 或严控成本：120K 起效 · 180K 提醒 · 30K 归档 · 8K/轮增速 · 5轮冷却" },
    balanced: { label: "平衡推荐", sub: "250K · 350K", desc: "适配 500K 主力研发：250K 起效 · 350K 提醒 · 50K 归档 · 12K/轮增速 · 8轮冷却" },
    relaxed: { label: "长程免扰", sub: "300K · 460K", desc: "适配 500K–1M 低打扰长跑：300K 起效 · 460K 提醒 · 80K 归档 · 20K/轮增速 · 12轮冷却" }
  };
  const curMinActiveTok = cfgObj.minActiveTokens ?? thresholds.minActiveTokens ?? 250000;
  const presetBadgeLabel = presetMap[activePreset] ? presetMap[activePreset].label : "自定义";
  const presetDesc = presetMap[activePreset]
    ? presetMap[activePreset].desc
    : `自定义策略：起效 ${curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "不限"} · 提醒 ${envTok > 0 ? fmtK(envTok) : "关"} · 步长 ${fmtK(thresholds.deltaVarTokens || 50000)} · 冷却 ${thresholds.cooldownTurns || 8}轮`;
  const envLabel = envTok > 0 ? fmtK(envTok) : "关";
  const cfgOpen = Boolean(state.envCfgOpen);
  const fineOpen = Boolean(state.fineCfgOpen);
  const curVelTok = cfgObj.toolVelocityTokens ?? thresholds.toolVelocityTokens ?? 12000;
  const curDupTok = cfgObj.dupReclaimTokens ?? thresholds.dupReclaimTokens ?? 8000;
  const curColdTok = cfgObj.minColdReclaimTokens ?? thresholds.minColdReclaimTokens ?? 30000;
  const curCooldown = cfgObj.cooldownTurns ?? thresholds.cooldownTurns ?? 8;
  const curTtl = state.pendingTtlSec ?? cfgObj.ttlSeconds ?? thresholds.ttlSeconds ?? 300;
  const heroHintText = `${fmtK(active)} · Hit ${liveColdByTtl ? 0 : (s.lastTurnCacheHitPct ?? 0)}% · ${effectiveRegimeLabel}`;

  const dupNames = (diag?.duplicateReads || []).map((d) => `${d.basename}×${d.count}`).slice(0, 4).join(", ");
  const compactCmd = buildCompactCommand(state.session, diag);
  const governPrompt = reg.envelopeExceeded
    ? `当前上下文已达 ${fmtK(active)}（超过可配置软提醒线，非阻塞）。请先完成当前原子步验证，再调用 nooa_checkpoint（服务端会自动合并历史归档）；同任务延续用 /compact，换阶段用 relay: true。`
    : `当前增量冗余约 ${fmtK(diag?.reclaimableTokens || 0)}（${dupNames || "长工具输出"}）。若你正处于未闭合跨文件修改或剩 <=2 轮收尾可直接忽略；否则请先调用 nooa_archive 沉淀当前阶段，并将后续多文件检索交给 invoke_subagent。`;
  const canSendLive = Boolean(window.sidecar && window.sidecar.agent && window.sidecar.agent.sendMessage);
  const governLabel = canSendLive ? "让 AI 归档进度" : "复制归档指令";

  const plainStatusMap = {
    cruise: "热缓存巡航",
    storm: "增长较快",
    cold: "冷窗可接力",
    envelope_notice: "已超提醒线"
  };
  const displayRegimeLabel = plainStatusMap[effectiveRegimeKey] || effectiveRegimeLabel;
  const missTotal = Number(s.totalMissTokens) || 0;
  const missColor = missTotal >= 500000 ? "var(--nc-red)" : (missTotal >= 200000 ? "var(--nc-amber)" : "var(--nc-text)");

  document.getElementById("hero-card").innerHTML = `
    <div class="section-head" id="hero-card-head" style="margin-bottom:0;">
      <span class="section-title">上下文概览与策略</span>
      <span class="pin-tag" title="核心锚点区块常驻展开，不可收起">常驻</span>
    </div>
    <div id="hero-card-body" class="card-body-wrap">
    <div class="hero-top">
      <div>
        <div class="hero-num">${esc(fmtK(active))} <span class="pill ${regimePillCls}">${esc(displayRegimeLabel)}</span></div>
        <div class="hero-sub">上限 ${esc(fmtK(thresholds.modelWindowTokens || 500000))} · ${esc(s.totalTurns || 0)} 轮 · 均增 +${esc(fmtK(burnRate))}/轮</div>
      </div>
      <div style="text-align:right">
        <div class="mono" style="font-size:15px;font-weight:700;color:${liveColdByTtl ? "var(--nc-muted)" : "var(--nc-green)"}">${esc(liveColdByTtl ? 0 : (s.lastTurnCacheHitPct ?? 0))}%</div>
        <div style="font-size:9.5px;color:var(--nc-muted)">${liveColdByTtl ? "续聊需全价重算" : "热缓存省 90%"}</div>
      </div>
    </div>
    <div class="budget-wrap">
      <div style="width:${cacheW}%;background:var(--nc-green)"></div>
      <div style="width:${uncachedW}%;background:var(--nc-amber)"></div>
      <div class="budget-tick" style="left:${ttftPos}%" title="150K 响应延迟拐点"></div>
      ${envPos ? `<div class="budget-tick" style="left:${envPos}%;background:var(--nc-red)" title="可配置提醒线: ${esc(fmtK(envTok))}"></div>` : ""}
    </div>
    <div class="budget-labels">
      <span>0</span>
      <span>150K 拐点</span>
      ${envTok > 0 ? `<span style="color:var(--nc-red)">提醒 ${esc(fmtK(envTok))}</span>` : `<span>提醒关闭</span>`}
      <span>${esc(fmtK(Math.round(cap)))}</span>
    </div>
    <div class="micro-grid">
      <div class="micro-box" title="本会话所有轮次未命中缓存的 Token 总和 sum(token miss)；当前新增变量 +${esc(fmtK(reg.deltaVarTokens || 0))}">
        <div class="micro-k">累计未命中</div>
        <div class="micro-v" style="color:${missColor}">${esc(fmtK(missTotal))}</div>
      </div>
      <button id="jump-break-btn" class="micro-btn" title="点击跳转到最近一次缓存中断；右侧为建议响应情况">
        <div class="micro-k">中断 / 响应</div>
        <div class="micro-v" style="color:${(s.cacheBreakCount || 0) > 0 ? "var(--nc-red)" : "var(--nc-text)"}">${esc(s.cacheBreakCount ?? 0)}次 · ${esc(compLabel)}</div>
      </button>
      <div class="micro-box" title="已保存的记忆归档条数与最新检查点">
        <div class="micro-k">归档 / 检查点</div>
        <div class="micro-v">${esc(archCount)}归 · ${esc(cpLabel)}</div>
      </div>
    </div>
    <div class="env-cfg-row">
      <span>策略 <strong class="mono">${esc(presetBadgeLabel)}</strong>${hasSessionOverride ? `<span class="scope-pill">本会话</span>` : ""} · 起效 <span class="mono">${esc(curMinActiveTok > 0 ? fmtK(curMinActiveTok) : "不限")}</span> · 提醒 <span class="mono">${esc(envLabel)}</span> · 步长 <span class="mono">${esc(fmtK(thresholds.deltaVarTokens || 50000))}</span></span>
      <button id="toggle-env-cfg" class="env-preset-btn">${cfgOpen ? "收起" : "策略配置"}</button>
    </div>
    ${cfgOpen ? `
      <div class="env-cfg-panel">
        <div class="scope-row">
          <div class="scope-seg">
            <button type="button" data-cfg-scope="session" class="${activeCfgScope === "session" ? "active" : ""}">仅当前会话</button>
            <button type="button" data-cfg-scope="global" class="${activeCfgScope === "global" ? "active" : ""}">全局默认</button>
          </div>
          ${hasSessionOverride ? `<button type="button" id="clear-session-cfg-btn" class="env-preset-btn" title="清除本会话独立覆盖，恢复继承全局策略">继承全局</button>` : ""}
        </div>
        <div class="preset-grid">
          ${["tight", "balanced", "relaxed"].map((pid) => `
            <button type="button" class="preset-card ${activePreset === pid ? "active" : ""}" data-strategy-preset="${pid}">
              <span>${esc(presetMap[pid].label)}</span>
              <span class="preset-sub">${esc(presetMap[pid].sub)}</span>
            </button>
          `).join("")}
        </div>
        <div class="preset-desc">${esc(presetDesc)}${activeCfgScope === "session" ? "（保存仅作用于当前会话）" : "（保存为全局默认策略）"}</div>
        <button type="button" id="toggle-fine-cfg" class="fine-toggle-btn">
          <span>精细化调整（6 维物理阈值）</span>
          <span>${fineOpen ? "收起 ▴" : "展开 ▾"}</span>
        </button>
        ${fineOpen ? `
          <div class="fine-grid">
            <div class="fine-field">
              <label for="cfg-min-active-k">0. 治理起效门槛 (K, 0=不限)</label>
              <input id="cfg-min-active-k" type="number" min="0" step="10" value="${Math.round(curMinActiveTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-envelope-k">1. 提醒线 (K, 0=关)</label>
              <input id="cfg-envelope-k" type="number" min="0" step="10" value="${Math.round(envTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-delta-k">2. 归档步长 (K)</label>
              <input id="cfg-delta-k" type="number" min="5" step="5" value="${Math.round((thresholds.deltaVarTokens || 50000) / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-vel-k">3a. 工具增速门槛 (K/轮)</label>
              <input id="cfg-vel-k" type="number" min="0" step="1" value="${Math.round(curVelTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-dup-k">3b. 重复读门槛 (K, 0=关)</label>
              <input id="cfg-dup-k" type="number" min="0" step="1" value="${Math.round(curDupTok / 1000)}" />
            </div>
            <div class="fine-field">
              <label for="cfg-cooldown">4. 退避冷却 (轮, 2-30)</label>
              <input id="cfg-cooldown" type="number" min="2" max="30" step="1" value="${curCooldown}" />
            </div>
            <div class="fine-field">
              <label for="cfg-cold-k">5a. 冷窗最低冗余 (K)</label>
              <input id="cfg-cold-k" type="number" min="0" step="5" value="${Math.round(curColdTok / 1000)}" />
            </div>
          </div>
          <div class="fine-field">
            <label>5b. 云端缓存 TTL 档位（需匹配模型服务端真实 TTL）</label>
            <div class="ttl-seg">
              <button type="button" data-ttl-opt="300" class="${curTtl <= 600 ? "active" : ""}">标准 5 分钟 (300s)</button>
              <button type="button" data-ttl-opt="3600" class="${curTtl > 600 ? "active" : ""}">扩展 1 小时 (3600s)</button>
            </div>
          </div>
          <div class="hero-cta-row" style="margin-top:2px;">
            <button type="button" id="fine-save-btn" class="btn-primary">保存微调</button>
            <button type="button" id="fine-reset-btn">${activeCfgScope === "session" ? "恢复继承全局" : "恢复默认 (平衡)"}</button>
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
    const ICON_AI = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5l1.6 4.2L13.8 7.3 9.6 8.9 8 13.1 6.4 8.9 2.2 7.3l4.2-1.6z"/></svg>`;
    const ICON_USER = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="5.2" r="2.7"/><path d="M3 13.5c.8-2.3 2.7-3.5 5-3.5s4.2 1.2 5 3.5"/></svg>`;
    const ICON_COPY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.4"/><path d="M10.5 5.5V3.7A1.2 1.2 0 0 0 9.3 2.5H3.7A1.2 1.2 0 0 0 2.5 3.7v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8"/></svg>`;
    const ICON_DOC = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 2.2h5.2l2.4 2.4v9.2a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z"/><path d="M9.4 2.2v2.4h2.4M5.4 8h5.2M5.4 10.6h3.6"/></svg>`;
    const ICON_INSPECT = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.3"/><path d="M10.3 10.3l3.2 3.2"/></svg>`;
    const ICON_RELAY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3"/></svg>`;

    let toneCls = "tone-green";
    let dotColor = "var(--nc-green)";
    let badgeCls = regimePillCls;
    let badgeText = displayRegimeLabel;
    let summaryHtml = `热缓存生效中（省 90% 费用，热缓存命中 <span class="mono">${esc(s.warmCacheHitPct ?? 0)}%</span>），保持正常对话即可，<strong>暂不建议压缩</strong>。`;
    let bullets = [`· 当前单轮成本约 ${fmtK(be.stayCostTokens || 0)}（强行压缩需 ${be.kStar || 1} 轮回本）`];
    let aiMetaText = canSendLive ? "发往对话 / 随时可新开" : "复制给 AI / 随时可新开";
    let aiButtonsHtml = `
      <div class="action-lane-btns">
        <button id="action-send-govern" class="btn-ai" title="让 AI 整理并保存当前阶段进度">${ICON_AI}<span class="btn-label">${esc(governLabel)}</span></button>
        <button id="hero-relay-btn" class="btn-ai-demoted" title="当前热缓存生效中，暂不建议新开对话（仍可随时点击使用）">${ICON_RELAY}<span class="btn-label">新开对话继续</span></button>
      </div>
    `;
    let userButtonsHtml = `
      <div class="action-lane-btns">
        <button id="hero-compact-btn" class="btn-user-demoted" title="复制带进度摘要的 /compact 指令，粘贴到对话即可压缩上下文">${ICON_COPY}<span class="btn-label">复制 /compact 压缩指令</span></button>
        <button id="action-view-pack" class="btn-user" title="本地免费整理当前进度，可直接粘贴到新对话（0 Token）">${ICON_DOC}<span class="btn-label">查看 / 复制交接摘要</span></button>
      </div>
    `;

    if (effectiveColdOpportunity) {
      toneCls = "tone-accent";
      dotColor = "var(--nc-cyan)";
      badgeCls = "pill-cold-win";
      badgeText = `${displayRegimeLabel} · 首轮立省 ~${fmtK(coldFirstSave)}`;
      summaryHtml = `会话静置已超过缓存有效期，续聊将按全价 <span class="mono">${esc(fmtK(active))}</span> 重算。此时<strong>新开对话继续</strong>不会损失缓存。`;
      bullets = [
        `· 已汇总 ${archCount} 条归档与最新进度，本地免费整理交接摘要`,
        `· 也可复制 /compact 压缩指令，在当前窗口内压缩上下文`
      ];
      aiMetaText = canSendLive ? "推荐新开 / 发往对话" : "推荐新开 / 复制给 AI";
      aiButtonsHtml = `
        <div class="action-lane-btns">
          <button id="hero-relay-btn" class="btn-relay-rec" title="当前推荐：缓存已过期，新开干净对话零缓存损失">${ICON_RELAY}<span class="btn-label">新开对话继续</span></button>
          <button id="action-send-govern" class="btn-ai" title="让 AI 整理并保存当前阶段进度">${ICON_AI}<span class="btn-label">${esc(governLabel)}</span></button>
        </div>
      `;
      userButtonsHtml = `
        <div class="action-lane-btns">
          <button id="hero-compact-btn" class="btn-user-accent" title="复制带进度摘要的 /compact 指令，粘贴到对话即可压缩上下文">${ICON_COPY}<span class="btn-label">复制 /compact 压缩指令</span></button>
          <button id="action-view-pack" class="btn-user" title="本地免费整理当前进度，可直接粘贴到新对话（0 Token）">${ICON_DOC}<span class="btn-label">查看 / 复制交接摘要</span></button>
        </div>
      `;
    } else if (reg.unackedOverEnvelope || reg.envelopeExceeded) {
      toneCls = "tone-red";
      dotColor = "var(--nc-red)";
      badgeCls = "pill-danger";
      badgeText = `${displayRegimeLabel} · ${fmtK(envTok)}`;
      summaryHtml = `当前上下文已超过配置的 <span class="mono">${esc(fmtK(envTok))}</span> 提醒线（不强制拦截）。当前步骤收尾后建议新开对话继续或压缩。`;
      bullets = [
        `· 累计未命中 ${fmtK(missTotal)} · 已备好交接摘要（0 Token）`,
        `· 归档 ${archCount} 条 · 检查点 ${cpLabel}`
      ];
      aiMetaText = canSendLive ? "推荐新开 / 发往对话" : "推荐新开 / 复制给 AI";
      aiButtonsHtml = `
        <div class="action-lane-btns">
          <button id="hero-relay-btn" class="btn-relay-rec" title="当前推荐：已超提醒线，新建干净对话并自动带入当前进度">${ICON_RELAY}<span class="btn-label">新开对话继续</span></button>
          <button id="action-send-govern" class="btn-ai" title="让 AI 整理并保存当前阶段进度">${ICON_AI}<span class="btn-label">${esc(governLabel)}</span></button>
        </div>
      `;
      userButtonsHtml = `
        <div class="action-lane-btns">
          <button id="hero-compact-btn" class="btn-user-accent" title="复制带进度摘要的 /compact 指令，粘贴到对话即可压缩上下文">${ICON_COPY}<span class="btn-label">复制 /compact 压缩指令</span></button>
          <button id="action-view-pack" class="btn-user" title="本地免费整理当前进度，可直接粘贴到新对话（0 Token）">${ICON_DOC}<span class="btn-label">查看 / 复制交接摘要</span></button>
        </div>
      `;
    } else if (diag && (diag.issueCount > 0 || effectiveRegimeKey === "storm")) {
      toneCls = "tone-amber";
      dotColor = "var(--nc-amber)";
      badgeCls = "pill-partial";
      badgeText = `${displayRegimeLabel} · 可省 ~${fmtK(diag.reclaimableTokens || 0)}`;
      summaryHtml = `热缓存仍在生效（省 90% 费用），<strong>不建议现在强行压缩</strong>；但检测到新增冗余较多，建议先沉淀归档或查看冗余明细。`;
      const dupTop = (diag.duplicateReads || []).slice(0, 2).map((d) => `${d.basename} (×${d.count})`).join("、");
      bullets = [
        dupTop ? `· 重复读取 ${diag.duplicateReads.length} 项：${dupTop}` : `· 检测到 ${diag.issueCount} 项上下文冗余`,
        `· 新增变量上下文 +${fmtK(reg.deltaVarTokens || 0)}（步长 ${fmtK(thresholds.deltaVarTokens || 25000)}）`
      ];
      aiMetaText = canSendLive ? "发往对话 / 随时可新开" : "复制给 AI / 随时可新开";
      aiButtonsHtml = `
        <div class="action-lane-btns">
          <button id="action-send-govern" class="btn-ai-primary" title="让 AI 整理并保存当前阶段进度">${ICON_AI}<span class="btn-label">${esc(governLabel)}</span></button>
          <button id="hero-relay-btn" class="btn-ai-demoted" title="当前热缓存生效中，暂不建议新开对话（仍可随时点击使用）">${ICON_RELAY}<span class="btn-label">新开对话继续</span></button>
        </div>
      `;
      userButtonsHtml = `
        <div class="action-lane-btns">
          <button id="opt-banner" class="btn-user-accent" title="展开下方诊断面板查看冗余明细">${ICON_INSPECT}<span class="btn-label">查看冗余明细</span></button>
          <button id="hero-compact-btn" class="btn-user-demoted" title="复制带进度摘要的 /compact 指令，粘贴到对话即可压缩上下文">${ICON_COPY}<span class="btn-label">复制 /compact 压缩指令</span></button>
        </div>
        <div class="action-lane-btns single">
          <button id="action-view-pack" class="btn-user" title="本地免费整理当前进度，可直接粘贴到新对话（0 Token）">${ICON_DOC}<span class="btn-label">查看 / 复制交接摘要</span></button>
        </div>
      `;
    }

    const ctasHtml = `
      <div class="action-lanes">
        <div class="action-lane action-lane-ai" data-actor="ai">
          <div class="action-lane-head">
            <span class="action-lane-role">${ICON_AI}<span>AI 执行</span></span>
            <span class="action-lane-meta">${esc(aiMetaText)}</span>
          </div>
          ${aiButtonsHtml}
        </div>
        <div class="action-lane action-lane-user" data-actor="user">
          <div class="action-lane-head">
            <span class="action-lane-role">${ICON_USER}<span>用户操作</span></span>
            <span class="action-lane-meta">仅本地复制 / 查看 · 0 Token</span>
          </div>
          ${userButtonsHtml}
        </div>
      </div>
    `;

    actionCardEl.className = `card action-card ${toneCls}`;
    actionCardEl.innerHTML = `
      <div class="section-head card-head-clickable" id="action-card-head" data-card-head="action-card">
        <span class="section-title" style="display:inline-flex;align-items:center;gap:6px;">
          <i class="dot" style="background:${dotColor};margin-right:0;"></i>
          <span>建议操作</span>
          <span class="pill ${badgeCls}">${esc(badgeText)}</span>
        </span>
        <button id="toggle-action-btn" class="chart-toggle-btn" type="button" aria-expanded="true">收起 ▴</button>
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
  const actionSendGovernBtn = document.getElementById("action-send-govern");
  if (actionSendGovernBtn) {
    actionSendGovernBtn.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const labelEl = btn.querySelector(".btn-label") || btn;
      if (canSendLive) {
        btn.disabled = true;
        labelEl.textContent = "派发中...";
        try {
          await window.sidecar.agent.sendMessage(governPrompt, state.conversationId);
          labelEl.textContent = "已派发至会话";
        } catch {
          await copyTextWithFeedback(btn, governPrompt, "已改为复制Prompt");
        } finally {
          btn.disabled = false;
        }
      } else {
        await copyTextWithFeedback(btn, governPrompt, "已复制Prompt");
      }
    });
  }
  const actionViewPackBtn = document.getElementById("action-view-pack");
  if (actionViewPackBtn) {
    actionViewPackBtn.addEventListener("click", async () => {
      try {
        const pack = await fetchJson(`/api/recovery-pack?conversationId=${encodeURIComponent(state.conversationId)}`);
        openStaticTextModal({
          title: `会话交接摘要（已合并 ${pack.archiveCount} 条归档 · 0 Token）`,
          meta: `conversation ${state.conversationId.slice(0, 8)} · 本地免费生成`,
          fullText: pack.markdown || ""
        });
      } catch {}
    });
  }
  const heroCompactBtn = document.getElementById("hero-compact-btn");
  if (heroCompactBtn) {
    heroCompactBtn.addEventListener("click", (e) => {
      copyTextWithFeedback(e.currentTarget, compactCmd, "已复制 /compact");
    });
  }
  const heroRelayBtn = document.getElementById("hero-relay-btn");
  if (heroRelayBtn) {
    heroRelayBtn.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const labelEl = btn.querySelector(".btn-label") || btn;
      btn.disabled = true;
      labelEl.textContent = "拼装接力中...";
      try {
        const res = await postJson("/api/relay", { conversationId: state.conversationId });
        if (res.ok && res.conversationId) {
          labelEl.textContent = `已新开 ${res.conversationId.slice(0, 8)}`;
          if (window.sidecar?.ui?.toggleConversation) {
            await window.sidecar.ui.toggleConversation(res.conversationId);
          }
        } else if (res.markdown) {
          await copyTextWithFeedback(btn, res.markdown, "已复制交接摘要");
        } else {
          labelEl.textContent = "新开对话失败";
        }
      } catch {
        labelEl.textContent = "新开对话失败";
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
        statusEl.textContent = "保存中...";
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
        statusEl.textContent = `保存失败 (${err?.message || "unknown"})：请刷新或重启 NOOA 侧边栏进程`;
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
