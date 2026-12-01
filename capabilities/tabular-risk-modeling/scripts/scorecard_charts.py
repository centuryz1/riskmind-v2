"""Render publication-grade senior risk review and diagnostic figures."""
from __future__ import annotations

from hashlib import sha256
from io import BytesIO
import math

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from matplotlib import font_manager, ticker
from matplotlib.lines import Line2D
from matplotlib.patches import Patch
from sklearn.metrics import roc_curve

import shared

INK = "#14212B"
SLATE = "#4A5D6A"
MUTED = "#7E8F9B"
NAVY = "#1B4965"
TEAL = "#2A7B6F"
CRIMSON = "#C2513B"
OCHRE = "#C88A2E"
SPINE = "#9FB0BA"
GRID = "#E8EEF1"
PAPER = "#FFFFFF"
CALLOUT_BG = "#F8FAFB"
CALLOUT_EDGE = "#D5DFE5"
FONT_CANDIDATES = (
    "Microsoft YaHei",
    "PingFang SC",
    "Noto Sans CJK SC",
    "Source Han Sans SC",
    "HarmonyOS Sans SC",
    "SimHei",
    "WenQuanYi Zen Hei",
)


def read_predictions(file, expected_sha):
    raw = file.read_bytes()
    if sha256(raw).hexdigest() != expected_sha:
        raise ValueError("逐笔预测的 SHA256 与回执不一致")
    frame = pd.read_csv(BytesIO(raw), usecols=["actual_label", "bad_probability", "score"])
    if set(frame["actual_label"]) != {0, 1} or not np.isfinite(frame.to_numpy(dtype=float)).all():
        raise ValueError("绘图需要完整的二元标签、预测概率及分数")
    return frame


def _font():
    fonts = {font.name for font in font_manager.fontManager.ttflist}
    chosen = next((name for name in FONT_CANDIDATES if name in fonts), None)
    plt.rcParams["font.sans-serif"] = [*FONT_CANDIDATES, "DejaVu Sans"]
    plt.rcParams["axes.unicode_minus"] = False
    return chosen


def _style_axis(ax, *, grid_axis="y"):
    ax.set_facecolor(PAPER)
    ax.set_axisbelow(True)
    if grid_axis:
        ax.grid(True, axis=grid_axis, color=GRID, linestyle=(0, (3, 3)), linewidth=0.7)
    else:
        ax.grid(False)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    for side in ("left", "bottom"):
        ax.spines[side].set_visible(True)
        ax.spines[side].set_color(SPINE)
        ax.spines[side].set_linewidth(0.8)
    ax.tick_params(direction="out", length=3.5, width=0.75, labelsize=9, colors=SLATE, pad=4)
    ax.yaxis.set_major_locator(ticker.MaxNLocator(5))
    return ax


def _panel(title, subtitle, *, figsize=(7.4, 7.0), nrows=2, height_ratios=None):
    font = _font()
    family = font or "DejaVu Sans"
    gridspec_kw = {"height_ratios": height_ratios} if height_ratios else None
    fig, axes = plt.subplots(nrows, 1, figsize=figsize, layout="constrained", gridspec_kw=gridspec_kw)
    fig.set_facecolor(PAPER)
    top_rect = 0.915 if nrows > 1 else 0.87
    fig.get_layout_engine().set(rect=(0, 0, 1, top_rect), w_pad=0.16, h_pad=0.14, hspace=0.18)
    fig.suptitle(
        title[bool(font)],
        fontsize=14,
        color=INK,
        weight="bold",
        fontfamily=family,
        x=0.04,
        y=0.985,
        ha="left",
    )
    fig.text(
        0.04,
        0.938 if nrows > 1 else 0.915,
        subtitle[bool(font)],
        fontsize=9.5,
        color=MUTED,
        fontfamily=family,
        ha="left",
        va="top",
    )
    ax_list = list(np.atleast_1d(axes))
    for ax in ax_list:
        _style_axis(ax)
    return fig, (ax_list[0] if nrows == 1 else ax_list), font


def _label(ax, font, letter, title, xlabel="", ylabel="", percent="y"):
    family = font or "DejaVu Sans"
    prefix = f"{letter}   " if letter else ""
    ax.set_title(
        f"{prefix}{title}",
        loc="left",
        color=INK,
        fontsize=11.5,
        weight="semibold",
        fontfamily=family,
        pad=9,
    )
    if xlabel:
        ax.set_xlabel(xlabel, color=SLATE, fontsize=9.5, fontfamily=family, labelpad=5)
    if ylabel:
        ax.set_ylabel(ylabel, color=SLATE, fontsize=9.5, fontfamily=family, labelpad=5)
    if "x" in percent:
        ax.xaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))
    if "y" in percent:
        ax.yaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))


def _legend(ax, font, loc="best"):
    family = font or "DejaVu Sans"
    ax.legend(
        loc=loc,
        frameon=True,
        facecolor=PAPER,
        framealpha=0.92,
        edgecolor="#E2E8EC",
        labelcolor=INK,
        prop={"family": family, "size": 8.8},
    )


def _psi_status(psi_value: float) -> tuple[str, str, str]:
    if psi_value < 0.10:
        return "分布稳定", "Stable", TEAL
    if psi_value < 0.25:
        return "轻微漂移", "Mild shift", OCHRE
    return "显著漂移", "Significant shift", CRIMSON


def _wilson_ci(bads: int | float, total: int | float, z: float = 1.96) -> tuple[float, float]:
    n = float(total)
    if n <= 0:
        return 0.0, 0.0
    p = max(0.0, min(1.0, float(bads) / n))
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + (z * z) / (4.0 * n)) / n)) / denom
    return max(0.0, center - half), min(1.0, center + half)


def compute_cutoff_table(
    frame: pd.DataFrame,
    approval_rates=(0.50, 0.60, 0.70, 0.75, 0.80, 0.85, 0.90, 0.95, 1.00),
) -> list[dict]:
    """Compute approval-rate cutoff strategy metrics sorted from highest score (lowest risk)."""
    if len(frame) == 0:
        return []
    ordered = frame.sort_values(["score", "bad_probability"], ascending=[False, True]).reset_index(drop=True)
    y = ordered["actual_label"].to_numpy(dtype=np.float64)
    scores = ordered["score"].to_numpy(dtype=np.float64)
    n = len(ordered)
    total_bads = float(np.sum(y))
    overall_bad_rate = float(total_bads / n)
    cum_bads = np.cumsum(y)

    rows = []
    for rate in approval_rates:
        r = max(0.01, min(1.0, float(rate)))
        k = max(1, min(n, int(math.ceil(n * r))))
        app_bads = float(cum_bads[k - 1])
        app_rate = float(app_bads / k)
        rej_count = n - k
        rej_bads = total_bads - app_bads
        rej_rate = float(rej_bads / rej_count) if rej_count > 0 else 0.0
        capture = float(rej_bads / total_bads) if total_bads > 0 else 0.0
        reduction = float((overall_bad_rate - app_rate) / overall_bad_rate) if overall_bad_rate > 0 else 0.0
        rows.append({
            "approval_rate": float(k / n),
            "target_approval_rate": r,
            "reject_rate": float(1.0 - k / n),
            "cutoff_score": float(scores[k - 1]),
            "approved_count": k,
            "approved_bad_count": int(app_bads),
            "approved_bad_rate": app_rate,
            "rejected_count": rej_count,
            "rejected_bad_rate": rej_rate,
            "bad_capture_rate": capture,
            "bad_rate_reduction": reduction,
        })
    return rows


def _ks_curve_arrays(frame: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray, int]:
    fpr, tpr, _ = roc_curve(frame["actual_label"], frame["bad_probability"], drop_intermediate=False)
    bad_rate = float(frame["actual_label"].mean())
    population = tpr * bad_rate + fpr * (1.0 - bad_rate)
    peak = int(np.argmax(tpr - fpr))
    return population, tpr, fpr, peak


def caption_discrimination(
    split_cn: str,
    frame: pd.DataFrame,
    metrics: dict,
    window: str = "",
    *,
    reference_metrics: dict | None = None,
    reference_label: str = "开发验证",
) -> str:
    n_obs = len(frame)
    bads = int(frame["actual_label"].sum())
    bad_rate = float(frame["actual_label"].mean())
    auc = float(metrics["auc"])
    ks = float(metrics["ks"])
    pop, tpr, _, peak = _ks_curve_arrays(frame)
    peak_pop, peak_tpr = float(pop[peak]), float(tpr[peak])
    win = f"（{window}）" if window else ""
    base = (
        f"{split_cn}{win}共 {n_obs:,} 笔样本（坏样本 {bads:,} 笔，占比 {bad_rate:.1%}）；"
        f"AUC = {auc:.3f}、KS = {ks:.3f}，前 {peak_pop:.0%} 高风险样本累计捕获 {peak_tpr:.0%} 坏样本。"
    )
    if reference_metrics is not None:
        d_auc = auc - float(reference_metrics["auc"])
        d_ks = ks - float(reference_metrics["ks"])
        return base + f" 相对{reference_label}：ΔAUC = {d_auc:+.3f}、ΔKS = {d_ks:+.3f}。"
    return base


def caption_score_profile(split_cn: str, frame: pd.DataFrame, bands=None) -> str:
    split_cn = split_cn.rstrip() + " "
    if bands is None:
        bands = shared.score_bands(frame["actual_label"], frame["bad_probability"], frame["score"])
    overall = float(frame["actual_label"].mean())
    table = compute_cutoff_table(frame, approval_rates=(0.85,))
    bench = table[0] if table else None
    if bands and bench:
        low_band, high_band = bands[0], bands[-1]
        return (
            f"{split_cn}整体坏率 {overall:.1%}，最低分档（{low_band['low']:.0f}–{low_band['high']:.0f}）坏率 {low_band['bad_rate']:.1%} "
            f"vs 最高分档 {high_band['bad_rate']:.1%}；若按 85% 通过率截断（≥{bench['cutoff_score']:.0f} 分），"
            f"通过客群坏率降至 {bench['approved_bad_rate']:.1%}（拦截 {bench['bad_capture_rate']:.0%} 坏样本）。"
        )
    if bands:
        return f"{split_cn}整体坏率 {overall:.1%}，最低分档坏率 {bands[0]['bad_rate']:.1%}，最高分档坏率 {bands[-1]['bad_rate']:.1%}。"
    return f"{split_cn}整体坏率 {overall:.1%}。"


def caption_feature_diagnostics(details: dict) -> str:
    feats = sorted(details.get("features") or [], key=lambda x: float(x.get("iv", 0.0)), reverse=True)
    if not feats:
        return "暂无入模特征明细可用于白盒诊断。"
    top = feats[0]
    high_iv = [f["feature"] for f in feats if float(f.get("iv", 0.0)) > 0.50]
    warn_vif = [f["feature"] for f in feats if f.get("vif") is not None and float(f["vif"]) > 5.0]
    alerts = []
    if high_iv:
        alerts.append(f"关注高 IV 变量 {', '.join(high_iv[:2])}（>0.50 需核查泄漏）")
    if warn_vif:
        alerts.append(f"共线性偏高 {', '.join(warn_vif[:2])}")
    tail = "；" + "，".join(alerts) if alerts else "；全部特征单调性与共线性健康。"
    return f"共入模 {len(feats)} 个特征，主导特征 {top['feature']}（IV = {float(top.get('iv', 0.0)):.3f}）{tail}"


def caption_stability(development: pd.DataFrame, oot: pd.DataFrame, psi: dict, *, csi_rows=None) -> str:
    psi_val = float(psi["psi"])
    status_cn, _, _ = _psi_status(psi_val)
    dev_mean = float(development["score"].mean())
    oot_mean = float(oot["score"].mean())
    msg = (
        f"跨期对比开发验证（{len(development):,} 笔，均值 {dev_mean:.0f}）与独立 OOT（{len(oot):,} 笔，均值 {oot_mean:.0f}），"
        f"总分 PSI = {psi_val:.4f}（{status_cn}）。"
    )
    valid_csi = [r for r in (csi_rows or []) if r.get("csi") is not None]
    if valid_csi:
        top = max(valid_csi, key=lambda r: float(r["csi"]))
        msg += f" 底层特征最大漂移：{top['feature']} CSI = {float(top['csi']):.4f}。"
    return msg


def caption_ceiling_waterfall(ceiling_result: dict) -> str:
    models = ceiling_result.get("models") or {}
    d2 = float(models.get("HGB_d2_Raw", {}).get("auc", 0.0))
    sp = float(models.get("LR_Sparse", {}).get("auc", 0.0))
    sel = float(ceiling_result.get("selection_loss_gap", 0.0))
    inter = float(ceiling_result.get("interaction_and_bin_gap", 0.0))
    action_map = {
        "fix_selection_loss": "建议优先修复稀疏筛选损失",
        "explore_interactions_or_tree": "建议补充业务交叉衍生或评估树模型",
        "stop_ceiling_reached": "当前特征空间已逼近线性天花板，可收口止损",
        "incremental_feature_engineering": "建议围绕主轴做增量特征工程",
    }
    advice = action_map.get(ceiling_result.get("recommended_action", ""), "继续受控对照验证")
    return f"HGB_d2 上限 AUC = {d2:.4f} vs 稀疏评分卡 AUC = {sp:.4f}（总差距 {d2 - sp:+.4f}，交互/分箱 {inter:+.4f}，筛选损失 {sel:+.4f}）；{advice}。"


def caption_experiment_forest(runs: list[dict], primary_metric: str = "oof_auc") -> str:
    entries = _extract_forest_entries(runs, primary_metric)[-12:]
    if not entries:
        return "暂无包含相对父节点增量的受控实验记录。"
    comparisons = [e for e in entries if not e["is_anchor"]]
    anchor_count = len(entries) - len(comparisons)
    if not comparisons:
        return f"仅展示 {anchor_count} 个基准锚点（Δ {primary_metric} = 0），暂无受控对照增量。"
    sig_pos = [e for e in comparisons if e["significant"] and e["delta"] > 0]
    sig_neg = [e for e in comparisons if e["significant"] and e["delta"] < 0]
    anchor_note = f"，另含 {anchor_count} 个零增量基准锚点" if anchor_count else ""
    message = (
        f"共展示 {len(comparisons)} 项受控实验相对父节点的 {primary_metric} 变化{anchor_note}，"
        f"其中 {len(sig_pos) + len(sig_neg)} 项 95% CI 不跨零（显著上升 {len(sig_pos)} 项、显著下降 {len(sig_neg)} 项）。"
    )
    best = max(comparisons, key=lambda e: e["delta"])
    if best["delta"] > 0:
        message += f" 最大正向变化来自 {best['id']}（{best['delta']:+.4f}）"
        message += "。" if best["significant"] else "，CI 跨零，尚未证实正向增益。"
    else:
        message += " 未观察到正向增益。"
        worst = min(comparisons, key=lambda e: e["delta"])
        if worst["delta"] < 0:
            message += f" 最大下降来自 {worst['id']}（{worst['delta']:+.4f}）。"
    return message


def discrimination(
    split,
    frame,
    metrics,
    window="",
    *,
    reference_frame=None,
    reference_metrics=None,
    reference_label="开发验证",
):
    n_obs = len(frame)
    bads = int(frame["actual_label"].sum())
    bad_rate = float(frame["actual_label"].mean())
    win_cn = f"  ·  {window}" if window else ""
    win_en = f"  ·  {window}" if window else ""
    has_ref = reference_frame is not None and reference_metrics is not None
    title_pair = (
        (f"{split[0]} vs Dev · Discrimination", f"{split[1]} vs {reference_label} · 区分度对照")
        if has_ref
        else (f"{split[0]} · Discrimination", f"{split[1]} · 模型区分度")
    )
    sub_pair = (
        (
            f"Dev n = {len(reference_frame):,} vs {split[0]} n = {n_obs:,} ({bad_rate:.1%} bad){win_en}",
            f"{reference_label} n = {len(reference_frame):,} vs {split[1]} n = {n_obs:,}（坏率 {bad_rate:.1%}）{win_cn}",
        )
        if has_ref
        else (
            f"n = {n_obs:,} observations  ·  {bads:,} bads ({bad_rate:.1%}){win_en}",
            f"n = {n_obs:,} 笔样本  ·  坏样本 {bads:,} 笔（{bad_rate:.1%}）{win_cn}",
        )
    )
    fig, (roc, ks), font = _panel(title_pair, sub_pair)
    family = font or "DejaVu Sans"

    fpr, tpr, _ = roc_curve(frame["actual_label"], frame["bad_probability"], drop_intermediate=False)
    auc = float(metrics["auc"])
    ks_val = float(metrics["ks"])
    gini = 2.0 * auc - 1.0

    # Panel (a): ROC (single or Dev vs OOT overlay)
    roc.plot([0, 1], [0, 1], color="#94A3B8", ls=(0, (4, 4)), lw=1.1)
    if has_ref:
        ref_fpr, ref_tpr, _ = roc_curve(reference_frame["actual_label"], reference_frame["bad_probability"], drop_intermediate=False)
        ref_auc = float(reference_metrics["auc"])
        ref_ks = float(reference_metrics["ks"])
        roc.plot(ref_fpr, ref_tpr, color=NAVY, lw=1.9, ls="--", alpha=0.88, label=f"{reference_label} ({ref_auc:.3f})" if font else f"Dev ({ref_auc:.3f})")
        roc.fill_between(fpr, fpr, tpr, where=tpr >= fpr, color=TEAL, alpha=0.09)
        roc.plot(fpr, tpr, color=TEAL, lw=2.2, label=f"{split[1]} ({auc:.3f})" if font else f"OOT ({auc:.3f})")
        kpi_box = (
            f"{reference_label}  AUC {ref_auc:.3f}\n"
            f"{split[1]}  AUC {auc:.3f} ({auc - ref_auc:+.3f})\n"
            f"Gini = {gini:.3f}"
            if font
            else f"Dev AUC {ref_auc:.3f}\nOOT AUC {auc:.3f} ({auc - ref_auc:+.3f})\nGini = {gini:.3f}"
        )
    else:
        roc.fill_between(fpr, fpr, tpr, where=tpr >= fpr, color=NAVY, alpha=0.09)
        roc.plot(fpr, tpr, color=NAVY, lw=2.1, label="ROC 曲线" if font else "ROC curve")
        kpi_box = f"AUC = {auc:.3f}\nGini = {gini:.3f}"

    roc.text(
        0.58,
        0.535,
        "随机基线 (0.50)" if font else "Random (0.50)",
        fontsize=8.2,
        color=MUTED,
        fontfamily=family,
        rotation=20,
        ha="left",
        va="bottom",
        bbox=dict(boxstyle="round,pad=0.1", facecolor=PAPER, edgecolor="none", alpha=0.75),
    )
    roc.text(
        0.96,
        0.07,
        kpi_box,
        ha="right",
        va="bottom",
        fontsize=8.8,
        weight="semibold",
        color=INK,
        fontfamily=family,
        bbox=dict(boxstyle="round,pad=0.45", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
    )
    _label(
        roc,
        font,
        "a",
        "ROC 曲线对照" if (has_ref and font) else ("ROC 曲线" if font else "ROC curve"),
        xlabel="假正率 FPR（累计好样本占比）" if font else "False positive rate",
        ylabel="真正率 TPR" if font else "True positive rate",
        percent="xy",
    )
    _legend(roc, font, loc="upper left")

    # Panel (b): K-S curve (with Dev reference comparison if present)
    population, tpr_ks, fpr_ks, peak = _ks_curve_arrays(frame)
    px = float(population[peak])
    y_bad = float(tpr_ks[peak])
    y_good = float(fpr_ks[peak])
    ks.fill_between(population, fpr_ks, tpr_ks, color=TEAL, alpha=0.08)
    ks.plot(population, tpr_ks, color=CRIMSON, lw=2.0, label="累计坏样本" if font else "Cumulative bads")
    ks.plot(population, fpr_ks, color=NAVY, lw=1.85, label="累计好样本" if font else "Cumulative goods")
    ks.vlines(px, y_good, y_bad, color=INK, linestyles="dashed", lw=1.25, zorder=3)
    ks.scatter([px, px], [y_good, y_bad], color=[NAVY, CRIMSON], edgecolors=PAPER, linewidths=1.2, s=42, zorder=4)

    y_mid = 0.5 * (y_good + y_bad)
    place_right = px <= 0.54
    tx = min(0.96, px + 0.08) if place_right else max(0.04, px - 0.08)
    ty = min(0.84, max(0.24, y_mid - 0.02))
    if has_ref:
        ref_ks = float(reference_metrics["ks"])
        callout_text = (
            f"{split[1]} KS = {ks_val:.3f}（Δ {ks_val - ref_ks:+.3f}）\n"
            f"{reference_label} KS = {ref_ks:.3f} · 前 {px:.0%} 捕获 {y_bad:.0%} 坏样本"
            if font
            else f"OOT KS = {ks_val:.3f} (Δ {ks_val - ref_ks:+.3f})\nDev KS = {ref_ks:.3f} · Top {px:.0%} captures {y_bad:.0%}"
        )
    else:
        callout_text = (
            f"KS = {ks_val:.3f}\n前 {px:.0%} 高风险捕获 {y_bad:.0%} 坏样本"
            if font
            else f"KS = {ks_val:.3f}\nTop {px:.0%} captures {y_bad:.0%} bads"
        )
    ks.annotate(
        callout_text,
        xy=(px, y_mid),
        xytext=(tx, ty),
        ha="left" if place_right else "right",
        va="center",
        fontsize=8.5,
        color=INK,
        fontfamily=family,
        bbox=dict(boxstyle="round,pad=0.4", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
        arrowprops=dict(arrowstyle="-", color=SPINE, lw=0.9, shrinkA=2, shrinkB=2),
    )
    _label(
        ks,
        font,
        "b",
        f"K-S 区分度曲线（峰值 {ks_val:.3f}）" if font else f"K-S separation curve (peak {ks_val:.3f})",
        xlabel="按预测风险从高到低累计样本占比" if font else "Cumulative population, highest risk first",
        ylabel="累计捕获占比" if font else "Cumulative share",
        percent="xy",
    )
    _legend(ks, font, loc="lower right" if px < 0.30 else "upper left")
    for ax in (roc, ks):
        ax.set(xlim=(0, 1), ylim=(0, 1.04))
    return fig


def _distribution(ax, series, colors):
    edges = np.histogram_bin_edges(np.concatenate([scores for scores, _ in series]), bins=18)
    max_frac = 0.0
    for (scores, label), color in zip(series, colors):
        counts, _ = np.histogram(scores, bins=edges)
        fraction = counts / max(1, len(scores))
        max_frac = max(max_frac, float(fraction.max()) if len(fraction) else 0.0)
        ax.stairs(fraction, edges, fill=True, color=color, alpha=0.12, baseline=0)
        ax.stairs(fraction, edges, color=color, lw=1.85, label=label)
    ax.set_ylim(0, max(max_frac * 1.24, 0.06))
    return edges


def score_profile(split, frame, bands=None):
    overall = float(frame["actual_label"].mean())
    fig, (rates, cutoff_ax), font = _panel(
        (f"{split[0]} · Monotonicity & Cut-off", f"{split[1]} · 风险排序与策略收益"),
        (
            f"n = {len(frame):,}  ·  overall bad rate {overall:.1%}  ·  95% Wilson CI & approval strategy",
            f"n = {len(frame):,} 笔样本  ·  整体坏率 {overall:.1%}  ·  分档置信区间与通过率策略测算",
        ),
    )
    family = font or "DejaVu Sans"
    if bands is None:
        bands = shared.score_bands(frame["actual_label"], frame["bad_probability"], frame["score"])

    # Panel (a): Observed bad rate with 95% Wilson CI error bars
    positions = np.arange(len(bands))
    values = [float(band["bad_rate"]) for band in bands]
    ci_lows, ci_highs = [], []
    for band in bands:
        lo, hi = _wilson_ci(band.get("bad_count", 0), band.get("count", 0))
        ci_lows.append(max(0.0, float(band["bad_rate"]) - lo))
        ci_highs.append(max(0.0, hi - float(band["bad_rate"])))
    colors = [CRIMSON if v >= overall else TEAL for v in values]
    rates.bar(positions, values, color=colors, width=0.58, edgecolor=PAPER, linewidth=0.5, zorder=3)
    if len(positions):
        rates.errorbar(
            positions,
            values,
            yerr=[ci_lows, ci_highs],
            fmt="none",
            ecolor=SLATE,
            elinewidth=0.95,
            capsize=2.6,
            alpha=0.82,
            zorder=4,
        )
    rates.axhline(overall, color="#64748B", ls=(0, (4, 3)), lw=1.15, zorder=2)

    upper_tops = [v + h for v, h in zip(values, ci_highs)]
    top_rate = max(max(upper_tops, default=0.05) * 1.24, overall * 1.45, 0.10)
    y_cap = min(1.06, top_rate)
    rates.set_ylim(0, y_cap)
    for pos, val, hi_err in zip(positions, values, ci_highs):
        label_y = min(y_cap * 0.94, val + hi_err + y_cap * 0.018)
        rates.text(
            pos,
            label_y,
            f"{val:.1%}",
            ha="center",
            va="bottom",
            fontsize=8.0,
            color=INK if val > 0 else MUTED,
            fontfamily=family,
            zorder=5,
            bbox=dict(boxstyle="round,pad=0.1", facecolor=PAPER, edgecolor="none", alpha=0.88),
        )
    legend_handles = [
        Patch(facecolor=CRIMSON, edgecolor=PAPER, label="高于整体坏率 (95% CI)" if font else "Above overall (95% CI)"),
        Patch(facecolor=TEAL, edgecolor=PAPER, label="低于整体坏率 (95% CI)" if font else "Below overall (95% CI)"),
        Line2D([0], [0], color="#64748B", ls=(0, (4, 3)), lw=1.2, label=f"{'整体坏率' if font else 'Overall'} {overall:.1%}"),
    ]
    rates.set_xticks(positions, [f"{band['low']:.0f}–{band['high']:.0f}" for band in bands], rotation=22, ha="right", fontfamily=family)
    _label(
        rates,
        font,
        "a",
        "各评分区间实测坏率（95% Wilson CI）" if font else "Observed bad rate by score band (95% Wilson CI)",
        ylabel="实测坏率" if font else "Observed bad rate",
    )
    rates.legend(
        handles=legend_handles,
        loc="upper right",
        frameon=True,
        facecolor=PAPER,
        framealpha=0.92,
        edgecolor="#E2E8EC",
        labelcolor=INK,
        prop={"family": family, "size": 8.4},
    )

    # Panel (b): Business Cut-off Curve (Approval Rate vs Approved Bad Rate & Bad Capture)
    grid_rates = np.linspace(0.50, 1.00, 26)
    curve = compute_cutoff_table(frame, approval_rates=grid_rates)
    app_x = [row["approval_rate"] for row in curve]
    app_bad = [row["approved_bad_rate"] for row in curve]
    cap_y = [row["bad_capture_rate"] for row in curve]

    l1, = cutoff_ax.plot(app_x, app_bad, color=NAVY, lw=2.2, label="通过客群坏率（左轴）" if font else "Approved bad rate (left)")
    cutoff_ax.fill_between(app_x, 0, app_bad, color=NAVY, alpha=0.07)
    cutoff_ax.axhline(overall, color=MUTED, ls=(0, (3, 3)), lw=1.05)
    cutoff_ax.set_xlim(0.49, 1.01)
    cutoff_ax.set_ylim(0, max(max(app_bad, default=overall) * 1.48, overall * 1.55, 0.06))
    cutoff_ax.xaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))
    cutoff_ax.yaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=1))

    cap_ax = cutoff_ax.twinx()
    cap_ax.spines["top"].set_visible(False)
    cap_ax.spines["left"].set_visible(False)
    cap_ax.spines["bottom"].set_visible(False)
    cap_ax.spines["right"].set_color(SPINE)
    cap_ax.spines["right"].set_linewidth(0.8)
    cap_ax.tick_params(direction="out", length=3.5, width=0.75, labelsize=9, colors=CRIMSON, pad=4)
    cap_ax.yaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))
    cap_ax.set_ylim(0, 1.04)
    l2, = cap_ax.plot(app_x, cap_y, color=CRIMSON, lw=1.8, ls="--", label="坏账拦截率（右轴）" if font else "Bad capture rate (right)")
    cap_ax.set_ylabel("拒绝客群坏账捕获率" if font else "Bad capture rate", color=CRIMSON, fontsize=9.2, fontfamily=family, labelpad=6)

    bench = compute_cutoff_table(frame, approval_rates=(0.85,))[0]
    bx, by = bench["approval_rate"], bench["approved_bad_rate"]
    cutoff_ax.scatter([bx], [by], color=NAVY, edgecolors=PAPER, linewidths=1.3, s=46, zorder=5)
    cutoff_ax.vlines(bx, 0, by, color=NAVY, ls=":", lw=1.0, alpha=0.75)
    y_top_left = cutoff_ax.get_ylim()[1]
    callout = (
        f"85% 通过率（≥ {bench['cutoff_score']:.0f} 分）\n"
        f"坏率 {overall:.1%} → {by:.1%}（拦截 {bench['bad_capture_rate']:.0%} 坏样本）"
        if font
        else f"85% approval (≥ {bench['cutoff_score']:.0f})\nBad rate {overall:.1%} → {by:.1%} (captures {bench['bad_capture_rate']:.0%})"
    )
    cutoff_ax.annotate(
        callout,
        xy=(bx, by),
        xytext=(min(0.98, bx + 0.04), y_top_left * 0.94),
        ha="right",
        va="top",
        fontsize=8.2,
        color=INK,
        fontfamily=family,
        bbox=dict(boxstyle="round,pad=0.38", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
        arrowprops=dict(arrowstyle="-", color=SPINE, lw=0.9, shrinkA=2, shrinkB=4),
    )

    _label(
        cutoff_ax,
        font,
        "b",
        "通过率 vs 坏率策略收益曲线（Cut-off）" if font else "Approval rate vs bad rate cut-off curve",
        xlabel="策略通过率（按评分从高到低放行）" if font else "Approval rate (highest scores first)",
        ylabel="通过客群实测坏率" if font else "Approved bad rate",
        percent="",
    )
    cutoff_ax.legend(
        handles=[l1, l2],
        loc="lower left",
        frameon=True,
        facecolor=PAPER,
        framealpha=0.92,
        edgecolor="#E2E8EC",
        labelcolor=INK,
        prop={"family": family, "size": 8.5},
    )
    return fig


def _is_monotonic_rates(rates: list[float]) -> bool:
    if len(rates) <= 2:
        return True
    diffs = [rates[i + 1] - rates[i] for i in range(len(rates) - 1)]
    non_dec = all(d >= -1e-6 for d in diffs)
    non_inc = all(d <= 1e-6 for d in diffs)
    return non_dec or non_inc


def _compact_bin_label(raw_bin: str, idx: int) -> str:
    s = str(raw_bin or f"B{idx + 1}").strip()
    if s.startswith("value:"):
        s = s[6:]
    if s == "(-inf, +inf)":
        return "ALL"
    s = s.replace("(-inf, ", "<").replace(", +inf)", "+").replace(")", "").replace("[", "")
    if "," in s and not s.startswith("<"):
        parts = [p.strip() for p in s.split(",", 1)]
        s = f"{parts[0]}–{parts[1]}"
    return s if len(s) <= 8 else f"B{idx + 1}"


def feature_diagnostics(details: dict, *, top_n: int = 8, top_woe: int = 4):
    """Render white-box feature IV/coef/VIF audit and top-feature bin monotonicity small multiples."""
    font = _font()
    family = font or "DejaVu Sans"
    feats = sorted(details.get("features") or [], key=lambda x: float(x.get("iv", 0.0)), reverse=True)
    shown = feats[:top_n]
    woe_feats = [f for f in feats if f.get("bins")][:top_woe]

    fig = plt.figure(figsize=(7.4, 8.6), layout="constrained")
    fig.set_facecolor(PAPER)
    fig.get_layout_engine().set(rect=(0, 0, 1, 0.92), w_pad=0.16, h_pad=0.14, hspace=0.18)
    fig.suptitle(
        "评分卡白盒解释 · 特征贡献与分箱单调性" if font else "Scorecard White-Box Feature Diagnostics",
        fontsize=14,
        color=INK,
        weight="bold",
        fontfamily=family,
        x=0.04,
        y=0.985,
        ha="left",
    )
    fig.text(
        0.04,
        0.945,
        f"共 {len(feats)} 个入模特征 · 基础分 {float(details.get('base_points', 600.0)):.1f} · 核查高 IV 预警 (>0.50) 与分箱趋势"
        if font
        else f"{len(feats)} selected features · base points {float(details.get('base_points', 600.0)):.1f}",
        fontsize=9.5,
        color=MUTED,
        fontfamily=family,
        ha="left",
        va="top",
    )

    gs = fig.add_gridspec(2, 1, height_ratios=[1.0, 1.45])
    ax_iv = _style_axis(fig.add_subplot(gs[0]), grid_axis="x")

    if shown:
        names = [f["feature"] for f in reversed(shown)]
        ivs = [float(f.get("iv", 0.0)) for f in reversed(shown)]
        bar_colors = [OCHRE if iv > 0.50 else (MUTED if iv < 0.02 else NAVY) for iv in ivs]
        y_pos = np.arange(len(shown))
        ax_iv.barh(y_pos, ivs, height=0.58, color=bar_colors, edgecolor=PAPER, linewidth=0.4, zorder=3)
        max_iv = max(max(ivs, default=0.2), 0.12)
        ax_iv.set_xlim(0, max_iv * 1.52)
        if max_iv >= 0.45:
            ax_iv.axvline(0.50, color=OCHRE, ls=(0, (3, 3)), lw=1.0, zorder=2)
            ax_iv.text(0.51, -0.35, "0.50 警惕线" if font else "0.50 check", color=OCHRE, fontsize=7.8, ha="left", va="bottom", fontfamily=family)
        for yp, f_item in zip(y_pos, reversed(shown)):
            iv_v = float(f_item.get("iv", 0.0))
            coef_v = float(f_item.get("coef", 0.0))
            vif_v = f_item.get("vif")
            vif_txt = f"VIF {vif_v:.1f}" if vif_v is not None else "VIF -"
            flag = " [高IV]" if iv_v > 0.50 else (" [高VIF]" if (vif_v is not None and vif_v > 5.0) else "")
            ax_iv.text(
                iv_v + max_iv * 0.02,
                yp,
                f"IV {iv_v:.3f} | β {coef_v:+.2f} | {vif_txt}{flag}",
                va="center",
                ha="left",
                fontsize=7.9,
                color=OCHRE if flag else SLATE,
                fontfamily=family,
            )
        ax_iv.set_yticks(y_pos, names, fontfamily=family)
        ax_iv.tick_params(axis="y", labelsize=8.6)
    _label(
        ax_iv,
        font,
        "a",
        f"入模特征 IV、回归系数与共线性诊断（前 {len(shown)} 项）" if font else f"Feature IV, coefficient & VIF audit (top {len(shown)})",
        xlabel="Information Value (IV)",
        percent="",
    )

    # Panel (b): Clean single-axis small multiples for top features' bin bad-rate monotonicity
    n_sub = max(1, len(woe_feats))
    ncols = 2 if n_sub > 1 else 1
    nrows = math.ceil(n_sub / ncols)
    sub_gs = gs[1].subgridspec(nrows, ncols, wspace=0.22, hspace=0.44)
    for idx in range(nrows * ncols):
        ax_sub = _style_axis(fig.add_subplot(sub_gs[idx // ncols, idx % ncols]), grid_axis="y")
        if idx >= len(woe_feats):
            ax_sub.set_visible(False)
            continue
        f_item = woe_feats[idx]
        bins = [b for b in (f_item.get("bins") or []) if not b.get("missing") and float(b.get("total", 0)) > 0]
        if not bins:
            bins = [b for b in (f_item.get("bins") or []) if float(b.get("total", 0)) > 0]
        brates = [float(b.get("bad_rate", 0.0)) for b in bins]
        x_b = np.arange(len(bins))
        mono_ok = _is_monotonic_rates(brates)

        y_top = max(max(brates, default=0.08) * 1.38, 0.05)
        ax_sub.fill_between(x_b, 0, brates, color=CRIMSON if not mono_ok else TEAL, alpha=0.09)
        ax_sub.plot(
            x_b,
            brates,
            color=CRIMSON if not mono_ok else TEAL,
            marker="o",
            markersize=4.5,
            lw=1.8,
            zorder=4,
        )
        for xb, br in zip(x_b, brates):
            ax_sub.text(
                xb,
                br + y_top * 0.05,
                f"{br:.1%}",
                ha="center",
                va="bottom",
                fontsize=7.6,
                color=INK,
                fontfamily=family,
            )
        ax_sub.set_ylim(0, y_top)
        ax_sub.set_xlim(-0.35, max(0.35, len(bins) - 0.65))
        ax_sub.yaxis.set_major_locator(ticker.MaxNLocator(3))
        ax_sub.yaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))
        ax_sub.tick_params(labelsize=7.8)

        short_bins = [_compact_bin_label(b.get("bin", ""), i_b) for i_b, b in enumerate(bins)]
        ax_sub.set_xticks(x_b, short_bins, fontfamily=family)
        badge_txt = "[单调]" if mono_ok else "[非单调]"
        badge_col = TEAL if mono_ok else CRIMSON
        prefix = "b   " if idx == 0 else ""
        ax_sub.set_title(
            f"{prefix}{f_item['feature']}  {badge_txt}",
            loc="left",
            fontsize=9.4 if idx == 0 else 9.0,
            weight="semibold",
            color=INK if mono_ok else badge_col,
            fontfamily=family,
            pad=7,
        )
    return fig


def stability(development, oot, psi, *, csi_rows=None):
    psi_val = float(psi["psi"])
    status_cn, status_en, status_color = _psi_status(psi_val)
    fig, (distribution, bottom_ax), font = _panel(
        ("Development vs OOT · Stability", "开发验证与 OOT · 跨期稳定性"),
        (
            f"Dev n = {len(development):,} vs OOT n = {len(oot):,}  ·  PSI = {psi_val:.4f} ({status_en})",
            f"开发验证 n = {len(development):,} vs 独立 OOT n = {len(oot):,}  ·  总分 PSI = {psi_val:.4f}（{status_cn}）",
        ),
    )
    family = font or "DejaVu Sans"
    dev_label = "开发验证" if font else "Development"
    oot_label = "独立 OOT" if font else "OOT"

    # Panel (a): Shared score distribution
    _distribution(distribution, [(development["score"], dev_label), (oot["score"], oot_label)], [NAVY, TEAL])
    dev_mean = float(development["score"].mean())
    oot_mean = float(oot["score"].mean())
    distribution.axvline(dev_mean, color=NAVY, ls=(0, (3, 3)), lw=1.0, alpha=0.7)
    distribution.axvline(oot_mean, color=TEAL, ls=(0, (3, 3)), lw=1.0, alpha=0.7)
    distribution.text(
        0.02,
        0.92,
        f"{'开发均值' if font else 'Dev μ'} {dev_mean:.1f}  ·  {'OOT 均值' if font else 'OOT μ'} {oot_mean:.1f}",
        transform=distribution.transAxes,
        ha="left",
        va="top",
        fontsize=8.3,
        color=SLATE,
        fontfamily=family,
    )
    _label(
        distribution,
        font,
        "a",
        "两期评分分布对比" if font else "Score distribution across periods",
        xlabel="评分分值" if font else "Score",
        ylabel="样本占比" if font else "Share",
    )
    _legend(distribution, font, loc="upper right")

    # Panel (b): Feature CSI drift (if available) or Probability bin shift
    valid_csi = [r for r in (csi_rows or []) if r.get("csi") is not None]
    if valid_csi:
        _style_axis(bottom_ax, grid_axis="x")
        shown = sorted(valid_csi, key=lambda r: float(r["csi"]), reverse=True)[:8]
        shown_rev = list(reversed(shown))
        y_pos = np.arange(len(shown_rev))
        vals = [float(r["csi"]) for r in shown_rev]
        cols = [CRIMSON if v >= 0.25 else (OCHRE if v >= 0.10 else TEAL) for v in vals]
        bottom_ax.barh(y_pos, vals, height=0.56, color=cols, edgecolor=PAPER, linewidth=0.4, zorder=3)
        max_c = max(max(vals, default=0.05) * 1.28, 0.13)
        bottom_ax.set_xlim(0, max_c)
        for thresh, col, lbl in ((0.10, OCHRE, "0.10 关注"), (0.25, CRIMSON, "0.25 预警")):
            if thresh <= max_c * 0.96:
                bottom_ax.axvline(thresh, color=col, ls=(0, (3, 3)), lw=1.0, zorder=2)
                bottom_ax.text(thresh, len(shown_rev) - 0.35, lbl if font else f"{thresh:.2f}", color=col, fontsize=7.8, ha="left", va="bottom", fontfamily=family)
        for yp, v in zip(y_pos, vals):
            bottom_ax.text(v + max_c * 0.02, yp, f"{v:.4f}", va="center", ha="left", fontsize=8.1, color=INK, fontfamily=family)
        bottom_ax.set_yticks(y_pos, [r["feature"] for r in shown_rev])
        bottom_ax.tick_params(axis="y", labelsize=8.5)
        _label(
            bottom_ax,
            font,
            "b",
            "入模特征跨期漂移（Feature CSI）" if font else "Feature stability index (CSI)",
            xlabel="CSI（< 0.10 稳定 / ≥ 0.25 显著漂移）" if font else "CSI",
            percent="",
        )
    else:
        psi_bins = psi.get("bins") or []
        positions = np.arange(len(psi_bins))
        exp_rates = [float(item["expected_rate"]) for item in psi_bins]
        act_rates = [float(item["actual_rate"]) for item in psi_bins]
        bottom_ax.bar(positions - 0.18, exp_rates, width=0.36, color=NAVY, label=dev_label, zorder=3)
        bottom_ax.bar(positions + 0.18, act_rates, width=0.36, color=TEAL, label=oot_label, zorder=3)

        max_rate = max(max(exp_rates, default=0.1), max(act_rates, default=0.1))
        bottom_ax.set_ylim(0, max(max_rate * 1.36, 0.12))
        if len(psi_bins):
            diffs = [act - exp for exp, act in zip(exp_rates, act_rates)]
            worst_idx = int(np.argmax([abs(d) for d in diffs]))
            if abs(diffs[worst_idx]) >= 0.015:
                top_bar = max(exp_rates[worst_idx], act_rates[worst_idx])
                bottom_ax.text(
                    positions[worst_idx] + 0.18,
                    top_bar + max_rate * 0.03,
                    f"{diffs[worst_idx]:+.1%}",
                    ha="center",
                    va="bottom",
                    fontsize=8.0,
                    weight="semibold",
                    color=status_color if abs(diffs[worst_idx]) >= 0.03 else SLATE,
                    fontfamily=family,
                )

        badge_text = (
            f"PSI = {psi_val:.4f} · {status_cn}\n(< 0.10 稳定 / ≥ 0.25 预警)"
            if font
            else f"PSI = {psi_val:.4f} · {status_en}\n(< 0.10 stable / ≥ 0.25 alert)"
        )
        bottom_ax.text(
            0.98,
            0.94,
            badge_text,
            transform=bottom_ax.transAxes,
            ha="right",
            va="top",
            fontsize=8.4,
            weight="semibold",
            color=status_color,
            fontfamily=family,
            bbox=dict(boxstyle="round,pad=0.38", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
        )
        bottom_ax.set_xticks(positions, [str(i + 1) for i in positions])
        _label(
            bottom_ax,
            font,
            "b",
            "分箱占比对比与 PSI 诊断" if font else "Probability bin shift & PSI diagnostic",
            xlabel="按开发期预测坏概率从低到高分箱" if font else "Development probability bins, low to high",
            ylabel="分箱占比" if font else "Bin share",
        )
        _legend(bottom_ax, font, loc="upper left")
    return fig


def ceiling_waterfall(ceiling_result: dict):
    """Render 4-stage ceiling decomposition waterfall chart from experiment_engine.decompose_ceiling()."""
    models = ceiling_result.get("models") or {}
    d2 = float(models.get("HGB_d2_Raw", {}).get("auc", 0.5))
    d1 = float(models.get("HGB_d1_WOE5", {}).get("auc", 0.5))
    lr_all = float(models.get("LR_All_WOE5", {}).get("auc", 0.5))
    lr_sp = float(models.get("LR_Sparse", {}).get("auc", 0.5))
    total_gap = d2 - lr_sp
    action_map = {
        "fix_selection_loss": "建议动作：优先修复特征筛选损失",
        "explore_interactions_or_tree": "建议动作：补充业务交互衍生或评估树模型",
        "stop_ceiling_reached": "建议动作：已逼近单源天花板，可收口止损",
        "incremental_feature_engineering": "建议动作：围绕主轴做增量特征工程",
    }
    advice = action_map.get(ceiling_result.get("recommended_action", ""), "继续受控对照验证")

    fig, ax, font = _panel(
        ("Ceiling Decomposition · Model Gap Audit", "上限拆解 · 模型差距归因瀑布图"),
        (
            f"HGB_d2 ({d2:.4f}) vs LR_Sparse ({lr_sp:.4f}) · total gap {total_gap:+.4f}",
            f"HGB_d2 上限 {d2:.4f} vs 稀疏评分卡 {lr_sp:.4f}  ·  总差距 {total_gap:+.4f}",
        ),
        figsize=(7.4, 4.6),
        nrows=1,
    )
    family = font or "DejaVu Sans"
    stages = [
        ("HGB_d2\n原始上限" if font else "HGB_d2\nRaw", d2, None, NAVY),
        ("HGB_d1\nWOE5分箱" if font else "HGB_d1\nWOE5", d1, d1 - d2, SLATE),
        ("LR_All\n全量线性" if font else "LR_All\nWOE5", lr_all, lr_all - d1, SLATE),
        ("LR_Sparse\n稀疏评分卡" if font else "LR_Sparse\nScorecard", lr_sp, lr_sp - lr_all, TEAL),
    ]
    vals = [s[1] for s in stages]
    y_min = max(0.45, min(vals) - 0.04)
    y_max = min(1.02, max(vals) + 0.045)
    ax.set_ylim(y_min, y_max)
    x_pos = np.arange(len(stages))
    for i, (lbl, val, delta, col) in enumerate(stages):
        bar_col = CRIMSON if (delta is not None and delta < -0.004) else col
        ax.bar(x_pos[i], val - y_min, bottom=y_min, width=0.52, color=bar_col, alpha=0.88 if i in (0, 3) else 0.65, zorder=3)
        ax.text(x_pos[i], val + (y_max - y_min) * 0.025, f"{val:.4f}", ha="center", va="bottom", fontsize=9.0, weight="semibold", color=INK, fontfamily=family)
        if delta is not None:
            ax.plot([x_pos[i - 1] + 0.26, x_pos[i] - 0.26], [stages[i - 1][1], val], color=SPINE, ls="--", lw=1.0, zorder=2)
            mid_x = 0.5 * (x_pos[i - 1] + x_pos[i])
            mid_y = 0.5 * (stages[i - 1][1] + val)
            tag_col = CRIMSON if delta < -0.004 else (TEAL if delta > 0 else MUTED)
            ax.text(
                mid_x,
                mid_y,
                f"{delta:+.4f}",
                ha="center",
                va="center",
                fontsize=8.2,
                weight="semibold",
                color=tag_col,
                fontfamily=family,
                bbox=dict(boxstyle="round,pad=0.18", facecolor=PAPER, edgecolor=CALLOUT_EDGE, linewidth=0.7),
                zorder=5,
            )

    ax.set_xticks(x_pos, [s[0] for s in stages], fontfamily=family)
    ax.yaxis.set_major_formatter(ticker.FormatStrFormatter("%.3f"))
    ax.text(
        0.98,
        0.95,
        advice,
        transform=ax.transAxes,
        ha="right",
        va="top",
        fontsize=8.6,
        weight="semibold",
        color=INK,
        fontfamily=family,
        bbox=dict(boxstyle="round,pad=0.4", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
    )
    _label(
        ax,
        font,
        "",
        "四阶段 OOF AUC 拆解（交互/分箱 → 线性 → 筛选）" if font else "4-stage OOF AUC decomposition",
        ylabel="OOF AUC",
        percent="",
    )
    return fig


def _extract_forest_entries(runs: list[dict], primary_metric: str = "oof_auc") -> list[dict]:
    out = []
    for r in runs or []:
        if "delta" in r:
            delta = float(r["delta"])
            ci_lo = float(r.get("ci_low", delta))
            ci_hi = float(r.get("ci_high", delta))
            sig = bool(r.get("significant", ci_lo > 0 or ci_hi < 0))
            out.append({
                "id": str(r.get("id", "")),
                "label": str(r.get("label") or r.get("title") or r.get("id") or "run"),
                "delta": delta,
                "ci_low": ci_lo,
                "ci_high": ci_hi,
                "significant": sig,
                "is_anchor": r.get("kind") == "anchor" or bool(r.get("is_anchor", False)),
            })
            continue
        delta_map = r.get("deltaVsParent") or {}
        if primary_metric not in delta_map and not r.get("bootstrapCi"):
            continue
        ci = r.get("bootstrapCi") or {}
        delta = float(ci.get("delta", delta_map.get(primary_metric, 0.0)))
        ci_lo = float(ci.get("ciLow", ci.get("ci_low", delta)))
        ci_hi = float(ci.get("ciHigh", ci.get("ci_high", delta)))
        sig = bool(ci.get("significant", ci_lo > 0 or ci_hi < 0))
        axis = r.get("changedAxis", "")
        title = str(r.get("title") or r.get("id") or "")
        if len(title) > 20:
            title = title[:19] + "…"
        lbl = f"{r.get('id', '')} · {title}" + (f" [{axis}]" if axis else "")
        out.append({
            "id": str(r.get("id", "")),
            "label": lbl,
            "delta": delta,
            "ci_low": ci_lo,
            "ci_high": ci_hi,
            "significant": sig,
            "is_anchor": r.get("kind") == "anchor" or bool(r.get("is_anchor", False)),
        })
    return out


def experiment_forest(runs: list[dict], primary_metric: str = "oof_auc"):
    """Render controlled experiment delta + 95% Cluster Bootstrap CI forest plot."""
    entries = _extract_forest_entries(runs, primary_metric)
    height = max(3.8, 1.8 + 0.55 * max(1, len(entries)))
    fig, ax, font = _panel(
        ("Controlled Experiments · Forest Plot", "受控实验 · 95% 置信区间森林图"),
        (
            f"Delta vs parent on {primary_metric} (95% Cluster Bootstrap CI)",
            f"相对父节点的 {primary_metric} 变化与 95% 置信区间（CI 跨零表示差异未达显著水平）",
        ),
        figsize=(9.0, height),
        nrows=1,
    )
    _style_axis(ax, grid_axis="x")
    family = font or "DejaVu Sans"
    if not entries:
        ax.text(0.5, 0.5, "暂无包含相对增量的受控实验" if font else "No controlled delta runs yet", transform=ax.transAxes, ha="center", va="center", color=MUTED, fontfamily=family)
        ax.set_yticks([])
        return fig

    shown = list(reversed(entries[-12:]))
    y_pos = np.arange(len(shown))
    ax.axvline(0.0, color=SLATE, ls=(0, (4, 3)), lw=1.15, zorder=2)
    all_x = [e["ci_low"] for e in shown] + [e["ci_high"] for e in shown] + [0.0]
    x_span = max(0.008, max(all_x) - min(all_x))
    ax.set_xlim(min(all_x) - x_span * 0.14, max(all_x) + x_span * 0.14)

    for yp, e in zip(y_pos, shown):
        col = NAVY if e["is_anchor"] else (TEAL if (e["significant"] and e["delta"] > 0) else (CRIMSON if (e["significant"] and e["delta"] < 0) else MUTED))
        ax.plot([e["ci_low"], e["ci_high"]], [yp, yp], color=col, lw=1.8, zorder=3)
        ax.scatter([e["delta"]], [yp], color=col, edgecolors=PAPER, linewidths=1.0, s=46, zorder=4)
        star = " *" if e["significant"] else ""
        annotation = ("基准（Δ = 0）" if font else "Anchor (Δ = 0)") if e["is_anchor"] else f"{e['delta']:+.4f} [{e['ci_low']:+.4f}, {e['ci_high']:+.4f}]{star}"
        ax.text(
            1.03,
            yp,
            annotation,
            transform=ax.get_yaxis_transform(),
            va="center",
            ha="left",
            fontsize=8.0,
            color=INK if e["significant"] else MUTED,
            fontfamily=family,
        )
    ax.set_yticks(y_pos, [e["label"] for e in shown], fontfamily=family)
    ax.tick_params(axis="y", labelsize=8.4)
    _label(
        ax,
        font,
        "",
        f"控制变量实验显著性对照（Δ {primary_metric}）" if font else f"Controlled experiment significance (Δ {primary_metric})",
        xlabel=f"Δ {primary_metric}",
        percent="",
    )
    return fig
