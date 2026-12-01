// Reuse the original model-dashboard plots with the asset host, rich subtitles, and interactive tooltips.
(() => {
  let host;
  const esc = value => host.esc(value);
  const number = (value, digits = 4) => typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
  const cleanNumber = number;

const finite = v => typeof v === "number" && Number.isFinite(v);
const probability = v => finite(v) && v >= 0 && v <= 1;
const pct = v => finite(v) ? (v * 100).toFixed(1) + "%" : "未测量";
const n = v => finite(v) ? number(v) : "未测量";
const raw = v => finite(v) ? String(v) : "未测量";
const text = (x,y,value,extra="") => `<text x="${x}" y="${y}" ${extra}>${esc(value)}</text>`;
const gridX = (x,y1,y2) => `<line class="chart-gridline" x1="${x}" y1="${y1}" x2="${x}" y2="${y2}"/>`;
const gridY = (x1,x2,y) => `<line class="chart-gridline" x1="${x1}" y1="${y}" x2="${x2}" y2="${y}"/>`;
const svg = (title,height,content,width=480) => `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}"><title>${esc(title)}</title>${content}</svg>`;
const values = (heads,rows) => `<details class="chart-values"><summary>查看图表数据 (${rows.length})</summary><div class="table-wrap"><table class="data-table"><thead><tr>${heads.map(h=>`<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`;
const panel = (key,title,subtitle,plot,data="",badge="",extraClass="") => `<article class="model-chart${extraClass ? ` ${extraClass}` : ""}" data-model-chart="${key}"><div class="model-chart-heading"><div class="model-chart-title-row"><h3>${title}</h3>${badge ? `<span class="model-chart-badge">${badge}</span>` : ""}</div>${subtitle ? `<p class="model-chart-sub">${esc(subtitle)}</p>` : ""}</div>${plot}${data}</article>`;
const empty = message => `<div class="model-chart-empty"><span aria-hidden="true">—</span><p>${message}</p></div>`;
const legend = (development,validation) => `<div class="model-chart-legend"><span><i class="series-b"></i>${development}</span><span><i class="series-a"></i>${validation}</span></div>`;

function niceTicks(maximum, count = 4, cap = Infinity) {
  const target = Math.max(maximum, 1e-9) / count;
  const base = Math.pow(10, Math.floor(Math.log10(target))), unit = target / base;
  const step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * base;
  const top = Math.min(cap, +(Math.ceil(maximum / step - 1e-9) * step).toFixed(10));
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(+v.toFixed(10));
  return { step, top, ticks };
}
const decimals = v => (String(+v.toFixed(8)).split(".")[1] || "").length;
const pctTick = (v,step) => (v * 100).toFixed(decimals(step * 100)) + "%";
const numTick = (v,step) => v.toFixed(decimals(step));

const mark = (d,cls,tip,focusable=true,extra="") => `<path class="${cls}" d="${d}"${focusable?' tabindex="0"':""} data-tip="${esc(tip)}" aria-label="${esc(tip)}"${extra}/>`;
function hBarRight(x,y,w,h,cls,tip,focusable=true,extra="") {
  const r = Math.min(4, Math.max(0, w), h / 2);
  const d = `M${x} ${y} h${w - r} a${r} ${r} 0 0 1 ${r} ${r} v${h - 2*r} a${r} ${r} 0 0 1 ${-r} ${r} h${-(w - r)} z`;
  return mark(d,cls,tip,focusable,extra);
}
function hBarLeft(x,y,w,h,cls,tip,focusable=true,extra="") {
  const r = Math.min(4, Math.max(0, w), h / 2);
  const d = `M${x + w} ${y} h${-(w - r)} a${r} ${r} 0 0 0 ${-r} ${r} v${h - 2*r} a${r} ${r} 0 0 0 ${r} ${r} h${w - r} z`;
  return mark(d,cls,tip,focusable,extra);
}
function vBarTop(x,y,w,h,cls,tip,focusable=true,extra="") {
  const r = Math.min(4, Math.max(0, h), w / 2);
  const d = `M${x} ${y + h} v${-(h - r)} a${r} ${r} 0 0 1 ${r} ${-r} h${w - 2*r} a${r} ${r} 0 0 1 ${r} ${r} v${h - r} z`;
  return mark(d,cls,tip,focusable,extra);
}

// 开发 / 验证 AUC、KS：横向对比各分段表现，wide 模式下适配全宽卡片。
function performance(row, wide = false) {
  const width = wide ? 760 : 480;
  const x0 = 66, band = wide ? 600 : 330, data = [];
  const partitions = row.validation?.partitions?.filter(split => probability(split.metrics?.auc) || probability(split.metrics?.ks)) || [];
  const sets = partitions.length ? partitions.map((split,i) => [split.label, split.metrics, ["series-b", "series-a", "series-c"][i % 3]]) : [
    ["开发 CV", row.experiment?.cv_metrics, "series-b"], ["独立验证", row.validation?.metrics, "series-a"],
  ];
  const groupHeight = sets.length * 22 + 20, bottom = groupHeight * 2 + 14;
  let marks = "";
  for (const tick of (wide ? [0, .25, .5, .75, 1] : [0, .5, 1])) {
    marks += gridX(x0 + tick*band, 22, bottom) + text(x0 + tick*band, bottom + 20, tick.toFixed(wide && tick % .5 !== 0 ? 2 : 1), 'text-anchor="middle"');
  }
  for (const [i,key] of ["auc","ks"].entries()) {
    const top = 30 + i * groupHeight;
    const midY = top + ((sets.length - 1) * 22 + 14) / 2 + 4;
    marks += text(12, midY, key.toUpperCase(), 'class="chart-axis-strong"');
    for (const [j, [label, metrics, series]] of sets.entries()) {
      const value = metrics?.[key], y = top + j * 22, barW = probability(value) ? value * band : 0;
      const sampleNote = finite(metrics?.sample_count ?? metrics?.rows) ? ` · 样本 ${Number(metrics.sample_count ?? metrics.rows).toLocaleString("zh-CN")}` : "";
      if (probability(value)) marks += hBarRight(x0, y, barW, 14, series, `${label} ${key.toUpperCase()}：${cleanNumber(value, 4)}${sampleNote}`);
      marks += text(x0 + barW + 8, y + 11, n(value), 'class="chart-value-label"');
      data.push([key.toUpperCase(), label, n(value)]);
    }
  }
  const keys = `<div class="model-chart-legend">${sets.map(([label,,series])=>`<span><i class="${series}"></i>${esc(label)}</span>`).join("")}</div>`;
  const devPart = partitions.find(p => p.id === "development");
  const ootPart = partitions.find(p => p.id === "oot");
  let subtitle = partitions.length ? "训练、开发验证与独立 OOT 分段表现（范围 0–1）。" : "开发 CV 与独立验证分别测量（范围 0–1）。";
  let badge = "";
  if (devPart && ootPart && probability(devPart.metrics?.auc) && probability(ootPart.metrics?.auc)) {
    const dAuc = ootPart.metrics.auc - devPart.metrics.auc;
    const dKs = probability(devPart.metrics?.ks) && probability(ootPart.metrics?.ks) ? ootPart.metrics.ks - devPart.metrics.ks : null;
    subtitle = `OOT 较开发 AUC ${dAuc >= 0 ? "+" : ""}${dAuc.toFixed(4)}${dKs !== null ? ` · KS ${dKs >= 0 ? "+" : ""}${dKs.toFixed(4)}` : ""}`;
    badge = Math.abs(dAuc) <= 0.03 ? "跨期稳定" : dAuc > 0.03 ? "OOT 优于开发" : "OOT 有回落";
  }
  return panel("performance","开发与验证表现",subtitle,keys+svg("开发与验证 AUC、KS 对比",bottom + 30,marks,width),values(["指标","样本口径","实测值"],data),badge,wide ? "is-wide" : "");
}

// 校准曲线：两轴共用同一量程并随数据缩放。
function calibration(row) {
  const points=(row.validation?.metrics?.calibration||[]).filter(p=>probability(p.mean_pd)&&probability(p.event_rate)).slice().sort((a,b)=>a.mean_pd-b.mean_pd);
  if(!points.length)return panel("calibration","概率校准曲线","预测概率与实际事件率。",empty("未保存验证校准点"));
  const scale = niceTicks(Math.max(.01, ...points.flatMap(p=>[p.mean_pd,p.event_rate])) * 1.08, 4, 1), domain = scale.top;
  const x = v => 64 + v/domain*392, y = v => 200 - v/domain*172;
  let marks = "";
  for (const tick of scale.ticks) marks += gridY(x(0), x(domain), y(tick)) + text(56, y(tick)+4, pctTick(tick,scale.step), 'text-anchor="end"') + text(x(tick), 218, pctTick(tick,scale.step), 'text-anchor="middle"');
  marks += `<line class="chart-reference" x1="${x(0)}" y1="${y(0)}" x2="${x(domain)}" y2="${y(domain)}"/>`;
  if (points.length > 1) marks += `<polyline class="chart-measure-line" points="${points.map(p=>`${x(p.mean_pd)},${y(p.event_rate)}`).join(" ")}"/>`;
  for (const point of points) {
    const gap = point.event_rate - point.mean_pd;
    const tip = `预测概率 ${pct(point.mean_pd)} · 实际事件率 ${pct(point.event_rate)} · 偏差 ${gap >= 0 ? "+" : ""}${(gap * 100).toFixed(2)}pp`;
    marks += `<circle class="chart-dot-1" cx="${x(point.mean_pd)}" cy="${y(point.event_rate)}" r="4.5" tabindex="0" data-tip="${esc(tip)}" aria-label="${esc(tip)}"/>`;
  }
  marks += text(64,16,"实际事件率") + text(456,240,"预测概率",'text-anchor="end"');
  const weighted = row.validation?.probability_target === "WEIGHTED_TRAINING_DISTRIBUTION";
  const description = weighted ? "以加权训练模型的原始概率对照实测坏率。" : "虚线为理想校准线（预测概率 = 实际坏率）。";
  const brier = row.validation?.metrics?.brier;
  const badge = finite(brier) ? `Brier ${number(brier)}` : "";
  return panel("calibration","概率校准曲线",description,svg("验证样本概率校准曲线",248,marks),values(["平均预测概率","实际事件率","偏差"],points.map(p=>[pct(p.mean_pd),pct(p.event_rate),`${(p.event_rate - p.mean_pd) >= 0 ? "+" : ""}${((p.event_rate - p.mean_pd) * 100).toFixed(2)}pp`])),badge);
}

// 预测概率分布：整数刻度、柱宽上限 24、保留真实概率区间与 PSI 贡献。
function distribution(row, split) {
  const bins=(row.validation?.stability?.pd_psi?.bins||[]).filter(b=>probability(b.expected_rate)&&probability(b.actual_rate));
  if(!bins.length)return panel("distribution","预测概率分布","使用冻结开发基线的相同分箱。",empty("未保存预测概率分布"));
  const scale = niceTicks(Math.max(.01, ...bins.flatMap(b=>[b.expected_rate,b.actual_rate])) * 1.08, 4, 1), domain = scale.top;
  const x0 = 60, slot = 396/bins.length, barWidth = Math.max(2, Math.min(24, (slot-6)/2)), focusable = bins.length <= 12, every = Math.max(1, Math.ceil(bins.length/12));
  const reference = split ? "真实训练基线" : "开发基线", observed = split?.label || "独立验证";
  const axisLabel = b => b.bin_id === "MISSING" ? "缺失" : b.bin_id;
  const fullLabel = b => {
    const id = axisLabel(b);
    return b.label && b.label !== b.bin_id && b.label !== id ? `${id} ${b.label}` : id;
  };
  const contribOf = b => finite(b.contribution) ? b.contribution : finite(b.psi) ? b.psi : null;
  const y = v => 200 - v/domain*172;
  let marks = "";
  for (const tick of scale.ticks) marks += gridY(x0, 456, y(tick)) + text(52, y(tick)+4, pctTick(tick,scale.step), 'text-anchor="end"');
  bins.forEach((b,i)=>{
    const pairLeft = x0 + i*slot + (slot - (barWidth*2 + 2))/2;
    const c = contribOf(b);
    for (const [j,key,cls,series] of [[0,"expected_rate","series-b",reference],[1,"actual_rate","series-a",observed]]) {
      const height = b[key]/domain*172, bx = pairLeft + j*(barWidth+2);
      const tip = `分箱 ${fullLabel(b)} · ${series} ${pct(b[key])} · 样本数 ${(j?b.actual_count:b.expected_count)??"未记录"}${c !== null ? ` · PSI 贡献 ${number(c)}` : ""}`;
      marks += vBarTop(bx, 200-height, barWidth, height, cls, tip, focusable);
    }
    if (i % every === 0) marks += text(x0 + i*slot + slot/2, 218, axisLabel(b), 'text-anchor="middle"');
  });
  marks += text(60,16,"样本占比") + text(456,240,`${reference}分箱`,'text-anchor="end"');
  const totalPsi = row.validation?.stability?.pd_psi?.psi;
  const psiTag = finite(totalPsi) ? `PSI ${number(totalPsi)} · ${totalPsi >= 0.25 ? "显著漂移" : totalPsi >= 0.1 ? "轻微漂移" : "分布稳定"}` : "";
  return panel("distribution","预测概率分布","按同一组分箱对比基线与验证样本的概率分布偏移。",legend(reference,esc(observed))+svg("开发基线与验证预测概率分布",248,marks),
    values(["分箱","基线样本数","基线占比","验证样本数","验证占比","PSI 贡献"],bins.map(b=>[fullLabel(b),raw(b.expected_count),pct(b.expected_rate),raw(b.actual_count),pct(b.actual_rate),n(contribOf(b))])),psiTag);
}

// 入模变量 PSI：优先展示字典中文指标名，缺省时对英文列名留头留尾，按 0.10 / 0.25 阈值分色。
function featurePsi(row, featureLabels = {}) {
  const allowed=row.experiment?.selected_features;
  const entries=Object.entries(row.validation?.stability?.feature_psi||{}).filter(([name,v])=>finite(v?.psi)&&v.psi>=0&&(!Array.isArray(allowed)||allowed.includes(name))).sort((a,b)=>b[1].psi-a[1].psi);
  if(!entries.length)return panel("feature-psi","入模变量稳定性","按变量 PSI 排序。",empty("未保存变量 PSI"));
  const shown = entries.slice(0,8);
  const maxPsi = Math.max(.001, ...shown.map(([,v])=>v.psi));
  const padded = maxPsi >= .2 ? Math.max(maxPsi * 1.08, .27) : maxPsi >= .08 ? Math.max(maxPsi * 1.08, .12) : maxPsi * 1.05;
  const scale = niceTicks(padded, 4), domain = scale.top;
  const x0 = 180, band = 240, bottom = 30 + (shown.length-1)*26 + 14;
  const short = name => {
    const cn = featureLabels[name];
    if (cn && cn !== name) return cn.length > 14 ? cn.slice(0, 13) + "…" : cn;
    return name.length > 24 ? name.slice(0, 11) + "…" + name.slice(-12) : name;
  };
  const fullName = name => featureLabels[name] && featureLabels[name] !== name ? `${featureLabels[name]} (${name})` : name;
  let marks = "";
  for (const tick of scale.ticks) marks += gridX(x0 + tick/domain*band, 22, bottom + 8) + text(x0 + tick/domain*band, bottom + 26, numTick(tick,scale.step), 'text-anchor="middle"');
  for (const [limit, cls, label] of [[.1, "chart-threshold-warn", "0.10 关注线"], [.25, "chart-threshold-danger", "0.25 预警线"]]) {
    if (limit <= domain + 1e-9) {
      const lx = x0 + limit / domain * band;
      marks += `<line class="${cls}" x1="${lx}" y1="22" x2="${lx}" y2="${bottom + 8}"/><title>${label}</title>`;
      marks += text(lx, 18, limit.toFixed(2), 'text-anchor="middle" class="chart-threshold-label"');
    }
  }
  shown.forEach(([name,v],i)=>{
    const y = 30 + i*26, width = v.psi/domain*band;
    const barCls = v.psi >= .25 ? "series-danger" : v.psi >= .1 ? "series-warn" : "series-a";
    const statusLabel = v.psi >= .25 ? "明显漂移" : v.psi >= .1 ? "轻微漂移" : "稳定";
    const labelFull = fullName(name);
    marks += `<text x="170" y="${y+11}" text-anchor="end" data-tip="${esc(labelFull)}" aria-label="${esc(labelFull)}">${esc(short(name))}</text>`;
    marks += hBarRight(x0, y, width, 14, barCls, `${labelFull}：PSI ${cleanNumber(v.psi, 4)}（${statusLabel}）`);
    marks += text(x0 + width + 8, y + 11, number(v.psi,3), 'class="chart-value-label"');
  });
  marks += text(x0,14,"PSI");
  const warnCount = entries.filter(([,v])=>v.psi>=.1&&v.psi<.25).length;
  const severeCount = entries.filter(([,v])=>v.psi>=.25).length;
  const alertParts = [];
  if (severeCount) alertParts.push(`${severeCount} 项 ≥ 0.25`);
  if (warnCount) alertParts.push(`${warnCount} 项 0.10–0.25`);
  const subtitle = `展示前 ${shown.length} 项（共 ${entries.length} 项）` + (alertParts.length ? ` · ${alertParts.join("，")}` : " · 全部低于 0.10");
  const badge = severeCount ? `${severeCount} 项预警` : warnCount ? `${warnCount} 项关注` : "全部稳定";
  return panel("feature-psi","入模变量稳定性",subtitle,svg("入模变量 PSI",bottom + 40,marks),values(["入模变量","PSI"],entries.map(([name,v])=>[fullName(name),n(v.psi)])),badge);
}

function rocCurve(row) {
  const points = (row.validation?.metrics?.roc_curve || []).filter(p => probability(p?.fpr) && probability(p?.tpr));
  if (points.length < 2) return "";
  const x = v => 64 + v * 392, y = v => 200 - v * 172;
  let marks = "";
  for (const tick of [0, .25, .5, .75, 1]) {
    marks += gridY(x(0), x(1), y(tick)) + gridX(x(tick), y(1), y(0));
    marks += text(56, y(tick) + 4, pctTick(tick, .25), 'text-anchor="end"');
    marks += text(x(tick), 218, pctTick(tick, .25), 'text-anchor="middle"');
  }
  marks += `<line class="chart-reference" x1="${x(0)}" y1="${y(0)}" x2="${x(1)}" y2="${y(1)}"/>`;
  const poly = points.map(p => `${x(p.fpr)},${y(p.tpr)}`).join(" ");
  marks += `<polygon class="chart-area-fill" points="${x(points[0].fpr)},${y(0)} ${poly} ${x(points.at(-1).fpr)},${y(0)}"/>`;
  marks += `<polyline class="chart-measure-line" points="${poly}"/>`;
  const step = Math.max(1, Math.floor(points.length / 12));
  points.forEach((p, idx) => {
    if (idx !== 0 && idx !== points.length - 1 && idx % step !== 0) return;
    const tip = `FPR ${pct(p.fpr)} · TPR ${pct(p.tpr)}`;
    marks += `<circle class="chart-dot-1" cx="${x(p.fpr)}" cy="${y(p.tpr)}" r="3.5" tabindex="0" data-tip="${esc(tip)}" aria-label="${esc(tip)}"/>`;
  });
  const aucVal = row.validation?.metrics?.auc;
  if (probability(aucVal)) marks += text(446, 188, `AUC ${number(aucVal)}`, 'text-anchor="end" class="chart-value-label"');
  marks += text(64, 16, "TPR（坏样本捕获率）") + text(456, 240, "FPR（好样本误判率）", 'text-anchor="end"');
  const badge = probability(aucVal) ? `AUC ${number(aucVal)}` : "";
  return panel("roc", "ROC 曲线", "虚线为随机基线（AUC 0.500），曲线越向左上凸出区分力越强。", svg("ROC 曲线", 248, marks),
    values(["FPR（假正率）", "TPR（真正率）"], points.map(p => [pct(p.fpr), pct(p.tpr)])), badge);
}

function ksCurve(row) {
  const ks = row.validation?.metrics?.ks_curve;
  const points = (ks?.points || []).filter(p => probability(p?.pop_rate) && probability(p?.cum_bad_rate) && probability(p?.cum_good_rate));
  if (points.length < 2) return "";
  const x = v => 64 + v * 392, y = v => 200 - v * 172;
  let marks = "";
  for (const tick of [0, .25, .5, .75, 1]) {
    marks += gridY(x(0), x(1), y(tick)) + text(56, y(tick) + 4, pctTick(tick, .25), 'text-anchor="end"');
    marks += text(x(tick), 218, pctTick(tick, .25), 'text-anchor="middle"');
  }
  const badPoly = points.map(p => `${x(p.pop_rate)},${y(p.cum_bad_rate)}`).join(" ");
  const goodPoly = points.map(p => `${x(p.pop_rate)},${y(p.cum_good_rate)}`).join(" ");
  marks += `<polyline class="chart-ks-good" points="${goodPoly}"/>`;
  marks += `<polyline class="chart-ks-bad" points="${badPoly}"/>`;
  const peakPop = ks.max_ks_pop_rate;
  const ksVal = ks.max_ks ?? row.validation?.metrics?.ks;
  let peakNote = "两条累计分布曲线的最大垂直间距即为 K-S 值。";
  if (probability(peakPop)) {
    const peakPt = points.reduce((best, cur) => Math.abs(cur.pop_rate - peakPop) < Math.abs(best.pop_rate - peakPop) ? cur : best, points[0]);
    const px = x(peakPt.pop_rate), yb = y(peakPt.cum_bad_rate), yg = y(peakPt.cum_good_rate);
    marks += `<line class="chart-ks-peak" x1="${px}" y1="${yb}" x2="${px}" y2="${yg}"/>`;
    marks += `<circle class="chart-dot-bad" cx="${px}" cy="${yb}" r="4" tabindex="0" data-tip="最大分离样本占比 ${pct(peakPt.pop_rate)} · 累计坏样本 ${pct(peakPt.cum_bad_rate)}" aria-label="KS 峰值"/>`;
    marks += `<circle class="chart-dot-good" cx="${px}" cy="${yg}" r="4" tabindex="0" data-tip="最大分离样本占比 ${pct(peakPt.pop_rate)} · 累计好样本 ${pct(peakPt.cum_good_rate)}" aria-label="KS 谷值"/>`;
    if (probability(ksVal)) {
      const anchor = peakPt.pop_rate > .62 ? 'text-anchor="end"' : 'text-anchor="start"';
      const tx = peakPt.pop_rate > .62 ? px - 8 : px + 8;
      marks += text(tx, (yb + yg) / 2 + 4, `KS ${number(ksVal)}`, `${anchor} class="chart-value-label"`);
    }
    peakNote = `峰值出现在前 ${pct(peakPt.pop_rate)} 样本处（累计捕获坏样本 ${pct(peakPt.cum_bad_rate)}）。`;
  }
  marks += text(64, 16, "累计分布比例") + text(456, 240, "按预测风险从高到低累计样本占比", 'text-anchor="end"');
  const keys = '<div class="model-chart-legend"><span><i class="series-c"></i>累计坏样本占比</span><span><i class="series-b"></i>累计好样本占比</span></div>';
  const badge = probability(ksVal) ? `KS ${number(ksVal)}` : "";
  return panel("ks", "K-S 洛伦兹曲线", peakNote, keys + svg("K-S 曲线", 248, marks),
    values(["累计样本占比", "累计坏样本占比", "累计好样本占比", "差值"], points.map(p => [pct(p.pop_rate), pct(p.cum_bad_rate), pct(p.cum_good_rate), n(Math.abs(p.cum_bad_rate - p.cum_good_rate))])), badge);
}

function decileLift(row) {
  const deciles = (row.validation?.metrics?.deciles || []).filter(d => finite(d?.bad_rate) && finite(d?.sample_count));
  if (!deciles.length) return "";
  const scale = niceTicks(Math.max(.01, ...deciles.map(d => d.bad_rate)) * 1.18, 4, 1), domain = scale.top;
  const x0 = 58, slot = 398 / deciles.length, bw = Math.max(8, Math.min(28, slot * .64));
  const y = v => 200 - v / domain * 172;
  let marks = "";
  for (const tick of scale.ticks) marks += gridY(x0, 456, y(tick)) + text(50, y(tick) + 4, pctTick(tick, scale.step), 'text-anchor="end"');
  const baseRate = row.validation?.metrics?.event_rate;
  if (probability(baseRate) && baseRate <= domain) {
    marks += `<line class="chart-reference" x1="${x0}" y1="${y(baseRate)}" x2="456" y2="${y(baseRate)}"/>`;
    marks += text(454, Math.max(24, y(baseRate) - 5), `基准坏率 ${pct(baseRate)}`, 'text-anchor="end" class="chart-threshold-label"');
  }
  deciles.forEach((d, i) => {
    const h = Math.max(0, d.bad_rate / domain * 172), bx = x0 + i * slot + (slot - bw) / 2;
    const highRisk = finite(d.lift) ? d.lift >= 1.5 : i < 2;
    const cls = (highRisk ? "series-c" : "series-a");
    const tip = `第 ${d.decile} 档（高→低）· 样本 ${d.sample_count} · 坏率 ${pct(d.bad_rate)}${finite(d.lift) ? ` · Lift ${number(d.lift, 2)}x` : ""}${finite(d.cum_bad_capture) ? ` · 累计捕获 ${pct(d.cum_bad_capture)}` : ""}`;
    marks += vBarTop(bx, 200 - h, bw, h, cls, tip, true, ` data-decile-idx="${i}"`);
    marks += text(bx + bw / 2, 218, `D${d.decile}`, 'text-anchor="middle"');
    if (finite(d.lift)) marks += text(bx + bw / 2, Math.max(18, 200 - h - 5), `${number(d.lift, 1)}x`, 'text-anchor="middle" class="chart-value-label"');
  });
  marks += text(58, 16, "实测坏率") + text(456, 240, "按预测风险从高（D1）到低分档", 'text-anchor="end"');
  const topLift = finite(deciles[0]?.lift) ? `Top1 Lift ${number(deciles[0].lift, 2)}x` : "";
  const top2Cap = finite(deciles[1]?.cum_bad_capture) ? `前 20% 捕获 ${pct(deciles[1].cum_bad_capture)} 坏样本，高风险档位坏率显著高于基准线。` : "验证高风险档位坏率是否严格高于基准线（1.0x）。";
  return panel("decile-lift", "十分位排序与 Lift", top2Cap, svg("十分位坏率与 Lift", 248, marks),
    values(["分档", "样本数", "坏样本", "实测坏率", "平均 PD", "累计坏捕获", "Lift"], deciles.map(d => [`D${d.decile}`, raw(d.sample_count), raw(d.bad_count), pct(d.bad_rate), pct(d.mean_pd), pct(d.cum_bad_capture), finite(d.lift) ? number(d.lift, 2) + "x" : "未测量"])), topLift);
}

function modelChartsHtml(row, splitId, { featureLabels = {} } = {}) {
  const validation = row.validation;
  const options = (validation?.partitions || []).filter(split => validation.diagnostics?.[split.id]);
  const split = options.find(item => item.id === splitId) || options[0];
  const diagnostics = split && validation.diagnostics[split.id];
  const assessed = diagnostics ? {...row, validation:{...validation,
    metrics:{...validation.metrics, calibration:diagnostics.calibration}, stability:diagnostics.stability}} : row;
  const controls = options.length > 1 ? `<div class="feature-metric-tabs" role="group" aria-label="校准及稳定性数据分区">${options.map(option=>
    `<button type="button" data-model-diagnostic-split="${esc(option.id)}" class="${option===split?"on":""}" aria-pressed="${option===split}">${esc(option.label)}</button>`).join("")}</div>` : "";
  const secondary = [
    rocCurve(assessed),
    ksCurve(assessed),
    decileLift(assessed),
    assessed.validation?.metrics?.calibration?.length ? calibration(assessed) : "",
    assessed.validation?.stability?.pd_psi?.bins?.length ? distribution(assessed,split) : "",
    Object.keys(assessed.validation?.stability?.feature_psi || {}).length ? featurePsi(assessed,featureLabels) : "",
  ].filter(Boolean);
  const widePerformance = secondary.length > 0 && secondary.length % 2 === 0;
  const allCharts = [performance(row, widePerformance), ...secondary];
  return `<div class="model-chart-board">${controls}<div class="model-chart-grid" data-chart-count="${allCharts.length}">${allCharts.join("")}</div></div>`;
}

  let tooltipEl = null;
  function ensureTooltip() {
    if (typeof document === "undefined" || !document.body) return null;
    if (tooltipEl && document.body.contains(tooltipEl)) return tooltipEl;
    tooltipEl = document.createElement("div");
    tooltipEl.className = "result-chart-tooltip";
    tooltipEl.setAttribute("role", "tooltip");
    tooltipEl.hidden = true;
    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function positionTooltip(tip, x, y) {
    const pad = 12;
    const rect = tip.getBoundingClientRect();
    let left = x + 14;
    let top = y - rect.height - 14;
    if (left + rect.width + pad > window.innerWidth) left = Math.max(pad, x - rect.width - 14);
    if (top < pad) top = Math.min(window.innerHeight - rect.height - pad, y + 18);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function hideTooltip() {
    if (tooltipEl) tooltipEl.hidden = true;
  }

  window.RiskMindResultCharts = {
    init: api => { host = api; },
    render: modelChartsHtml,
    bind: () => {
      hideTooltip();
      document.querySelectorAll(".result-charts [data-tip]").forEach(node => {
        if (!node.querySelector("title")) {
          const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
          title.textContent = node.dataset.tip;
          node.append(title);
        }
        if (node.dataset.tipBound) return;
        node.dataset.tipBound = "1";
        let stashedTitle = null;
        const show = (clientX, clientY) => {
          const tip = ensureTooltip();
          if (!tip || !node.dataset.tip) return;
          const nativeTitle = node.querySelector("title");
          if (nativeTitle) { stashedTitle = nativeTitle; nativeTitle.remove(); }
          tip.textContent = node.dataset.tip;
          tip.hidden = false;
          positionTooltip(tip, clientX, clientY);
        };
        const restore = () => {
          hideTooltip();
          if (stashedTitle && !node.querySelector("title")) { node.append(stashedTitle); stashedTitle = null; }
        };
        node.addEventListener?.("pointerenter", e => show(e.clientX, e.clientY));
        node.addEventListener?.("pointermove", e => { if (tooltipEl && !tooltipEl.hidden) positionTooltip(tooltipEl, e.clientX, e.clientY); });
        node.addEventListener?.("pointerleave", restore);
        node.addEventListener?.("focus", () => {
          const box = node.getBoundingClientRect?.();
          if (box) show(box.left + box.width / 2, box.top);
        });
        node.addEventListener?.("blur", restore);
      });
    },
  };
})();
