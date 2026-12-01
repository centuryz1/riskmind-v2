(() => {
  function esc(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const KIND_LABELS = {
    anchor: "基线",
    diagnostic: "原因分析",
    ablation: "对比实验",
    falsification: "对照验证",
  };

  const AXIS_LABELS = {
    data: "样本数据",
    split: "切分方式",
    features: "入模特征",
    encoding: "分箱规则",
    model: "模型参数",
    eval_protocol: "评估口径",
    postprocess: "评分校准",
    composite: "多项调整",
  };

  const DECISION_LABELS = {
    candidate: "待定",
    promoted: "当前采用",
    discarded: "已放弃",
    diagnostic_done: "已分析",
    falsified: "无提升",
    archived: "历史版本",
  };

  const METRIC_LABELS = {
    oof_auc: "开发 OOF AUC",
    oof_ks: "开发 OOF KS",
    train_auc: "训练 AUC",
    train_ks: "训练 KS",
    val_auc: "开发验证 AUC",
    val_ks: "开发验证 KS",
    dev_auc: "开发验证 AUC",
    dev_ks: "开发验证 KS",
    cv_auc: "交叉验证 AUC",
    cv_ks: "交叉验证 KS",
    brier: "概率误差 Brier",
    log_loss: "对数损失",
    oot_auc: "OOT AUC",
    oot_ks: "OOT KS",
    group_auc: "分组 AUC",
    top10_lift: "Top10% 提升度",
    worst_slice_ks: "最差切片 KS",
    train_val_gap: "训练与验证差值",
    max_vif: "最大 VIF",
    max_feature_psi: "最大变量 PSI",
    feature_count: "入模变量数",
    non_monotonic_count: "非单调特征",
    neg_coef_count: "负系数特征",
  };

  function fmtMetricLabel(key) {
    return METRIC_LABELS[key] || String(key || "");
  }

  function fmtMetric(v) {
    if (typeof v === "number" && Number.isFinite(v)) {
      if (Math.abs(v) >= 100 || Number.isInteger(v)) return String(v);
      return v.toFixed(4);
    }
    if (typeof v === "boolean") return v ? "是" : "否";
    return v === null || v === undefined ? "-" : String(v);
  }

  function fmtDelta(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) return "";
    return `${v >= 0 ? "+" : ""}${v.toFixed(4)}`;
  }

  function deltaClass(key, value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return "";
    const lowerBetter = ["train_val_gap", "max_vif", "max_feature_psi", "non_monotonic_count", "neg_coef_count", "brier", "log_loss"].includes(key);
    const higherBetter = /(?:^|_)(?:auc|ks)$/.test(key) || /(?:^|_)lift$/.test(key);
    if (!lowerBetter && !higherBetter) return "";
    return (lowerBetter ? value < 0 : value > 0) ? "is-pos" : "is-neg";
  }

  function verdictBadge(critic) {
    if (!critic) return `<span class="rw-critic is-pending">待校验</span>`;
    if (critic.verdict === "passed") {
      return `<span class="rw-critic is-passed" title="${esc(critic.summary || "")}">✓ 达标</span>`;
    }
    if (critic.verdict === "warn") {
      return `<span class="rw-critic is-warn" title="${esc((critic.warnings || []).join("；"))}">⚠ 需关注</span>`;
    }
    return `<span class="rw-critic is-rejected" title="${esc((critic.guardrailFailures || []).join("；"))}">✕ 未达标</span>`;
  }

  function resolveLinkedCharts(champ, charts) {
    const explicitSet = new Set([
      ...(champ?.chartFilenames || []).map((n) => String(n).split("/").pop()),
      ...(champ?.artifactPaths || []).filter((p) => /\.(png|jpe?g|webp)$/i.test(p)).map((p) => String(p).split("/").pop()),
    ]);
    const indexedCharts = (charts || []).map((chart, index) => ({ chart, index, figNo: index + 1 }));
    let linked = indexedCharts.filter(({ chart }) => explicitSet.has(chart.filename));
    if (!linked.length) {
      linked = indexedCharts.filter(
        ({ chart }) => chart.category === "review" || chart.category === "diagnostic" || /scorecard|ceiling|forest/i.test(chart.filename || ""),
      );
    }
    if (!linked.length) linked = indexedCharts;
    return linked.slice(0, 4);
  }

  function renderEmptyState(state, readOnly) {
    const autonomy = state.autonomyMode || "copilot";
    const ootLocked = state.evalProtocol?.ootLocked !== false;
    return `
      <div class="rw-empty-card">
        <div class="rw-empty-title">还没有实验记录</div>
        <p class="rw-empty-desc">跑出第一版基线模型后，后面每次调特征、改分箱或换参数的效果变化和校验结果，都会记在这里。</p>
        ${!readOnly ? `
          <div class="rw-empty-actions">
            <button type="button" class="pri-btn sm" data-rw-quickstart="baseline">先跑一版基线模型</button>
            <button type="button" class="ghost-btn sm" data-rw-quickstart="audit">先检查数据质量</button>
          </div>` : ""}
        <div class="rw-empty-foot">
          当前：${autonomy === "stage_cruise" ? "自动推进" : "每步确认"} · OOT 样本${ootLocked ? "已锁定" : "已放开"}
        </div>
      </div>`;
  }

  function renderSettingsPanel(state, builtinAntiPatterns, readOnly) {
    const autonomy = state.autonomyMode || "copilot";
    const ootLocked = state.evalProtocol?.ootLocked !== false;
    const rules = state.guardrails || [];
    const beliefs = state.beliefs || [];
    const anomalies = beliefs.filter((b) => b.kind === "open_anomaly");
    const verified = beliefs.filter((b) => b.kind === "verified");
    const antiPatterns = beliefs.filter((b) => b.kind === "anti_pattern");

    const rulesHtml = rules.map((r) => `
      <div class="rw-rule-row${r.active ? "" : " is-inactive"}">
        <label class="rw-rule-toggle">
          <input type="checkbox" data-rw-toggle-rule="${esc(r.id)}" ${r.active ? "checked" : ""} ${readOnly ? "disabled" : ""} />
          <div>
            <strong>${esc(r.name)}</strong>
            ${r.expression ? `<code class="rw-expr">${esc(r.expression)}</code>` : ""}
            <div class="rw-rule-desc">${esc(r.description)}</div>
          </div>
        </label>
        ${!readOnly && r.source === "user" ? `<button type="button" class="danger-link" data-rw-del-rule="${esc(r.id)}">删除</button>` : ""}
      </div>`).join("");

    const beliefBlock = (title, items) => {
      if (!items.length) return "";
      return `
        <div class="rw-belief-sec">
          <h5>${esc(title)} <span class="rw-count">${items.length}</span></h5>
          ${items.map((b) => `
            <div class="rw-belief-card is-${esc(b.kind)} status-${esc(b.status)}">
              <div class="rw-belief-head">
                <strong>${b.code ? `[${esc(b.code)}] ` : ""}${esc(b.title)}</strong>
                <span class="rw-belief-status">${esc(b.status === "resolved" ? "已解决" : b.status === "active" ? "生效中" : b.status)}</span>
              </div>
              <p>${esc(b.detail)}</p>
              <div class="rw-belief-foot">
                <span>关联版本：${esc((b.evidenceRunIds || []).join(", ") || "待关联")}</span>
                ${!readOnly && b.kind === "open_anomaly" && b.status === "active"
                  ? `<button type="button" class="ghost-btn sm" data-rw-resolve-belief="${esc(b.id)}">标为已解决</button>` : ""}
              </div>
            </div>`).join("")}
        </div>`;
    };

    const hasBeliefRecords = anomalies.length || verified.length || antiPatterns.length || builtinAntiPatterns?.length;

    return `
      <section class="rw-settings-panel" aria-label="设置与标准">
        <div class="rw-settings-block">
          <h4>运行方式与验证保护</h4>
          <div class="rw-setting-row">
            <div class="rw-setting-copy">
              <strong>推进方式</strong>
              <p class="rw-setting-desc">${autonomy === "stage_cruise"
                ? "按当前目标连续跑完本轮实验，完成后汇总结果"
                : "每次优化前先给方案，你确认后再跑"}</p>
            </div>
            <div class="seg-mini" role="group" aria-label="推进方式">
              <button type="button" data-rw-autonomy="copilot" class="${autonomy === "copilot" ? "is-active" : ""}" ${readOnly ? "disabled" : ""}>每步确认</button>
              <button type="button" data-rw-autonomy="stage_cruise" class="${autonomy === "stage_cruise" ? "is-active" : ""}" ${readOnly ? "disabled" : ""}>自动推进</button>
            </div>
          </div>
          <div class="rw-setting-row">
            <div class="rw-setting-copy">
              <strong>时间外样本（OOT）保护 · <span class="rw-oot-status ${ootLocked ? "is-locked" : "is-unlocked"}">${ootLocked ? "已锁定" : "已放开"}</span></strong>
              <p class="rw-setting-desc">调优阶段先不看时间外验证样本（OOT），避免调参过拟合；模型基本定型后再放开做最终验证</p>
            </div>
            <button type="button" class="ghost-btn sm rw-oot-btn ${ootLocked ? "is-locked" : "is-unlocked"}" data-rw-oot-toggle="${ootLocked ? "unlock" : "lock"}" ${readOnly ? "disabled" : ""}>
              ${ootLocked ? "放开验证" : "重新锁定"}
            </button>
          </div>
        </div>

        <div class="rw-settings-block">
          <h4>模型验收标准</h4>
          <div class="rw-rule-list">${rulesHtml}</div>
          ${!readOnly ? `<form class="rw-add-rule-form" id="rwAddRuleForm">
            <input type="text" id="rwNewRuleName" placeholder="输入标准名称，如：单特征 PSI < 0.05" required />
            <input type="text" id="rwNewRuleExpr" placeholder="可选自动判断条件，如 max_feature_psi < 0.05" />
            <button type="submit" class="pri-btn sm">+ 添加</button>
          </form>` : ""}
        </div>

        ${hasBeliefRecords ? `
          <div class="rw-settings-block">
            <h4>问题与经验记录</h4>
            ${beliefBlock("待处理问题", anomalies)}
            ${beliefBlock("已确认结论", verified)}
            ${beliefBlock("失效尝试记录", antiPatterns)}
            ${builtinAntiPatterns?.length ? `
              <details class="rw-builtin-ap">
                <summary>常见建模注意事项（${builtinAntiPatterns.length} 条）</summary>
                <div class="rw-ap-list">
                  ${builtinAntiPatterns.map((ap) => `
                    <div class="rw-ap-item">
                      <b>${esc(ap.code)} · ${esc(ap.title)}</b>
                      <div>影响：${esc(ap.consequence)}</div>
                      <div>建议：${esc(ap.rule)}</div>
                    </div>`).join("")}
                </div>
              </details>` : ""}
          </div>` : ""}
      </section>`;
  }

  function renderChampionHero(state, readOnly, charts) {
    const runs = state.runs || [];
    const champ = runs.find((r) => r.id === state.championRunId);
    const primaryKey = state.evalProtocol?.primaryMetric || "oof_auc";

    if (!champ) {
      return `
        <section class="rw-champ-pending">
          <span>尚未确定采用模型，可在下方版本列表中一键设为采用版本。</span>
          ${!readOnly && runs.length ? `<button type="button" class="ghost-btn sm" data-rw-export-report="1">生成评审报告</button>` : ""}
        </section>`;
    }

    const metricEntries = Object.entries(champ.metrics || {});
    const primaryEntry = metricEntries.find(([k]) => k === primaryKey);
    const otherEntries = metricEntries.filter(([k]) => k !== primaryKey);
    const heroMetrics = primaryEntry ? [primaryEntry, ...otherEntries.slice(0, 3)] : metricEntries.slice(0, 4);
    const extraMetrics = primaryEntry ? otherEntries.slice(3) : metricEntries.slice(4);
    const linkedCharts = resolveLinkedCharts(champ, charts);
    const hasDetails = Boolean(extraMetrics.length || champ.hypothesis || champ.artifactPaths?.length || champ.critic);

    return `
      <section class="rw-champ-hero" aria-label="当前采用模型">
        <div class="rw-champ-hero-head">
          <div class="rw-champ-badges">
            <span class="rw-badge is-champ">★ 当前采用</span>
            <strong class="rw-champ-id">${esc(champ.id)}</strong>
          </div>
          ${verdictBadge(champ.critic)}
        </div>
        <h3 class="rw-champ-hero-title">${esc(champ.title)}</h3>
        <p class="rw-champ-hero-sub">${esc(AXIS_LABELS[champ.changedAxis] || champ.changedAxis)} · ${esc(champ.changeSummary)}</p>

        ${heroMetrics.length ? `
          <div class="rw-kpi-grid">
            ${heroMetrics.map(([k, v]) => {
              const delta = champ.deltaVsParent?.[k];
              const deltaCls = deltaClass(k, delta);
              return `
                <div class="rw-kpi-box" title="${esc(k)}">
                  <span>${esc(fmtMetricLabel(k))}</span>
                  <div class="rw-kpi-val-line">
                    <b>${esc(fmtMetric(v))}</b>
                    ${typeof delta === "number" ? `<small class="rw-delta ${deltaCls}">${esc(fmtDelta(delta))}</small>` : ""}
                  </div>
                </div>`;
            }).join("")}
          </div>` : ""}

        ${linkedCharts.length ? `
          <div class="rw-champ-charts-wrap">
            <div class="rw-champ-charts">
              ${linkedCharts.map(({ chart, index, figNo }) => `
                <button type="button" class="rw-champ-chart-thumb" data-rw-chart-index="${index}" title="${esc(chart.caption || chart.title || chart.filename)}">
                  <img src="${esc(chart.url)}" alt="${esc(chart.title || chart.filename)}" loading="lazy" />
                  <span><i class="fig-badge">Fig. ${figNo}</i>${esc(chart.title || chart.filename)}</span>
                </button>`).join("")}
            </div>
          </div>` : ""}

        ${!readOnly ? `
          <div class="rw-champ-actions">
            <button type="button" class="pri-btn sm" data-rw-export-report="1">生成评审报告</button>
            <button type="button" class="ghost-btn sm" data-rw-branch="${esc(champ.id)}">继续优化</button>
            <button type="button" class="ghost-btn sm" data-rw-distill="1">生成经验卡</button>
          </div>` : ""}

        ${hasDetails ? `
          <details class="rw-card-details rw-champ-details">
            <summary>更多指标与文件</summary>
            <div class="rw-details-body">
              ${champ.hypothesis ? `<p><b>调整原因：</b>${esc(champ.hypothesis)}</p>` : ""}
              ${champ.critic ? `
                <div class="rw-critic-detail">
                  <span>改动方式：${champ.critic.singleVariableOk ? "单因素对比" : "多项同时调整"}</span>
                  <span>数据泄露检查：${champ.critic.leakageOk ? "正常" : "存在风险"}</span>
                  <span>校验通过：${champ.critic.guardrailsPassed ?? 0} / ${champ.critic.guardrailsTotal ?? 0} 项</span>
                </div>` : ""}
              ${extraMetrics.length ? `
                <div class="rw-chip-row">
                  ${extraMetrics.map(([k, v]) => `<span class="rw-chip" title="${esc(k)}">${esc(fmtMetricLabel(k))}: ${esc(fmtMetric(v))}</span>`).join("")}
                </div>` : ""}
              ${champ.artifactPaths?.length ? `
                <div class="rw-champ-artifacts">
                  <b>关联文件：</b>
                  ${champ.artifactPaths.map((p) => `<button type="button" class="ghost-btn sm" data-rw-open-file="${esc(p)}">${esc(p)}</button>`).join("")}
                </div>` : ""}
            </div>
          </details>` : ""}
      </section>`;
  }

  function renderCompareCard(runA, runB, primaryKey) {
    if (!runA || !runB) return "";
    const keys = Array.from(new Set([primaryKey, ...Object.keys(runA.metrics || {}), ...Object.keys(runB.metrics || {})]))
      .filter((k) => runA.metrics?.[k] !== undefined || runB.metrics?.[k] !== undefined)
      .slice(0, 10);
    const featsA = runA.diff?.featuresAdded || [];
    const featsB = runB.diff?.featuresAdded || [];
    const onlyA = featsA.filter((f) => !featsB.includes(f));
    const onlyB = featsB.filter((f) => !featsA.includes(f));
    return `
      <section class="rw-compare-card" aria-label="版本并排对比">
        <div class="rw-compare-head">
          <div class="rw-compare-title">
            <strong>版本对比：${esc(runA.id)} vs ${esc(runB.id)}</strong>
            <span class="rw-compare-proto ${runA.evalProtocolVersion === runB.evalProtocolVersion ? "is-ok" : "is-warn"}">
              ${runA.evalProtocolVersion === runB.evalProtocolVersion ? "同口径可比" : `口径不一致 (v${runA.evalProtocolVersion} vs v${runB.evalProtocolVersion})`}
            </span>
          </div>
          <button type="button" class="ghost-btn sm" data-rw-clear-compare="1">清除对比</button>
        </div>
        <div class="rw-table-wrap">
          <table class="rw-table is-compact">
            <thead>
              <tr><th>指标</th><th>${esc(runA.id)}</th><th>${esc(runB.id)}</th><th>变化</th></tr>
            </thead>
            <tbody>
              ${keys.map((k) => {
                const a = runA.metrics?.[k];
                const b = runB.metrics?.[k];
                const d = typeof a === "number" && typeof b === "number" ? b - a : null;
                const dCls = deltaClass(k, d);
                return `<tr>
                  <td title="${esc(k)}">${esc(fmtMetricLabel(k))}</td>
                  <td>${esc(fmtMetric(a))}</td>
                  <td>${esc(fmtMetric(b))}</td>
                  <td class="rw-delta ${dCls}">${d === null ? "-" : esc(fmtDelta(d))}</td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
        ${(onlyA.length || onlyB.length) ? `<div class="rw-compare-feats">
          ${onlyA.length ? `<div><b>仅 ${esc(runA.id)} 新增特征：</b>${esc(onlyA.join("、"))}</div>` : ""}
          ${onlyB.length ? `<div><b>仅 ${esc(runB.id)} 新增特征：</b>${esc(onlyB.join("、"))}</div>` : ""}
        </div>` : ""}
      </section>`;
  }

  function renderRunCards(state, selectedCompareIds, readOnly) {
    const runs = state.runs || [];
    const primaryKey = state.evalProtocol?.primaryMetric || "oof_auc";
    const selectedSet = new Set(selectedCompareIds || []);
    const comparePair = selectedCompareIds?.length === 2
      ? [runs.find((r) => r.id === selectedCompareIds[0]), runs.find((r) => r.id === selectedCompareIds[1])]
      : null;

    const cardsHtml = runs.slice().reverse().map((run) => {
      const isChamp = run.id === state.championRunId;
      const primaryVal = run.metrics?.[primaryKey];
      const deltaVal = run.deltaVsParent?.[primaryKey];
      const deltaCls = deltaClass(primaryKey, deltaVal);
      const interval = run.bootstrapCi;
      const sigBadge = interval?.metric === primaryKey && [interval.ciLow, interval.ciHigh].every((value) => typeof value === "number" && Number.isFinite(value))
        ? `<span class="rw-sig">差值区间 ${esc(fmtMetric(interval.ciLow))} ～ ${esc(fmtMetric(interval.ciHigh))}</span>`
        : "";
      const secChips = (state.evalProtocol?.secondaryMetrics || [])
        .map((k) => run.metrics?.[k] !== undefined ? `<span class="rw-chip" title="${esc(k)}">${esc(fmtMetricLabel(k))}: ${esc(fmtMetric(run.metrics[k]))}</span>` : "")
        .filter(Boolean)
        .slice(0, 3)
        .join("");
      const auditMsgs = [...(run.critic?.guardrailFailures || []), ...(run.critic?.warnings || [])];
      const checked = selectedSet.has(run.id);
      const canPromote = !readOnly && !isChamp && run.kind !== "diagnostic" && run.critic?.leakageOk !== false;
      const canDiscard = !readOnly && run.decision !== "discarded" && run.decision !== "falsified";
      const decisionText = DECISION_LABELS[run.decision] || run.decision;

      return `
        <article class="rw-run-card${isChamp ? " is-champion" : ""}${checked ? " is-selected" : ""}">
          <div class="rw-run-card-head">
            <label class="rw-run-check-wrap">
              <input type="checkbox" data-rw-compare="${esc(run.id)}" ${checked ? "checked" : ""} aria-label="勾选 ${esc(run.id)} 参与对比" />
              <strong>${esc(run.id)}</strong>
            </label>
            <span class="rw-badge kind-${esc(run.kind)}">${esc(KIND_LABELS[run.kind] || run.kind)}</span>
            ${isChamp ? `<span class="rw-badge is-champ">★ 当前采用</span>` : `<span class="rw-decision-pill">${esc(decisionText)}</span>`}
            <span class="rw-run-head-right">${verdictBadge(run.critic)}</span>
          </div>

          <div class="rw-run-card-main">
            <div class="rw-run-card-info">
              <div class="rw-run-title">${esc(run.title)}</div>
              <div class="rw-change-text">
                ${run.parentId ? `<span class="rw-parent-tag">基于 ${esc(run.parentId)} · </span>` : ""}调整${esc(AXIS_LABELS[run.changedAxis] || run.changedAxis)}：${esc(run.changeSummary)}
              </div>
            </div>
            <div class="rw-run-card-metric">
              <div class="rw-metric-lbl" title="${esc(primaryKey)}">${esc(fmtMetricLabel(primaryKey))}</div>
              <div class="rw-metric-val">
                <b>${esc(fmtMetric(primaryVal))}</b>
                ${typeof deltaVal === "number" ? `<span class="rw-delta ${deltaCls}">${esc(fmtDelta(deltaVal))}</span>` : ""}
              </div>
              ${sigBadge}
            </div>
          </div>

          ${secChips ? `<div class="rw-chip-row">${secChips}</div>` : ""}

          <div class="rw-run-card-foot">
            <details class="rw-card-details">
              <summary>详情</summary>
              <div class="rw-details-body">
                ${run.hypothesis ? `<p><b>调整原因：</b>${esc(run.hypothesis)}</p>` : ""}
                ${run.decisionReason ? `<p><b>结论说明：</b>${esc(run.decisionReason)}</p>` : ""}
                ${auditMsgs.length ? `<ul class="rw-audit-list">${auditMsgs.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}
              </div>
            </details>
            ${!readOnly ? `
              <div class="rw-row-actions">
                ${canPromote ? `<button type="button" class="ghost-btn sm" data-rw-promote="${esc(run.id)}">设为采用</button>` : ""}
                <button type="button" class="ghost-btn sm" data-rw-branch="${esc(run.id)}">继续优化</button>
                <details class="rw-more-menu">
                  <summary class="ghost-btn sm">更多</summary>
                  <div class="rw-more-pop">
                    <button type="button" class="rw-more-item" data-rw-diagnose="${esc(run.id)}">分析原因</button>
                    ${canDiscard ? `<button type="button" class="rw-more-item is-danger" data-rw-discard="${esc(run.id)}">放弃</button>` : ""}
                  </div>
                </details>
              </div>` : ""}
          </div>
        </article>`;
    }).join("");

    return `
      ${comparePair && comparePair[0] && comparePair[1] ? renderCompareCard(comparePair[0], comparePair[1], primaryKey) : ""}
      <div class="rw-section-head">
        <h4>版本记录 (${runs.length})</h4>
        <span>勾选 2 个版本可并排对比</span>
      </div>
      <div class="rw-run-list">${cardsHtml}</div>`;
  }

  function renderResearchPanel(container, researchData, options = {}) {
    if (!container) return;
    const state = researchData?.state || null;
    const builtinAntiPatterns = researchData?.builtinAntiPatterns || [];
    const readOnly = Boolean(options.readOnly);
    const settingsOpen = Boolean(options.settingsOpen);
    const selectedCompareIds = options.selectedCompareIds || [];
    const charts = options.charts || [];

    if (!state) {
      container.innerHTML = `<div class="empty-state">正在加载项目实验记录…</div>`;
      return;
    }

    const runs = state.runs || [];
    const openAnomalies = (state.beliefs || []).filter((b) => b.kind === "open_anomaly" && b.status === "active");

    const topBar = `
      <div class="rw-topbar">
        <div class="rw-topbar-left">
          <strong class="rw-topbar-title">模型实验</strong>
          <span class="rw-topbar-sub">${runs.length ? `共 ${runs.length} 个版本` : "尚未开始"}</span>
        </div>
        <button type="button" class="ghost-btn sm rw-settings-toggle${settingsOpen ? " is-active" : ""}" data-rw-toggle-settings="1" aria-expanded="${settingsOpen ? "true" : "false"}">
          ${settingsOpen ? "收起" : "设置与标准"}${!settingsOpen && openAnomalies.length ? `<span class="rw-alert-dot">· ${openAnomalies.length} 项提醒</span>` : ""}
        </button>
      </div>`;

    const settingsHtml = settingsOpen ? renderSettingsPanel(state, builtinAntiPatterns, readOnly) : "";
    const mainHtml = runs.length
      ? `${renderChampionHero(state, readOnly, charts)}${renderRunCards(state, selectedCompareIds, readOnly)}`
      : renderEmptyState(state, readOnly);

    container.innerHTML = `<div class="rw-panel">${topBar}${settingsHtml}${mainHtml}</div>`;

    // Wire events
    container.querySelector("[data-rw-toggle-settings]")?.addEventListener("click", () => {
      options.onToggleSettings?.(!settingsOpen);
    });
    container.querySelectorAll("[data-rw-quickstart]").forEach((btn) => {
      btn.addEventListener("click", () => options.onQuickStart?.(btn.dataset.rwQuickstart));
    });
    container.querySelectorAll("[data-rw-autonomy]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!readOnly && btn.dataset.rwAutonomy !== (state.autonomyMode || "copilot")) {
          options.onAutonomyChange?.(btn.dataset.rwAutonomy);
        }
      });
    });
    container.querySelector("[data-rw-oot-toggle]")?.addEventListener("click", () => {
      const ootLocked = state.evalProtocol?.ootLocked !== false;
      if (!readOnly) options.onOotToggle?.(!ootLocked);
    });
    container.querySelectorAll("[data-rw-compare]").forEach((cb) => {
      cb.addEventListener("change", () => options.onToggleCompare?.(cb.dataset.rwCompare, cb.checked));
    });
    container.querySelector("[data-rw-clear-compare]")?.addEventListener("click", () => options.onClearCompare?.());
    container.querySelectorAll("[data-rw-promote]").forEach((btn) => {
      btn.addEventListener("click", () => options.onPromoteRun?.(btn.dataset.rwPromote));
    });
    container.querySelectorAll("[data-rw-discard]").forEach((btn) => {
      btn.addEventListener("click", () => options.onDiscardRun?.(btn.dataset.rwDiscard));
    });
    container.querySelectorAll("[data-rw-branch]").forEach((btn) => {
      btn.addEventListener("click", () => options.onBranchRun?.(btn.dataset.rwBranch));
    });
    container.querySelectorAll("[data-rw-diagnose]").forEach((btn) => {
      btn.addEventListener("click", () => options.onDiagnoseRun?.(btn.dataset.rwDiagnose));
    });
    container.querySelectorAll("[data-rw-export-report]").forEach((btn) => {
      btn.addEventListener("click", () => options.onExportReport?.());
    });
    container.querySelectorAll("[data-rw-distill]").forEach((btn) => {
      btn.addEventListener("click", () => options.onDistillExperience?.());
    });
    container.querySelectorAll("[data-rw-toggle-rule]").forEach((cb) => {
      cb.addEventListener("change", () => options.onToggleGuardrail?.(cb.dataset.rwToggleRule, cb.checked));
    });
    container.querySelectorAll("[data-rw-del-rule]").forEach((btn) => {
      btn.addEventListener("click", () => options.onRemoveGuardrail?.(btn.dataset.rwDelRule));
    });
    container.querySelector("#rwAddRuleForm")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = container.querySelector("#rwNewRuleName")?.value?.trim() || "";
      const expression = container.querySelector("#rwNewRuleExpr")?.value?.trim() || "";
      if (name) options.onAddGuardrail?.({ name, expression: expression || undefined });
    });
    container.querySelectorAll("[data-rw-resolve-belief]").forEach((btn) => {
      btn.addEventListener("click", () => options.onResolveBelief?.(btn.dataset.rwResolveBelief));
    });
    container.querySelectorAll("[data-rw-open-file]").forEach((btn) => {
      btn.addEventListener("click", () => options.onOpenFile?.(btn.dataset.rwOpenFile));
    });
    container.querySelectorAll("[data-rw-chart-index]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.rwChartIndex || 0);
        const target = charts[idx];
        if (target) options.onOpenChart?.(target, charts, idx);
      });
    });
  }

  function renderProposalDock(container, researchData, options = {}) {
    if (!container) return;
    const state = researchData?.state;
    const readOnly = Boolean(options.readOnly);
    const pending = !readOnly && state?.proposalBatches?.findLast
      ? state.proposalBatches.findLast((b) => b.status === "pending")
      : !readOnly && Array.isArray(state?.proposalBatches)
        ? [...state.proposalBatches].reverse().find((b) => b.status === "pending")
        : null;

    if (!pending) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }

    container.hidden = false;
    const selectedSet = new Set(pending.proposals.filter((p) => p.selected).map((p) => p.id));

    const card = document.createElement("form");
    card.className = "proposal-card";
    card.setAttribute("aria-label", "下一步建议");
    card.innerHTML = `
      <div class="proposal-head">
        <div>
          <span class="proposal-eyebrow">下一步建议</span>
          <p class="proposal-summary">${esc(pending.summary)}</p>
        </div>
      </div>
      <div class="proposal-list">
        ${pending.proposals.map((p) => `
          <label class="proposal-item${p.recommended ? " is-rec" : ""}">
            <input type="checkbox" data-prop-id="${esc(p.id)}" ${selectedSet.has(p.id) ? "checked" : ""} />
            <div class="proposal-item-body">
              <div class="proposal-item-top">
                <strong>${esc(p.title)}</strong>
                <span class="rw-axis-pill">${esc(AXIS_LABELS[p.changedAxis] || p.changedAxis)}</span>
                ${p.recommended ? `<span class="rw-badge is-champ">推荐</span>` : ""}
                ${typeof p.estimatedMinutes === "number" ? `<span class="proposal-eta">约 ${esc(p.estimatedMinutes)} 分钟</span>` : ""}
              </div>
              <div class="proposal-change">调整：${p.parentId ? `基于 ${esc(p.parentId)} · ` : ""}${esc(p.changeSummary)}</div>
              <div class="proposal-hypo">目的：${esc(p.hypothesis)}</div>
            </div>
          </label>`).join("")}
      </div>
      <input type="text" class="proposal-note-input" id="proposalUserNote" placeholder="也可以补充你的想法或条件（可选）…" maxlength="600" />
      <div class="proposal-foot">
        <span class="proposal-feedback" id="proposalFeedback" role="status"></span>
        <div class="proposal-actions">
          <button type="button" class="ghost-btn sm" id="proposalDismissBtn">暂不执行</button>
          <button type="submit" class="pri-btn sm" id="proposalSubmitBtn">执行已选 (<span id="proposalSelectedCount">${selectedSet.size}</span> 项)</button>
        </div>
      </div>`;

    container.replaceChildren(card);

    card.querySelectorAll("input[data-prop-id]").forEach((cb) => {
      cb.checked = selectedSet.has(cb.dataset.propId);
    });
    const getCheckedIds = () => Array.from(card.querySelectorAll("input[data-prop-id]"))
      .filter((cb) => Boolean(cb.checked))
      .map((cb) => cb.dataset.propId);
    const syncCount = () => {
      const count = getCheckedIds().length;
      const countEl = card.querySelector("#proposalSelectedCount");
      if (countEl) countEl.textContent = String(count);
    };
    card.querySelectorAll("input[data-prop-id]").forEach((cb) => {
      cb.addEventListener("change", syncCount);
    });
    card.querySelector("#proposalDismissBtn")?.addEventListener("click", () => {
      options.onDismissProposal?.(pending.id);
    });
    card.addEventListener("submit", async (e) => {
      e.preventDefault();
      const selectedIds = getCheckedIds();
      const userNote = card.querySelector("#proposalUserNote")?.value?.trim() || "";
      const feedback = card.querySelector("#proposalFeedback");
      if (selectedIds.length === 0 && !userNote) {
        if (feedback) feedback.textContent = "请先勾选至少 1 个方案，或在下方补充你的想法。";
        return;
      }
      const btn = card.querySelector("#proposalSubmitBtn");
      if (btn) btn.disabled = true;
      if (feedback) feedback.textContent = "正在提交并执行…";
      try {
        await options.onSubmitProposal?.(pending.id, selectedIds, userNote);
      } catch (err) {
        if (feedback) feedback.textContent = err?.message || String(err);
        if (btn) btn.disabled = false;
      }
    });
  }

  globalThis.RiskMindResearchWorkbench = {
    renderResearchPanel,
    renderProposalDock,
  };
})();
