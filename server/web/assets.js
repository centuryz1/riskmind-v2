(() => {
  const ASSET_TITLES = {
    indicators: "指标池",
    algorithms: "算法库",
    samples: "样本库",
    results: "模型结果",
    knowledge: "知识与经验库",
  };
  const isAssetKey = (key) => Object.hasOwn(ASSET_TITLES, key);

  const ALGO_FAMILY_LABELS = {
    scorecard: "评分卡 / 线性",
    tree: "树模型 / Boosting",
    additive: "加法与广义线性",
    fusion: "模型融合",
    reduction: "特征降维",
    kernel: "核方法",
    neural: "神经网络",
    linear: "线性模型",
    ensemble: "集成学习",
    other: "其他算法",
  };

  const EXP_STATUS_LABELS = {
    PENDING: "待审核",
    UPLOADING: "上传中",
    PUBLISHED: "已发布",
    REJECTED: "已驳回",
    FAILED: "失败",
  };

  let host = null;
  let viewRequest = 0;
  let renderRevision = 0;
  const astate = {
    activeAsset: null,
    requests: { indicators: 0, algorithms: 0, samples: 0, results: 0, knowledge: 0 },
    detailRequest: 0,
    summary: null,
    // 1. Indicators
    indScope: "global",
    indCaseId: "",
    indQuery: "",
    indDomain: "",
    indFilter: "all",
    indSort: "selected",
    indOffset: 0,
    indLimit: 30,
    indData: null,
    indDataUrl: "",
    // 2. Algorithms
    algoData: null,
    algoFamily: "",
    algoQuery: "",
    algoReadyOnly: false,
    algoSelected: null,
    // 3. Samples
    sampleTab: "catalog",
    sampleQuery: "",
    sampleSegment: "",
    sampleData: null,
    // 5. Knowledge
    kbTab: "packages",
    kbTaxonomy: null,
    kbTopic: "",
    kbSubtopic: "",
    kbNature: "",
    kbDomain: "",
    kbQuery: "",
    kbOffset: 0,
    kbLimit: 18,
    kbPackagesData: null,
    kbDocCategory: "",
    kbDocQuery: "",
    kbDocsData: null,
    kbCardStatus: "ALL",
    kbCardQuery: "",
    kbCardsData: null,
    kbDataUrls: {},
    // Detail modal citation buffer
    detailCiteText: "",
  };

  const $ = (id) => document.getElementById(id);

  function fmtNum(v, digits = 4) {
    return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";
  }

  function fmtPct(v, digits = 1) {
    return typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : "—";
  }

  function fmtCompactCount(n) {
    const v = Number(n || 0);
    if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
    return String(v);
  }

  function familyLabel(key) {
    return ALGO_FAMILY_LABELS[String(key || "").toLowerCase()] || key || "其他";
  }

  function pageHead(title, controls = "") {
    const icons = { indicators: "pool", algorithms: "algo", samples: "sample", results: "ref", knowledge: "know" };
    return `<div class="asset-head"><div class="asset-heading"><svg class="asset-head-icon" aria-hidden="true"><use href="#ic-${icons[astate.activeAsset] || "ref"}"/></svg><h2>${host.esc(title)}</h2></div>${controls}</div>`;
  }

  function renderWorkspace(html) {
    ++renderRevision;
    const workspace = $("assetWorkspace");
    const active = document.activeElement;
    const focusId = active?.id && workspace.contains?.(active) ? active.id : "";
    const selection = focusId ? [active.selectionStart, active.selectionEnd] : null;
    const scroll = workspace.scrollTop;
    const algoListScroll = $("algoList")?.scrollTop ?? 0;
    workspace.innerHTML = html;
    if (focusId) {
      const input = $(focusId);
      input?.focus?.({ preventScroll: true });
      if (selection && typeof selection[0] === "number") input?.setSelectionRange?.(...selection);
    }
    const algoList = $("algoList");
    if (algoList) algoList.scrollTop = algoListScroll;
    workspace.scrollTop = scroll;
  }

  function renderAssetMarkdown(markdown) {
    const lines = String(markdown || "").split(/\r?\n/);
    const output = [];
    const pending = [];
    const opening = /^<details>\s*<summary>(.*?)<\/summary>$/;
    let fenced = false;
    const flush = () => {
      if (pending.length) output.push(host.renderMarkdown(pending.join("\n")));
      pending.length = 0;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("```")) fenced = !fenced;
      const start = !fenced && opening.exec(line);
      if (start) {
        let depth = 1;
        let bodyFenced = false;
        let end = i + 1;
        for (; end < lines.length; end++) {
          const bodyLine = lines[end].trim();
          if (bodyLine.startsWith("```")) bodyFenced = !bodyFenced;
          if (bodyFenced) continue;
          if (opening.test(bodyLine)) depth++;
          if (bodyLine === "</details>" && --depth === 0) break;
        }
        if (end < lines.length) {
          flush();
          output.push(`<details class="asset-disclosure"><summary>${host.esc(start[1])}</summary>${renderAssetMarkdown(lines.slice(i + 1, end).join("\n"))}</details>`);
          i = end;
          continue;
        }
      }
      pending.push(lines[i]);
    }
    flush();
    return output.join("\n");
  }

  const currentRequest = (asset, request) => astate.activeAsset === asset && astate.requests[asset] === request;

  function openDetailModal({ title, sub = "", bodyHtml, meta = "", citeText = "" }) {
    ++astate.detailRequest;
    $("assetDetailTitle").textContent = title || "详情";
    $("assetDetailSub").textContent = sub || "";
    $("assetDetailSub").hidden = !sub;
    $("assetDetailBody").innerHTML = bodyHtml || "";
    $("assetDetailMeta").textContent = meta || "";
    $("assetDetailMeta").hidden = !meta;
    astate.detailCiteText = citeText || "";
    const citeBtn = $("assetDetailCiteBtn");
    if (citeBtn) citeBtn.hidden = !astate.detailCiteText;
    $("assetDetailModal").hidden = false;
  }

  function closeDetailModal() {
    ++astate.detailRequest;
    $("assetDetailModal").hidden = true;
    astate.detailCiteText = "";
  }

  function setActiveNav(assetKey) {
    document.querySelectorAll("[data-asset]").forEach((link) => {
      const active = link.dataset.asset === assetKey;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
  }

  async function refreshSummary() {
    if (!host) return;
    try {
      const data = await host.api("/api/v2/assets/summary");
      astate.summary = data;
      const c = data.counts || {};
      const map = [
        ["assetCountIndicators", c.indicators],
        ["assetCountAlgorithms", c.algorithms],
        ["assetCountSamples", c.samples],
        ["assetCountResults", c.results],
        ["assetCountKnowledge", c.knowledge],
      ];
      for (const [id, val] of map) {
        const el = $(id);
        if (!el) continue;
        if (val > 0) {
          el.textContent = fmtCompactCount(val);
          el.hidden = false;
        } else {
          el.hidden = true;
        }
      }
    } catch {
      // Ignore summary load failure cleanly
    }
  }

  async function openAsset(assetKey) {
    if (!isAssetKey(assetKey) || !host) return;
    const ticket = ++viewRequest;
    astate.activeAsset = assetKey;
    closeDetailModal();
    setActiveNav(assetKey);
    host.onEnterAssetView(assetKey, ASSET_TITLES[assetKey]);
    const container = $("assetWorkspace");
    const previousRender = renderRevision;
    try {
      const loaders = { indicators: loadAndRenderIndicators, algorithms: loadAndRenderAlgorithms,
        samples: loadAndRenderSamples, results: loadAndRenderResults, knowledge: loadAndRenderKnowledge };
      if (assetKey === "knowledge" && !astate.summary) void refreshSummary();
      const loading = loaders[assetKey](true);
      if (renderRevision === previousRender) {
        container.innerHTML = `<div class="asset-inner">${pageHead(ASSET_TITLES[assetKey])}<div class="asset-loading" role="status">正在加载…</div></div>`;
      }
      await loading;
    } catch (err) {
      if (ticket === viewRequest && renderRevision === previousRender) {
        container.innerHTML = `<div class="asset-inner">${pageHead(ASSET_TITLES[assetKey])}<div class="error-banner">加载失败：${host.esc(err.message)}</div></div>`;
      }
    }
  }

  function clearActiveAsset() {
    ++viewRequest;
    astate.activeAsset = null;
    for (const key of Object.keys(astate.requests)) ++astate.requests[key];
    closeDetailModal();
    setActiveNav(null);
  }

  // ==================== 1. 指标池 (Indicators) ====================
  async function loadAndRenderIndicators(showCached = false) {
    if (astate.indScope === "project" && window.RiskMindAssetProjects) return window.RiskMindAssetProjects.show("indicators");
    const request = ++astate.requests.indicators;
    const qs = new URLSearchParams({
      scope: astate.indScope,
      filter: astate.indFilter,
      sort: astate.indSort,
      limit: String(astate.indLimit),
      offset: String(astate.indOffset),
    });
    if (astate.indQuery) qs.set("q", astate.indQuery);
    if (astate.indScope === "global" && astate.indDomain) qs.set("domain", astate.indDomain);
    if (astate.indScope === "project" && astate.indCaseId) qs.set("caseId", astate.indCaseId);

    const url = `/api/v2/assets/indicators?${qs}`;
    if (showCached && astate.indDataUrl === url) renderIndicatorsView();
    const data = await host.api(url);
    if (!currentRequest("indicators", request)) return;
    astate.indData = data;
    astate.indDataUrl = url;
    renderIndicatorsView();
  }

  function renderIndicatorsView() {
    if (astate.activeAsset !== "indicators") return;
    const d = astate.indData || {};
    const esc = host.esc;
    const isGlobal = astate.indScope === "global";
    const items = d.items || [];
    const total = Number(d.total || 0);
    const page = Math.floor(astate.indOffset / astate.indLimit) + 1;
    const totalPages = Math.max(1, Math.ceil(total / astate.indLimit));

    const kpiHtml = isGlobal
      ? `<div class="asset-kpi-grid">
          <button type="button" class="asset-kpi-card ${astate.indFilter === "all" ? "is-active" : ""}" data-ind-flt="all">
            <span>企业指标底库</span><b>${Number(d.global_total || 0).toLocaleString()}</b>
          </button>
          <button type="button" class="asset-kpi-card ${astate.indFilter === "tested" ? "is-active" : ""}" data-ind-flt="tested">
            <span>已体检</span><b>${Number(d.tested_count || 0).toLocaleString()}</b>
          </button>
          <button type="button" class="asset-kpi-card ${astate.indFilter === "selected" ? "is-active" : ""}" data-ind-flt="selected">
            <span>曾入模</span><b>${Number(d.selected_count || 0).toLocaleString()}</b>
          </button>
          <button type="button" class="asset-kpi-card ${astate.indFilter === "psi_warn" ? "is-active" : ""}" data-ind-flt="psi_warn">
            <span>PSI 关注</span><b>${Number(d.psi_warn_count || 0).toLocaleString()}</b>
          </button>
        </div>`
      : "";

    const domainBarHtml =
      isGlobal && Array.isArray(d.domains) && d.domains.length > 0
        ? `<div class="asset-chip-bar">
            <button type="button" class="achip ${!astate.indDomain ? "active" : ""}" data-ind-domain="">全部业务域</button>
            ${d.domains
              .map(
                (dm) =>
                  `<button type="button" class="achip ${astate.indDomain === dm.domain ? "active" : ""}" data-ind-domain="${esc(dm.domain)}">${esc(dm.domain)} <small>${dm.count}</small></button>`,
              )
              .join("")}
          </div>`
        : "";

    const projectPickerHtml = !isGlobal
      ? `<select id="indCaseSelect" class="asset-select">
          <option value="">全部 v2 项目</option>
          ${(d.projects || [])
            .map(
              (p) =>
                `<option value="${esc(p.caseId)}" ${astate.indCaseId === p.caseId ? "selected" : ""}>${esc(p.caseId)} (${p.columnCount} 字段)</option>`,
            )
            .join("")}
        </select>`
      : "";

    const tableRows =
      items.length === 0
        ? `<tr><td colspan="8" class="asset-empty-cell">${
            isGlobal ? "没有符合筛选条件的指标，试试放宽关键词或切换业务域。" : "当前 v2 项目尚未运行数据体检（data audit），运行后字段与 IV 会自动汇总到这里。"
          }</td></tr>`
        : items
            .map((it) => {
              const badge = it.selected
                ? `<span class="tag tag-formal">已入模</span>`
                : it.tested
                  ? `<span class="tag tag-explore">已体检</span>`
                  : `<span class="tag tag-mute">主数据</span>`;
              const psiCls = typeof it.psi === "number" && it.psi >= 0.25 ? "is-warn-txt" : "";
              return `<tr class="asset-row-click" data-field="${esc(it.field_name)}" data-case="${esc(it.case_id || "")}">
                <td>
                  <div class="cell-primary">${esc(it.indicator_name || it.field_name)}</div>
                  <div class="cell-sub"><code>${esc(it.field_name)}</code>${it.subdomain ? ` · ${esc(it.subdomain)}` : ""}${it.has_sql ? ` · <span class="sql-dot">SQL</span>` : ""}</div>
                </td>
                <td><span class="tag tag-neutral">${esc(it.domain || "—")}</span></td>
                <td>${badge}</td>
                <td class="num-cell"><strong>${fmtNum(it.iv, 4)}</strong></td>
                <td class="num-cell">${isGlobal ? `${fmtNum(it.auc, 3)} / ${fmtNum(it.ks, 3)}` : fmtPct(it.missing_rate)}</td>
                <td class="num-cell">${isGlobal ? fmtPct(it.missing_rate) : (it.unique_count ?? "—")}</td>
                <td class="num-cell ${psiCls}">${fmtNum(it.psi, 4)}</td>
                <td class="act-cell">
                  ${
                    isGlobal
                      ? `<button type="button" class="mini-action ind-detail-btn" data-field="${esc(it.field_name)}">详情</button>`
                      : `<button type="button" class="mini-action ind-open-case-btn" data-case="${esc(it.case_id)}">进项目</button>`
                  }
                  <button type="button" class="mini-action ind-cite-btn" data-field="${esc(it.field_name)}" data-name="${esc(it.indicator_name || it.field_name)}" data-domain="${esc(it.domain || "")}">引用</button>
                </td>
              </tr>`;
            })
            .join("");

    renderWorkspace(`
      <div class="asset-inner">
        ${pageHead("指标池", `<div class="seg-tabs asset-seg"><button type="button" class="stab ${isGlobal ? "active" : ""}" data-ind-scope="global">企业底库</button><button type="button" class="stab ${!isGlobal ? "active" : ""}" data-ind-scope="project">项目指标</button></div>`)}

        ${kpiHtml}
        ${domainBarHtml}

        <div class="asset-toolbar">
          <input type="search" id="indSearchInput" class="asset-search" aria-label="搜索指标" value="${esc(astate.indQuery)}" placeholder="搜索指标或字段" />
          ${projectPickerHtml}
          <select id="indFilterSelect" class="asset-select">
            <option value="all" ${astate.indFilter === "all" ? "selected" : ""}>全部状态</option>
            <option value="tested" ${astate.indFilter === "tested" ? "selected" : ""}>${isGlobal ? "已体检指标" : "已测 IV"}</option>
            <option value="selected" ${astate.indFilter === "selected" ? "selected" : ""}>已入模</option>
            ${
              isGlobal
                ? `<option value="psi_warn" ${astate.indFilter === "psi_warn" ? "selected" : ""}>PSI 偏移 ≥ 0.25</option>
                   <option value="has_sql" ${astate.indFilter === "has_sql" ? "selected" : ""}>含 SQL 取数逻辑</option>`
                : `<option value="missing_warn" ${astate.indFilter === "missing_warn" ? "selected" : ""}>高缺失 ≥ 30%</option>`
            }
          </select>
          <select id="indSortSelect" class="asset-select">
            <option value="selected" ${astate.indSort === "selected" ? "selected" : ""}>入模与 IV 优先</option>
            ${isGlobal ? `<option value="iv" ${astate.indSort === "iv" ? "selected" : ""}>按 IV 从高到低</option><option value="psi" ${astate.indSort === "psi" ? "selected" : ""}>按 PSI 从高到低</option>` : `<option value="missing" ${astate.indSort === "missing" ? "selected" : ""}>按缺失率从高到低</option>`}
            <option value="name" ${astate.indSort === "name" ? "selected" : ""}>按字段名 A-Z</option>
          </select>
          <button type="button" id="indSearchBtn" class="pri-btn sm">查询</button>
        </div>

        <div class="asset-table-wrap">
          <table class="asset-table">
            <thead>
              <tr>
                <th>指标名称 / 字段</th>
                <th>${isGlobal ? "业务域" : "所属项目"}</th>
                <th>状态</th>
                <th class="num-cell">IV</th>
                <th class="num-cell">${isGlobal ? "AUC / KS" : "缺失率"}</th>
                <th class="num-cell">${isGlobal ? "缺失率" : "唯一值"}</th>
                <th class="num-cell">PSI</th>
                <th class="act-cell">操作</th>
              </tr>
            </thead>
            <tbody>${tableRows}</tbody>
          </table>
        </div>

        <div class="asset-pager">
          <span>共 <b>${total.toLocaleString()}</b> 条 · 第 ${page} / ${totalPages} 页</span>
          <div class="pager-btns">
            <button type="button" id="indPrevBtn" class="ghost-btn sm" ${astate.indOffset <= 0 ? "disabled" : ""}>上一页</button>
            <button type="button" id="indNextBtn" class="ghost-btn sm" ${!d.has_more ? "disabled" : ""}>下一页</button>
          </div>
        </div>
      </div>`);

    document.querySelectorAll("[data-ind-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.indScope = btn.dataset.indScope;
        astate.indOffset = 0;
        astate.indFilter = "all";
        astate.indSort = "selected";
        loadAndRenderIndicators();
      });
    });
    document.querySelectorAll("[data-ind-flt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.indFilter = btn.dataset.indFlt;
        astate.indOffset = 0;
        loadAndRenderIndicators();
      });
    });
    document.querySelectorAll("[data-ind-domain]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.indDomain = btn.dataset.indDomain;
        astate.indOffset = 0;
        loadAndRenderIndicators();
      });
    });
    const runSearch = () => {
      astate.indQuery = $("indSearchInput").value.trim();
      astate.indFilter = $("indFilterSelect").value;
      astate.indSort = $("indSortSelect").value;
      if ($("indCaseSelect")) astate.indCaseId = $("indCaseSelect").value;
      astate.indOffset = 0;
      loadAndRenderIndicators();
    };
    $("indSearchBtn").addEventListener("click", runSearch);
    $("indSearchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") runSearch();
    });
    $("indFilterSelect").addEventListener("change", runSearch);
    $("indSortSelect").addEventListener("change", runSearch);
    $("indCaseSelect")?.addEventListener("change", runSearch);
    $("indPrevBtn").addEventListener("click", () => {
      astate.indOffset = Math.max(0, astate.indOffset - astate.indLimit);
      loadAndRenderIndicators();
    });
    $("indNextBtn").addEventListener("click", () => {
      astate.indOffset += astate.indLimit;
      loadAndRenderIndicators();
    });

    document.querySelectorAll(".ind-detail-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openIndicatorDetail(btn.dataset.field);
      });
    });
    document.querySelectorAll(".ind-open-case-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        host.onOpenCase(btn.dataset.case);
      });
    });
    document.querySelectorAll(".ind-cite-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        host.onCiteToChat(
          `请参考指标池中的指标「${btn.dataset.name}」（字段：\`${btn.dataset.field}\`，业务域：${btn.dataset.domain || "通用"}），帮我分析它在当前建模数据中是否可衍生或纳入特征筛选。`,
        );
      });
    });
  }

  function renderBinBars(bins) {
    if (!Array.isArray(bins) || bins.length === 0) return `<div class="hint-card">暂无分箱坏率数据</div>`;
    const rateOf = (b) => Number.isFinite(b.bad_rate) ? b.bad_rate : Number.isFinite(b.rate) ? b.rate / 100 : null;
    const maxRate = Math.max(...bins.map(rateOf).filter(Number.isFinite), 0.01);
    return `<div class="bin-bars">${bins
      .map((b) => {
        const rate = rateOf(b);
        const w = !rate ? 0 : Math.min(100, Math.max(3, (rate / maxRate) * 100));
        const cls = rate >= maxRate * 0.75 ? "is-high" : rate >= maxRate * 0.4 ? "is-mid" : "is-low";
        return `<div class="bin-bar-row">
          <span class="bin-lbl" title="${host.esc(b.label)}">${host.esc(b.label)}</span>
          <div class="bin-track"><div class="bin-fill ${cls}" style="width:${w.toFixed(1)}%"></div></div>
          <span class="bin-val">${fmtPct(rate, 2)}</span>
        </div>`;
      })
      .join("")}</div>`;
  }

  async function openIndicatorDetail(fieldName) {
    const esc = host.esc;
    openDetailModal({
      title: fieldName,
      sub: "正在加载指标详情与 SQL 取数逻辑…",
      bodyHtml: `<div class="asset-loading">加载中…</div>`,
    });
    const detailRequest = astate.detailRequest;
    try {
      const data = await host.api(`/api/v2/assets/indicators/detail?field=${encodeURIComponent(fieldName)}`);
      if (detailRequest !== astate.detailRequest) return;
      const m = data.master || {};
      const snap = (data.snapshots || [])[0] || null;
      const sql = String(m.extract_logic || "").trim();
      const bodyHtml = `
        <div class="detail-meta-grid">
          <div class="detail-kv"><span>指标编号</span><b>${esc(m.indicator_id || "—")}</b></div>
          <div class="detail-kv"><span>字段名</span><code>${esc(m.field_name)}</code></div>
          <div class="detail-kv"><span>业务域 / 子域</span><b>${esc(m.domain || "—")}${m.subdomain ? ` / ${esc(m.subdomain)}` : ""}</b></div>
          <div class="detail-kv"><span>数据类型 / 角色</span><b>${esc(m.data_type || "—")}${m.role ? ` · ${esc(m.role)}` : ""}</b></div>
          <div class="detail-kv"><span>跨实验记录</span><b>跑过 ${m.run_count || 0} 次 · 入模 ${m.selected_count || 0} 次</b></div>
          <div class="detail-kv"><span>生命周期</span><b>${esc(m.lifecycle_status || "active")}</b></div>
        </div>
        ${m.description ? `<div class="detail-block"><h4>指标口径说明</h4><p>${esc(m.description)}</p></div>` : ""}
        ${m.business_use ? `<div class="detail-block"><h4>业务用途</h4><p>${esc(m.business_use)}</p></div>` : ""}
        ${
          snap
            ? `<div class="detail-block">
                <h4>最近体检快照 (${esc(snap.run_id)})</h4>
                <div class="asset-kpi-grid is-compact">
                  <div class="asset-kpi-card"><span>IV</span><b>${fmtNum(snap.iv, 4)}</b></div>
                  <div class="asset-kpi-card"><span>AUC / KS</span><b>${fmtNum(snap.auc, 3)} / ${fmtNum(snap.ks, 3)}</b></div>
                  <div class="asset-kpi-card"><span>缺失 / 单值率</span><b>${fmtPct(snap.missing_rate)} / ${fmtPct(snap.single_value_rate)}</b></div>
                  <div class="asset-kpi-card"><span>验证 PSI</span><b>${fmtNum(snap.psi_test, 4)}</b></div>
                </div>
                <div class="hint-card" style="margin-top:8px">
                  WOE 形态：<b>${esc(snap.woe_shape || "—")}</b> · 最高相关：<b>${fmtNum(snap.corr_max, 3)}</b> ${snap.corr_with ? `(${esc(snap.corr_with)})` : ""} · 筛选结论：<b>${esc(snap.scr_decision || "—")}</b> ${snap.scr_reason ? `（${esc(snap.scr_reason)}）` : ""}
                </div>
              </div>`
            : ""
        }
        ${
          data.diag_bins?.length
            ? `<div class="detail-block"><h4>诊断分箱坏率分布</h4>${renderBinBars(data.diag_bins)}</div>`
            : ""
        }
        ${
          data.final_bins?.length
            ? `<div class="detail-block"><h4>最终入模分箱坏率</h4>${renderBinBars(data.final_bins)}</div>`
            : ""
        }
        ${
          sql
            ? `<div class="detail-block"><h4>SQL 取数 / 衍生逻辑</h4><pre class="detail-code">${esc(sql)}</pre></div>`
            : ""
        }
      `;
      const citeText = `参考指标池「${m.indicator_name || m.field_name}」(\`${m.field_name}\`，域：${m.domain || "—"})${
        m.description ? `，口径：${m.description.slice(0, 120)}` : ""
      }${sql ? `\n参考逻辑：\n\`\`\`sql\n${sql.slice(0, 600)}\n\`\`\`` : ""}\n请帮我在当前项目中评估或衍生该指标。`;
      openDetailModal({
        title: m.indicator_name || m.field_name,
        sub: `${m.field_name} · ${m.domain || "未分类"}`,
        bodyHtml,
        meta: m.indicator_id ? `ID: ${m.indicator_id}` : "",
        citeText,
      });
    } catch (err) {
      if (detailRequest === astate.detailRequest) $("assetDetailBody").innerHTML = `<div class="error-banner">${esc(err.message)}</div>`;
    }
  }

  // ==================== 2. 算法库 (Algorithms) ====================
  async function loadAndRenderAlgorithms(showCached = false) {
    const request = ++astate.requests.algorithms;
    if (showCached && astate.algoData) renderAlgorithmsView();
    const data = await host.api("/api/v2/assets/algorithms");
    if (!currentRequest("algorithms", request)) return;
    astate.algoData = data;
    const list = astate.algoData.algorithms || [];
    if (!astate.algoSelected && list.length > 0) {
      astate.algoSelected = list[0].name;
    }
    renderAlgorithmsView();
  }

  function renderAlgorithmsView() {
    if (astate.activeAsset !== "algorithms") return;
    const d = astate.algoData || { algorithms: [], families: [] };
    const esc = host.esc;
    const q = astate.algoQuery.toLowerCase();
    const filtered = (d.algorithms || []).filter((a) => {
      if (astate.algoFamily && a.family !== astate.algoFamily) return false;
      if (astate.algoReadyOnly && a.availability?.status !== "READY") return false;
      if (q) {
        const hay = `${a.name} ${a.display_name} ${a.family} ${a.description || ""} ${(a.capability_tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length > 0 && !filtered.some((x) => x.name === astate.algoSelected)) {
      astate.algoSelected = filtered[0].name;
    }
    const sel = filtered.find((x) => x.name === astate.algoSelected) || null;

    const famChips = `<div class="asset-chip-bar">
      <button type="button" class="achip ${!astate.algoFamily ? "active" : ""}" data-algo-fam="">全部算法 <small>${d.count || 0}</small></button>
      ${(d.families || [])
        .map(
          (f) =>
            `<button type="button" class="achip ${astate.algoFamily === f.family ? "active" : ""}" data-algo-fam="${esc(f.family)}">${esc(familyLabel(f.family))} <small>${f.total}</small></button>`,
        )
        .join("")}
    </div>`;

    const leftCards =
      filtered.length === 0
        ? `<div class="empty-state">没有匹配的算法</div>`
        : filtered
            .map((a) => {
              const isReady = a.availability?.status === "READY";
              const active = sel && sel.name === a.name ? "active" : "";
              return `<button type="button" class="algo-card ${active}" data-algo-name="${esc(a.name)}">
                <div class="algo-card-top">
                  <strong>${esc(a.display_name || a.name)}</strong>
                  <span class="tag ${a.name === "WOE_LR" ? "tag-formal" : "tag-neutral"}">${a.name === "WOE_LR" ? "评分卡" : isReady ? "探索" : "未就绪"}</span>
                </div>
                <div class="algo-card-sub">
                  <code>${esc(a.name)}</code>
                </div>
                <div class="algo-card-foot">
                  <span>${a.usage?.uses || 0} 次实验</span>
                  <span>${a.usage?.best_cv_auc ? `AUC ${fmtNum(a.usage.best_cv_auc, 3)}` : "—"}</span>
                </div>
              </button>`;
            })
            .join("");

    const rightDetail = !sel
      ? `<div class="empty-state">请从左侧选择一个算法查看详情与实验统计</div>`
      : (() => {
          const isReady = sel.availability?.status === "READY";
          const boundsEntries = Object.entries(sel.param_bounds || {});
          const defaultEntries = Object.entries(sel.default_params || {});
          const exps = sel.usage?.experiments || [];
          return `
            <div class="algo-detail-head">
              <div>
                <h3>${esc(sel.display_name || sel.name)}</h3>
                <div class="algo-detail-caption"><code>${esc(sel.name)}</code><span class="tag ${sel.name === "WOE_LR" ? "tag-formal" : "tag-neutral"}">${sel.name === "WOE_LR" ? "正式评分卡" : "探索算法"}</span></div>
              </div>
              <button type="button" id="tryAlgoBtn" class="pri-btn sm">${sel.name === "WOE_LR" ? "用于建模" : "加入探索"}</button>
            </div>

            ${sel.description ? `<p class="algo-intro">${esc(sel.description)}</p>` : ""}
            <div class="kpi-strip"><div class="kpi-box"><b>${sel.usage?.uses || 0}</b><span>实验次数</span></div><div class="kpi-box"><b>${fmtNum(sel.usage?.best_cv_auc, 4)}</b><span>开发 AUC</span></div><div class="kpi-box"><b>${fmtNum(sel.usage?.best_cv_ks, 4)}</b><span>开发 KS</span></div></div>

            <details class="asset-disclosure">
              <summary>能力与适用条件</summary>
              <div class="detail-meta-grid">
                <div class="detail-kv"><span>特征输入</span><b>${esc(sel.feature_input || "—")}</b></div>
                <div class="detail-kv"><span>解释方式</span><b>${esc(sel.explain_method || "—")}</b></div>
                <div class="detail-kv"><span>原生缺失 / 类别</span><b>${sel.native_missing ? "支持缺失" : "需填补"} · ${sel.native_categorical ? "原生类别" : "需编码"}</b></div>
                <div class="detail-kv"><span>单调约束 / 概率校准</span><b>${sel.supports_monotonic ? "支持单调" : "无"} · ${sel.calibration_supported ? "支持校准" : "无"}</b></div>
                <div class="detail-kv"><span>底层实现</span><code>${esc(sel.estimator || "—")}</code></div>
                <div class="detail-kv"><span>累计实验 / 最佳指标</span><b>${sel.usage?.uses || 0} 次 · AUC ${fmtNum(sel.usage?.best_cv_auc, 4)} / KS ${fmtNum(sel.usage?.best_cv_ks, 4)}</b></div>
              </div>
              ${
                (sel.capability_tags || []).length > 0
                  ? `<div class="algo-card-tags" style="margin-top:8px">${sel.capability_tags.map((t) => `<span class="mini-pill is-teal">${esc(t)}</span>`).join("")}</div>`
                  : ""
              }
              ${sel.diversity_rationale ? `<p>${esc(sel.diversity_rationale)}</p>` : ""}
              ${sel.warning || (!isReady && sel.reason) ? `<p>${esc(sel.warning || sel.reason)}</p>` : ""}
              ${Array.isArray(sel.usage_conditions) && sel.usage_conditions.length ? `<ul class="detail-list">${sel.usage_conditions.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
            </details>

            ${
              boundsEntries.length > 0 || defaultEntries.length > 0
                ? `<details class="asset-disclosure">
                    <summary>参数与默认配置</summary>
                    <div class="param-grid">
                      ${defaultEntries
                        .map(
                          ([k, v]) => `<div class="param-chip"><span>${esc(k)}</span><b>${esc(JSON.stringify(v))}</b></div>`,
                        )
                        .join("")}
                      ${boundsEntries
                        .map(
                          ([k, v]) => `<div class="param-chip"><span>边界 · ${esc(k)}</span><b>${esc(JSON.stringify(v))}</b></div>`,
                        )
                        .join("")}
                    </div>
                  </details>`
                : ""
            }

            <details class="asset-disclosure">
              <summary>开发实验记录 · ${exps.length}</summary>
              ${
                exps.length === 0
                  ? `<div class="asset-empty-cell">暂无实验记录</div>`
                  : `<div class="asset-table-wrap"><table class="asset-table">
                      <thead><tr><th>来源</th><th>项目</th><th>实验</th><th class="num-cell">特征数</th><th class="num-cell">CV/OOF AUC</th><th class="num-cell">CV/OOF KS</th><th>日期</th></tr></thead>
                      <tbody>${exps
                        .map(
                          (e) => `<tr>
                            <td><span class="tag ${String(e.source).startsWith("v2") ? "tag-formal" : "tag-neutral"}">${esc(e.source)}</span></td>
                            <td>${esc(e.project_name || "—")}</td>
                            <td><code>${esc(e.experiment_id || "—")}</code></td>
                            <td class="num-cell">${e.n_features ?? "—"}</td>
                            <td class="num-cell"><strong>${fmtNum(e.cv_auc, 4)}</strong></td>
                            <td class="num-cell">${fmtNum(e.cv_ks, 4)}</td>
                            <td>${esc(e.date || "—")}</td>
                          </tr>`,
                        )
                        .join("")}</tbody>
                    </table></div>`
              }
            </details>
          `;
        })();

    renderWorkspace(`
      <div class="asset-inner">
        ${pageHead("算法库", `<span class="asset-head-count">${d.count || 0} 个算法</span>`)}
        ${famChips}
        <div class="asset-toolbar">
          <input type="search" id="algoSearchInput" class="asset-search" aria-label="搜索算法" value="${esc(astate.algoQuery)}" placeholder="搜索算法或能力" />
          <label class="inline-check">
            <input type="checkbox" id="algoReadyOnlyChk" ${astate.algoReadyOnly ? "checked" : ""} />
            <span>来源环境已就绪</span>
          </label>
        </div>
        <div class="algo-split">
          <div id="algoList" class="algo-list-col">${leftCards}</div>
          <div class="algo-detail-col">${rightDetail}</div>
        </div>
      </div>`);

    document.querySelectorAll("[data-algo-fam]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.algoFamily = btn.dataset.algoFam;
        renderAlgorithmsView();
      });
    });
    $("algoSearchInput").addEventListener("input", (e) => {
      astate.algoQuery = e.target.value;
      renderAlgorithmsView();
    });
    $("algoReadyOnlyChk").addEventListener("change", (e) => {
      astate.algoReadyOnly = e.target.checked;
      renderAlgorithmsView();
    });
    document.querySelectorAll(".algo-card").forEach((card) => {
      card.addEventListener("click", () => {
        astate.algoSelected = card.dataset.algoName;
        renderAlgorithmsView();
      });
    });
    $("tryAlgoBtn")?.addEventListener("click", () => {
      if (!sel) return;
      const msg = sel.name === "WOE_LR"
        ? `请基于当前项目开发集固定折，使用「${sel.display_name}」(${sel.name}) 推进评分卡建模或对比实验，并汇总同折 OOF KS 与 AUC。`
        : `请在当前项目开发集固定折（load_folds）内，用 Python 探索内核试算「${sel.display_name}」(${sel.name}) 作为对照模型，调用 log_experiment 记录探索试验，并与当前评分卡基线对比 OOF KS / AUC。`;
      host.onCiteToChat(msg);
    });
  }

  // ==================== 3. 样本库 (Samples) ====================
  async function loadAndRenderSamples(showCached = false) {
    if (astate.sampleTab === "projects" && window.RiskMindAssetProjects) return window.RiskMindAssetProjects.show("samples");
    const request = ++astate.requests.samples;
    if (showCached && astate.sampleData) renderSamplesView();
    const data = await host.api("/api/v2/assets/samples");
    if (!currentRequest("samples", request)) return;
    astate.sampleData = data;
    renderSamplesView();
  }

  function renderSamplesView() {
    if (astate.activeAsset !== "samples") return;
    if (astate.sampleTab === "projects" && window.RiskMindAssetProjects) return window.RiskMindAssetProjects.show("samples");
    const d = astate.sampleData || { catalog: [], projects: [], counts: {} };
    const esc = host.esc;
    const isCatalog = astate.sampleTab === "catalog";
    const activeCaseId = host.getActiveCaseId();
    const activeDetail = host.getActiveCaseDetail();
    const canMountToActive = Boolean(activeCaseId && !activeDetail?.snapshot?.splitLocked);

    let bodyHtml = "";
    if (isCatalog) {
      const segs = Array.from(new Set((d.catalog || []).map((x) => x.segment).filter(Boolean)));
      const q = astate.sampleQuery.toLowerCase();
      const filtered = (d.catalog || []).filter((s) => {
        if (astate.sampleSegment && s.segment !== astate.sampleSegment) return false;
        if (q) {
          const hay = `${s.name} ${s.description} ${s.segment} ${s.purpose} ${s.fileName} ${(s.tags || []).join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      bodyHtml = `
        <div class="asset-chip-bar">
          <button type="button" class="achip ${!astate.sampleSegment ? "active" : ""}" data-sample-seg="">全部场景 <small>${d.catalog.length}</small></button>
          ${segs
            .map(
              (sg) =>
                `<button type="button" class="achip ${astate.sampleSegment === sg ? "active" : ""}" data-sample-seg="${esc(sg)}">${esc(sg)}</button>`,
            )
            .join("")}
        </div>
        <div class="asset-toolbar">
          <input type="search" id="sampleSearchInput" class="asset-search" aria-label="搜索样本" value="${esc(astate.sampleQuery)}" placeholder="搜索样本或客群" />
        </div>
        <div class="asset-card-grid">
          ${filtered
            .map(
              (s) => `
            <div class="asset-card sample-catalog-card">
              <div class="asset-card-head">
                <div>
                  <div class="sample-card-icon"><svg aria-hidden="true"><use href="#ic-sample"/></svg></div>
                  <h3>${esc(s.name.replace(/（[^）]*）/g, "").trim())}</h3>
                  <p class="sample-card-scene">${esc(s.segment)} · ${esc(s.purpose)}</p>
                </div>
              </div>
              <div class="kpi-strip sample-size-strip"><div class="kpi-box"><b>${s.rowsHint ? s.rowsHint.toLocaleString() : "—"}</b><span>样本量</span></div><div class="kpi-box"><b>${s.colsHint || "—"}</b><span>字段数</span></div></div>
              <div class="asset-card-actions">
                <button type="button" class="pri-btn sm sample-create-btn" data-preset-id="${esc(s.id)}" data-goal="${esc(s.defaultGoal)}">新建项目</button>
                ${
                  canMountToActive
                    ? `<button type="button" class="ghost-btn sm sample-mount-btn" data-preset-id="${esc(s.id)}">挂载到当前项目</button>`
                    : ""
                }
                <button type="button" class="ghost-btn sm sample-notes-btn" data-sample-id="${esc(s.id)}">详情</button>
              </div>
            </div>`,
            )
            .join("")}
        </div>`;
    } else {
      const projs = d.projects || [];
      bodyHtml = `
        <div class="asset-table-wrap">
          <table class="asset-table">
            <thead>
              <tr>
                <th>项目名称</th>
                <th>建模宽表</th>
                <th>数据字典</th>
                <th class="num-cell">原始多表</th>
                <th class="num-cell">规模 (行×列)</th>
                <th>阶段 / 隔离</th>
                <th class="act-cell">操作</th>
              </tr>
            </thead>
            <tbody>
              ${
                projs.length === 0
                  ? `<tr><td colspan="7" class="asset-empty-cell">还没有 v2 项目，可从左侧「新建项目」或切换到「标准可复用样本」一键发起。</td></tr>`
                  : projs
                      .map(
                        (p) => `<tr>
                          <td><strong>${esc(p.caseId)}</strong><div class="cell-sub">${esc(p.goal || "")}</div></td>
                          <td>${p.hasDataset ? `<code>${esc(p.datasetName)}</code><div class="cell-sub">${host.formatBytes(p.datasetSize)}</div>` : `<span class="tag tag-warn">未挂载宽表</span>`}</td>
                          <td>${p.hasDictionary ? `<span class="tag tag-formal">${esc(p.dictionaryName)}</span>` : `<span class="tag tag-mute">未上传</span>`}</td>
                          <td class="num-cell">${p.rawFileCount || 0}</td>
                          <td class="num-cell">${p.rows ? `${p.rows.toLocaleString()} × ${p.columnCount}` : "—"}</td>
                          <td>
                            <span class="tag tag-neutral">${esc(host.phaseLabel(p.phase))}</span>
                            ${p.splitLocked ? `<span class="tag tag-formal">OOT 已隔离</span>` : ""}
                          </td>
                          <td class="act-cell">
                            <button type="button" class="mini-action sample-open-case-btn" data-case="${esc(p.caseId)}">打开对话</button>
                            <button type="button" class="mini-action sample-open-data-btn" data-case="${esc(p.caseId)}">数据管理</button>
                          </td>
                        </tr>`,
                      )
                      .join("")
              }
            </tbody>
          </table>
        </div>`;
    }

    renderWorkspace(`
      <div class="asset-inner">
        ${pageHead("样本库", `<div class="seg-tabs asset-seg"><button type="button" class="stab ${isCatalog ? "active" : ""}" data-sample-tab="catalog">标准样本</button><button type="button" class="stab ${!isCatalog ? "active" : ""}" data-sample-tab="projects">项目样本</button></div>`)}
        ${bodyHtml}
      </div>`);

    document.querySelectorAll("[data-sample-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.sampleTab = btn.dataset.sampleTab;
        renderSamplesView();
      });
    });
    document.querySelectorAll("[data-sample-seg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.sampleSegment = btn.dataset.sampleSeg;
        renderSamplesView();
      });
    });
    $("sampleSearchInput")?.addEventListener("input", (e) => {
      astate.sampleQuery = e.target.value;
      renderSamplesView();
    });
    document.querySelectorAll(".sample-create-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "创建中…";
        try {
          const sample = (astate.sampleData?.catalog || []).find((item) => item.id === btn.dataset.presetId);
          await host.onCreateCaseFromSample(sample, btn.dataset.goal);
        } catch (err) {
          alert(`创建项目失败：${err.message}`);
          btn.disabled = false;
          btn.textContent = "新建项目";
        }
      });
    });
    document.querySelectorAll(".sample-mount-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "挂载中…";
        try {
          await host.onMountSampleToActiveCase(btn.dataset.presetId);
        } catch (err) {
          alert(`挂载失败：${err.message}`);
          btn.disabled = false;
          btn.textContent = "挂载到当前项目";
        }
      });
    });
    document.querySelectorAll(".sample-notes-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const s = (d.catalog || []).find((x) => x.id === btn.dataset.sampleId);
        if (!s) return;
        const rows = Object.entries(s.notes || {})
          .map(([k, v]) => `<div class="detail-block"><h4>${esc(k)}</h4><p>${esc(v)}</p></div>`)
          .join("");
        const sources = Array.isArray(s.sourcesDetail)
          ? `<div class="detail-block"><h4>数据来源构成</h4><ul class="detail-list">${s.sourcesDetail.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`
          : "";
        openDetailModal({
          title: s.name,
          sub: `${s.segment} · ${s.purpose}`,
          bodyHtml: `<div class="detail-meta-grid"><div class="detail-kv"><span>样本文件</span><b>${esc(s.fileName)}</b></div><div class="detail-kv"><span>数据字典</span><b>${s.hasDictionary ? "已配套" : "未配套"}</b></div><div class="detail-kv"><span>评分样例</span><b>${s.hasScoringSample ? "已配套" : "未配套"}</b></div></div><p>${esc(s.description || "")}</p>` + sources + rows,
          citeText: `参考样本库「${s.name}」的口径说明与已知问题：${s.notes?.issues || s.notes?.cover || s.description || ""}`,
        });
      });
    });
    document.querySelectorAll(".sample-open-case-btn").forEach((btn) => {
      btn.addEventListener("click", () => host.onOpenCase(btn.dataset.case));
    });
    document.querySelectorAll(".sample-open-data-btn").forEach((btn) => {
      btn.addEventListener("click", () => host.onOpenCaseData(btn.dataset.case));
    });
  }

  // ==================== 4. 模型结果 (Results) ====================
  async function loadAndRenderResults() {
    await window.RiskMindAssetResults.show();
  }

  // ==================== 5. 知识与经验库 (Knowledge & Experience) ====================
  async function loadAndRenderKnowledge(showCached = false) {
    const request = ++astate.requests.knowledge;
    if (!astate.kbTaxonomy) {
      const taxonomy = await host.api("/api/v2/assets/kb/taxonomy");
      if (!currentRequest("knowledge", request)) return;
      astate.kbTaxonomy = taxonomy;
    }
    let url;
    let dataKey;
    if (astate.kbTab === "packages") {
      const qs = new URLSearchParams({
        limit: String(astate.kbLimit),
        offset: String(astate.kbOffset),
      });
      if (astate.kbTopic) qs.set("topic", astate.kbTopic);
      if (astate.kbSubtopic) qs.set("subtopic", astate.kbSubtopic);
      if (astate.kbNature) qs.set("nature", astate.kbNature);
      if (astate.kbDomain) qs.set("domain", astate.kbDomain);
      if (astate.kbQuery) qs.set("q", astate.kbQuery);
      url = `/api/v2/assets/kb/packages?${qs}`;
      dataKey = "kbPackagesData";
    } else if (astate.kbTab === "docs") {
      const qs = new URLSearchParams();
      if (astate.kbDocCategory) qs.set("category", astate.kbDocCategory);
      if (astate.kbDocQuery) qs.set("q", astate.kbDocQuery);
      url = `/api/v2/assets/kb/docs?${qs}`;
      dataKey = "kbDocsData";
    } else {
      const qs = new URLSearchParams();
      if (astate.kbCardStatus && astate.kbCardStatus !== "ALL") qs.set("status", astate.kbCardStatus);
      if (astate.kbCardQuery) qs.set("q", astate.kbCardQuery);
      url = `/api/v2/assets/kb/experience-cards?${qs}`;
      dataKey = "kbCardsData";
    }
    if (showCached && astate.kbDataUrls[dataKey] === url) renderKnowledgeView();
    const data = await host.api(url);
    if (!currentRequest("knowledge", request)) return;
    astate[dataKey] = data;
    astate.kbDataUrls[dataKey] = url;
    renderKnowledgeView();
  }

  function lookupTaxonomyLabel(list, key) {
    const item = (list || []).find((x) => x.key === key);
    return item ? item.name || item.label || key : key || "";
  }

  function renderKnowledgeView() {
    if (astate.activeAsset !== "knowledge") return;
    const esc = host.esc;
    const tax = astate.kbTaxonomy || { topics: [], subtopics: [], natures: [], domains: [] };
    const counts = astate.summary?.counts || {};
    let bodyHtml = "";

    if (astate.kbTab === "packages") {
      const d = astate.kbPackagesData || { items: [], total: 0, facets: {} };
      const topics = tax.topics || [];
      const topicCounts = new Map((d.facets?.topics || []).map((x) => [x.key, x.n ?? x.count]));
      const subCounts = new Map((d.facets?.subtopics || []).map((x) => [x.key, x.n ?? x.count]));
      const selectedTopicObj = topics.find((t) => t.key === astate.kbTopic) || null;
      const total = Number(d.total || 0);
      const page = Math.floor(astate.kbOffset / astate.kbLimit) + 1;
      const totalPages = Math.max(1, Math.ceil(total / astate.kbLimit));

      const leftNav = `
        <div class="kb-cat-col">
          <button type="button" class="kb-cat-btn ${!astate.kbTopic ? "active" : ""}" data-kb-topic="">
            <span>全部建模主题</span><small>${counts.kbPackages || total}</small>
          </button>
          ${topics
            .map((t) => {
              const cnt = topicCounts.get(t.key) ?? 0;
              return `<button type="button" class="kb-cat-btn ${astate.kbTopic === t.key ? "active" : ""}" data-kb-topic="${esc(t.key)}">
                <span>${esc(t.name || t.label || t.key)}</span><small>${cnt}</small>
              </button>`;
            })
            .join("")}
        </div>`;

      const subBar =
        selectedTopicObj && (tax.subtopics || []).some((st) => st.topic_key === selectedTopicObj.key)
          ? `<div class="asset-chip-bar">
              <button type="button" class="achip ${!astate.kbSubtopic ? "active" : ""}" data-kb-sub="">全部子主题</button>
              ${(tax.subtopics || []).filter((st) => st.topic_key === selectedTopicObj.key)
                .map((st) => {
                  const cnt = subCounts.get(st.key) ?? 0;
                  return `<button type="button" class="achip ${astate.kbSubtopic === st.key ? "active" : ""}" data-kb-sub="${esc(st.key)}">${esc(st.name || st.label || st.key)} <small>${cnt}</small></button>`;
                })
                .join("")}
            </div>`
          : "";

      const cardsHtml =
        (d.items || []).length === 0
          ? `<div class="empty-state">当前筛选条件下暂无匹配的知识包</div>`
          : `<div class="kb-pkg-list">${d.items
              .map((p) => {
                const topicLbl = lookupTaxonomyLabel(topics, p.topic_key);
                const natLbl = lookupTaxonomyLabel(tax.natures, p.nature_key);
                const facts = Array.isArray(p.card?.facts) ? p.card.facts.slice(0, 3) : [];
                return `<div class="kb-pkg-card">
                  <div class="asset-card-tags">
                    ${topicLbl ? `<span class="tag tag-formal">${esc(topicLbl)}</span>` : ""}
                  </div>
                  <h4>${esc(p.title)}</h4>
                  ${p.project_name || p.model_name ? `<div class="kb-pkg-sub">${esc([p.project_name, p.model_name, p.model_version].filter(Boolean).join(" · "))}</div>` : ""}
                  ${p.summary ? `<p class="asset-card-desc">${esc(p.summary)}</p>` : ""}
                  <div class="kb-pkg-foot">
                    <span>包含 ${p.member_count || 1} 条结构化经验 · ${esc(String(p.updated_at || "").slice(0, 10))}</span>
                    <div class="inline-actions" style="margin-top:0">
                      <button type="button" class="mini-action kb-pkg-open-btn" data-pkg-id="${esc(p.package_id)}">查看详情 →</button>
                    </div>
                  </div>
                </div>`;
              })
              .join("")}</div>`;

      bodyHtml = `
        <div class="asset-toolbar">
          <input type="search" id="kbPkgSearchInput" class="asset-search" aria-label="搜索知识包" value="${esc(astate.kbQuery)}" placeholder="搜索知识或经验" />
          <select id="kbNatureSelect" class="asset-select">
            <option value="">全部内容性质</option>
            ${(tax.natures || [])
              .map((n) => `<option value="${esc(n.key)}" ${astate.kbNature === n.key ? "selected" : ""}>${esc(n.name || n.label || n.key)}</option>`)
              .join("")}
          </select>
          <select id="kbDomainSelect" class="asset-select">
            <option value="">全部数据域</option>
            ${(tax.domains || [])
              .map((dm) => `<option value="${esc(dm.key)}" ${astate.kbDomain === dm.key ? "selected" : ""}>${esc(dm.name || dm.label || dm.key)}</option>`)
              .join("")}
          </select>
          <button type="button" id="kbPkgSearchBtn" class="pri-btn sm">检索</button>
        </div>
        <div class="kb-split">
          ${leftNav}
          <div class="kb-main-col">
            ${subBar}
            ${cardsHtml}
            <div class="asset-pager">
              <span>共 <b>${total}</b> 个知识包 · 第 ${page} / ${totalPages} 页</span>
              <div class="pager-btns">
                <button type="button" id="kbPrevBtn" class="ghost-btn sm" ${astate.kbOffset <= 0 ? "disabled" : ""}>上一页</button>
                <button type="button" id="kbNextBtn" class="ghost-btn sm" ${!d.has_more ? "disabled" : ""}>下一页</button>
              </div>
            </div>
          </div>
        </div>`;
    } else if (astate.kbTab === "docs") {
      const d = astate.kbDocsData || { categories: [], items: [], total: 0 };
      bodyHtml = `
        <div class="asset-chip-bar">
          <button type="button" class="achip ${!astate.kbDocCategory ? "active" : ""}" data-doc-cat="">全部分类 <small>${d.global_total || 0}</small></button>
          ${(d.categories || [])
            .map(
              (c) =>
                `<button type="button" class="achip ${astate.kbDocCategory === c.category ? "active" : ""}" data-doc-cat="${esc(c.category)}">${esc(c.label)} <small>${c.count}</small></button>`,
            )
            .join("")}
        </div>
        <div class="asset-toolbar">
          <input type="search" id="kbDocSearchInput" class="asset-search" aria-label="搜索方法论文档" value="${esc(astate.kbDocQuery)}" placeholder="搜索方法论文档" />
          <button type="button" id="kbDocSearchBtn" class="pri-btn sm">搜索文档</button>
        </div>
        <div class="asset-card-grid">
          ${
            (d.items || []).length === 0
              ? `<div class="empty-state">没有匹配的方法论文档</div>`
              : d.items
                  .map(
                    (doc) => `<div class="asset-card">
                      <div class="asset-card-tags">
                        <span class="tag tag-formal">${esc(doc.category_label)}</span>
                      </div>
                      <h3 style="margin-top:8px">${esc(doc.title)}</h3>
                      <p class="asset-card-desc">${esc(doc.summary || doc.filename)}</p>
                      <div class="asset-card-actions">
                        <button type="button" class="pri-btn sm kb-doc-open-btn" data-doc-path="${esc(doc.rel_path)}">阅读全文</button>
                      </div>
                    </div>`,
                  )
                  .join("")
          }
        </div>`;
    } else {
      const d = astate.kbCardsData || { items: [], total: 0 };
      bodyHtml = `
        <div class="asset-toolbar">
          <input type="search" id="kbCardSearchInput" class="asset-search" aria-label="搜索经验卡" value="${esc(astate.kbCardQuery)}" placeholder="搜索项目复盘" />
          <select id="kbCardStatusSelect" class="asset-select">
            <option value="ALL" ${astate.kbCardStatus === "ALL" ? "selected" : ""}>全部状态</option>
            <option value="PENDING" ${astate.kbCardStatus === "PENDING" ? "selected" : ""}>待审核</option>
            <option value="PUBLISHED" ${astate.kbCardStatus === "PUBLISHED" ? "selected" : ""}>已发布</option>
            <option value="REJECTED" ${astate.kbCardStatus === "REJECTED" ? "selected" : ""}>已驳回</option>
          </select>
          <button type="button" id="kbCardSearchBtn" class="pri-btn sm">筛选</button>
        </div>
        <div class="asset-card-grid">
          ${
            (d.items || []).length === 0
              ? `<div class="empty-state">暂无匹配的建模经验卡</div>`
              : d.items
                  .map(
                    (c) => `<div class="asset-card">
                      <div class="asset-card-tags">
                        <span class="tag tag-formal">${esc(c.algorithm || "MODEL")}</span>
                        <span class="tag ${c.status === "PUBLISHED" ? "tag-formal" : c.status === "REJECTED" ? "tag-warn" : "tag-explore"}">${esc(EXP_STATUS_LABELS[c.status] || c.status)}</span>
                      </div>
                      <h3 style="margin-top:8px">${esc(c.project_name)}</h3>
                      <div class="cell-sub">${esc(String(c.created_at || "").slice(0, 10))}</div>
                      <div class="asset-card-actions">
                        <button type="button" class="pri-btn sm kb-exp-open-btn" data-card-id="${esc(c.card_id)}">查看完整复盘</button>
                      </div>
                    </div>`,
                  )
                  .join("")
          }
        </div>`;
    }

    renderWorkspace(`
      <div class="asset-inner">
        ${pageHead("知识与经验库", `<div class="seg-tabs cols-3 asset-seg-wide"><button type="button" class="stab ${astate.kbTab === "packages" ? "active" : ""}" data-kb-tab="packages">知识包 ${counts.kbPackages ?? astate.kbPackagesData?.global_total ?? ""}</button><button type="button" class="stab ${astate.kbTab === "docs" ? "active" : ""}" data-kb-tab="docs">方法文档 ${counts.kbDocs ?? ""}</button><button type="button" class="stab ${astate.kbTab === "cards" ? "active" : ""}" data-kb-tab="cards">经验卡 ${counts.experienceCards ?? ""}</button></div>`)}
        ${bodyHtml}
      </div>`);

    document.querySelectorAll("[data-kb-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        astate.kbTab = btn.dataset.kbTab;
        loadAndRenderKnowledge();
      });
    });

    if (astate.kbTab === "packages") {
      document.querySelectorAll("[data-kb-topic]").forEach((btn) => {
        btn.addEventListener("click", () => {
          astate.kbTopic = btn.dataset.kbTopic;
          astate.kbSubtopic = "";
          astate.kbOffset = 0;
          loadAndRenderKnowledge();
        });
      });
      document.querySelectorAll("[data-kb-sub]").forEach((btn) => {
        btn.addEventListener("click", () => {
          astate.kbSubtopic = btn.dataset.kbSub;
          astate.kbOffset = 0;
          loadAndRenderKnowledge();
        });
      });
      const runPkgSearch = () => {
        astate.kbQuery = $("kbPkgSearchInput").value.trim();
        astate.kbNature = $("kbNatureSelect").value;
        astate.kbDomain = $("kbDomainSelect").value;
        astate.kbOffset = 0;
        loadAndRenderKnowledge();
      };
      $("kbPkgSearchBtn").addEventListener("click", runPkgSearch);
      $("kbPkgSearchInput").addEventListener("keydown", (e) => {
        if (e.key === "Enter") runPkgSearch();
      });
      $("kbNatureSelect").addEventListener("change", runPkgSearch);
      $("kbDomainSelect").addEventListener("change", runPkgSearch);
      $("kbPrevBtn")?.addEventListener("click", () => {
        astate.kbOffset = Math.max(0, astate.kbOffset - astate.kbLimit);
        loadAndRenderKnowledge();
      });
      $("kbNextBtn")?.addEventListener("click", () => {
        astate.kbOffset += astate.kbLimit;
        loadAndRenderKnowledge();
      });
      document.querySelectorAll(".kb-pkg-open-btn").forEach((btn) => {
        btn.addEventListener("click", () => openKbPackageDetail(btn.dataset.pkgId));
      });
      document.querySelectorAll(".kb-pkg-cite-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          host.onCiteToChat(
            `请参考知识库经验包「${btn.dataset.title}」（${btn.dataset.pkgId}）：${btn.dataset.summary}\n请结合此经验指导当前风控建模任务。`,
          );
        });
      });
    } else if (astate.kbTab === "docs") {
      document.querySelectorAll("[data-doc-cat]").forEach((btn) => {
        btn.addEventListener("click", () => {
          astate.kbDocCategory = btn.dataset.docCat;
          loadAndRenderKnowledge();
        });
      });
      const runDocSearch = () => {
        astate.kbDocQuery = $("kbDocSearchInput").value.trim();
        loadAndRenderKnowledge();
      };
      $("kbDocSearchBtn").addEventListener("click", runDocSearch);
      $("kbDocSearchInput").addEventListener("keydown", (e) => {
        if (e.key === "Enter") runDocSearch();
      });
      document.querySelectorAll(".kb-doc-open-btn").forEach((btn) => {
        btn.addEventListener("click", () => openKbDocDetail(btn.dataset.docPath));
      });
      document.querySelectorAll(".kb-doc-cite-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          host.onCiteToChat(
            `请参考知识库方法论文档「${btn.dataset.title}」（分类：${btn.dataset.cat}）：${btn.dataset.summary}\n请按该规范推进当前分析。`,
          );
        });
      });
    } else {
      const runCardSearch = () => {
        astate.kbCardQuery = $("kbCardSearchInput").value.trim();
        astate.kbCardStatus = $("kbCardStatusSelect").value;
        loadAndRenderKnowledge();
      };
      $("kbCardSearchBtn").addEventListener("click", runCardSearch);
      $("kbCardStatusSelect").addEventListener("change", runCardSearch);
      $("kbCardSearchInput").addEventListener("keydown", (e) => {
        if (e.key === "Enter") runCardSearch();
      });
      document.querySelectorAll(".kb-exp-open-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const card = (astate.kbCardsData?.items || []).find((x) => x.card_id === btn.dataset.cardId);
          if (!card) return;
          openDetailModal({
            title: `${card.project_name} · 建模经验复盘卡`,
            sub: `${card.algorithm} · ${card.experiment_id || card.run_id} · ${EXP_STATUS_LABELS[card.status] || card.status}`,
            bodyHtml: `<div class="md-reader">${renderAssetMarkdown(card.text || card.summary)}</div>`,
            citeText: `参考历史建模经验卡「${card.project_name}」（${card.algorithm}）：\n${(card.text || "").slice(0, 700)}`,
          });
        });
      });
      document.querySelectorAll(".kb-exp-cite-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const card = (astate.kbCardsData?.items || []).find((x) => x.card_id === btn.dataset.cardId);
          if (!card) return;
          host.onCiteToChat(
            `参考历史建模经验卡「${card.project_name}」（算法：${card.algorithm}）：\n${(card.text || card.summary).slice(0, 500)}\n请结合这份历史经验给当前任务提供建议。`,
          );
        });
      });
    }
  }

  function renderKbDetailSection(sec) {
    const esc = host.esc;
    if (!sec) return "";
    const title = sec.title || sec.label || "";
    const head = title ? `<h4>${esc(title)}</h4>` : "";
    if (Array.isArray(sec.rows) && Array.isArray(sec.columns)) {
      return `<div class="detail-block">${head}<div class="asset-table-wrap"><table class="asset-table">
        <thead><tr>${sec.columns.map((c) => `<th>${esc(typeof c === "string" ? c : c.label || c.key)}</th>`).join("")}</tr></thead>
        <tbody>${sec.rows
          .slice(0, 40)
          .map((r) => {
            const cells = Array.isArray(r)
              ? r
              : sec.columns.map((c) => r[typeof c === "string" ? c : c.key]);
            return `<tr>${cells.map((v) => `<td>${esc(typeof v === "object" && v !== null ? JSON.stringify(v) : v ?? "—")}</td>`).join("")}</tr>`;
          })
          .join("")}</tbody>
      </table></div></div>`;
    }
    if (Array.isArray(sec.items)) {
      return `<div class="detail-block">${head}<ul class="detail-list">${sec.items
        .slice(0, 30)
        .map((x) =>
          typeof x === "string"
            ? `<li>${esc(x)}</li>`
            : `<li><strong>${esc(x.label || x.name || "")}</strong>${x.value != null ? `：${esc(String(x.value))}` : ""}${x.detail ? ` — ${esc(x.detail)}` : ""}</li>`,
        )
        .join("")}</ul></div>`;
    }
    if (sec.text || sec.content || sec.summary) {
      return `<div class="detail-block">${head}<div class="md-reader">${renderAssetMarkdown(sec.text || sec.content || sec.summary)}</div></div>`;
    }
    return `<div class="detail-block">${head}<pre class="detail-code">${esc(JSON.stringify(sec, null, 2))}</pre></div>`;
  }

  async function openKbPackageDetail(packageId) {
    const esc = host.esc;
    openDetailModal({
      title: packageId,
      sub: "正在加载知识包详情…",
      bodyHtml: `<div class="asset-loading">加载中…</div>`,
    });
    const detailRequest = astate.detailRequest;
    try {
      const pkg = await host.api(`/api/v2/assets/kb/package?id=${encodeURIComponent(packageId)}`);
      if (detailRequest !== astate.detailRequest) return;
      const sections = Array.isArray(pkg.detail_sections) ? pkg.detail_sections : [];
      const members = Array.isArray(pkg.members) ? pkg.members : [];
      const facts = Array.isArray(pkg.card?.facts) ? pkg.card.facts : [];

      const bodyHtml = `
        ${pkg.summary ? `<div class="detail-block"><h4>核心摘要</h4><p>${esc(pkg.summary)}</p></div>` : ""}
        ${
          facts.length > 0
            ? `<div class="detail-block"><h4>关键事实</h4><div class="detail-meta-grid">${facts
                .map((f) => `<div class="detail-kv"><span>${esc(f.label || "")}</span><b>${esc(f.value || "")}</b></div>`)
                .join("")}</div></div>`
            : ""
        }
        ${sections.map(renderKbDetailSection).join("")}
        ${
          members.length > 0
            ? `<div class="detail-block">
                <h4>包含的原子经验记录 (${members.length} 条)</h4>
                <div class="file-item-list">${members
                  .map(
                    (m) => `<div class="file-item-row">
                      <div class="file-item-meta">
                        <div class="file-item-name">${esc(m.title || m.record_id)}</div>
                        <div class="file-item-sub">${esc(m.record_type || m.layer || "")}${m.summary ? ` · ${esc(String(m.summary).slice(0, 120))}` : ""}</div>
                      </div>
                      <button type="button" class="mini-action kb-rec-drill-btn" data-rec-id="${esc(m.record_id)}">查看明细</button>
                    </div>`,
                  )
                  .join("")}</div>
              </div>`
            : ""
        }
      `;
      openDetailModal({
        title: pkg.title || packageId,
        sub: [pkg.project_name, pkg.model_name, pkg.model_version].filter(Boolean).join(" · ") || packageId,
        bodyHtml,
        meta: `知识包 ${pkg.package_id} · ${members.length} 条明细`,
        citeText: `参考知识包「${pkg.title || packageId}」(${pkg.package_id})：${pkg.summary || ""}\n请结合该经验包中的规则或切点指导当前建模任务。`,
      });
      $("assetDetailBody").querySelectorAll(".kb-rec-drill-btn").forEach((btn) => {
        btn.addEventListener("click", () => openKbRecordDetail(btn.dataset.recId));
      });
    } catch (err) {
      if (detailRequest === astate.detailRequest) $("assetDetailBody").innerHTML = `<div class="error-banner">${esc(err.message)}</div>`;
    }
  }

  async function openKbRecordDetail(recordId) {
    const esc = host.esc;
    openDetailModal({
      title: recordId,
      sub: "正在加载知识记录明细…",
      bodyHtml: `<div class="asset-loading">加载中…</div>`,
    });
    const detailRequest = astate.detailRequest;
    try {
      const rec = await host.api(`/api/v2/assets/kb/record?id=${encodeURIComponent(recordId)}`);
      if (detailRequest !== astate.detailRequest) return;
      const payload = rec.payload || {};
      const rels = Array.isArray(rec.relations) ? rec.relations : [];
      const bodyHtml = `
        <div class="detail-meta-grid">
          <div class="detail-kv"><span>记录 ID</span><code>${esc(rec.record_id)}</code></div>
          <div class="detail-kv"><span>层级 / 类型</span><b>${esc(rec.layer || "")} · ${esc(rec.record_type || "")}</b></div>
          <div class="detail-kv"><span>状态 / 版本</span><b>${esc(rec.status || "")} · v${rec.version ?? 1}</b></div>
          <div class="detail-kv"><span>更新时间</span><b>${esc(String(rec.updated_at || "").slice(0, 19))}</b></div>
        </div>
        ${rec.summary ? `<div class="detail-block"><h4>结论摘要</h4><p>${esc(rec.summary)}</p></div>` : ""}
        <div class="detail-block"><h4>结构化内容</h4><pre class="detail-code">${esc(JSON.stringify(payload, null, 2))}</pre></div>
        ${
          rels.length > 0
            ? `<div class="detail-block"><h4>关联知识图谱 (${rels.length})</h4><div class="asset-chip-bar">${rels
                .slice(0, 16)
                .map((r) => {
                  const target = r.record_id || (r.to_id === rec.record_id ? r.from_id : r.to_id);
                  return `<button type="button" class="achip kb-rel-jump-btn" data-rec-id="${esc(target)}">${esc(r.rel_type || "关联")} → ${esc(r.title || target)}</button>`;
                })
                .join("")}</div></div>`
            : ""
        }
      `;
      openDetailModal({
        title: rec.title || recordId,
        sub: `${rec.layer || ""} · ${rec.record_type || ""}`,
        bodyHtml,
        meta: `记录 ${rec.record_id}`,
        citeText: `参考知识记录「${rec.title || recordId}」(${rec.record_id})：${rec.summary || JSON.stringify(payload).slice(0, 400)}`,
      });
      $("assetDetailBody").querySelectorAll(".kb-rel-jump-btn").forEach((btn) => {
        btn.addEventListener("click", () => openKbRecordDetail(btn.dataset.recId));
      });
    } catch (err) {
      if (detailRequest === astate.detailRequest) $("assetDetailBody").innerHTML = `<div class="error-banner">${esc(err.message)}</div>`;
    }
  }

  async function openKbDocDetail(relPath) {
    const esc = host.esc;
    openDetailModal({
      title: relPath,
      sub: "正在加载文档全文…",
      bodyHtml: `<div class="asset-loading">加载中…</div>`,
    });
    const detailRequest = astate.detailRequest;
    try {
      const doc = await host.api(`/api/v2/assets/kb/doc?path=${encodeURIComponent(relPath)}`);
      if (detailRequest !== astate.detailRequest) return;
      openDetailModal({
        title: doc.title,
        sub: `${doc.category_label} · ${doc.rel_path}`,
        bodyHtml: `<div class="md-reader">${renderAssetMarkdown(doc.markdown)}</div>`,
        meta: doc.rel_path,
        citeText: `参考风控方法论文档「${doc.title}」（${doc.category_label}）：\n${String(doc.markdown || "").slice(0, 800)}\n请结合上述规范指导当前建模分析。`,
      });
    } catch (err) {
      if (detailRequest === astate.detailRequest) $("assetDetailBody").innerHTML = `<div class="error-banner">${esc(err.message)}</div>`;
    }
  }

  function init(hostApi) {
    host = hostApi;
    window.RiskMindResultCharts?.init(hostApi);
    window.RiskMindAssetResults?.init({ ...hostApi, renderWorkspace, pageHead, openDetailModal, renderAssetMarkdown, renderBinBars,
      isActive: () => astate.activeAsset === "results",
      getDetailRequest: () => astate.detailRequest,
      isDetailCurrent: (request) => astate.detailRequest === request,
    });
    window.RiskMindAssetProjects?.init({ ...hostApi, renderWorkspace, pageHead, openDetailModal, renderBinBars,
      isProjectView: (mode) => astate.activeAsset === mode && (mode === "indicators" ? astate.indScope === "project" : astate.sampleTab === "projects"),
      onProjectExit: (mode, destination) => {
        if (mode === "indicators") { astate.indScope = destination; loadAndRenderIndicators(); }
        else { astate.sampleTab = destination; renderSamplesView(); }
      },
    });
    $("closeAssetDetailBtn")?.addEventListener("click", closeDetailModal);
    $("closeAssetDetailFootBtn")?.addEventListener("click", closeDetailModal);
    $("assetDetailModal")?.addEventListener("click", (e) => {
      if (e.target === $("assetDetailModal")) closeDetailModal();
    });
    $("assetDetailCiteBtn")?.addEventListener("click", () => {
      const txt = astate.detailCiteText;
      closeDetailModal();
      if (txt) host.onCiteToChat(txt);
    });
  }

  window.RiskMindAssets = {
    init,
    isAssetKey,
    openAsset,
    clearActiveAsset,
    refreshSummary,
    closeDetailModal,
    isDetailOpen: () => Boolean($("assetDetailModal") && !$("assetDetailModal").hidden),
  };
})();
