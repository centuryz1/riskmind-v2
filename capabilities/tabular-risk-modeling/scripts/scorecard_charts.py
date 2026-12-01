"""Render publication-grade scorecard diagnostic panels from verified predictions."""
from __future__ import annotations

from hashlib import sha256
from io import BytesIO

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from matplotlib import font_manager, ticker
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
    return next((name for name in FONT_CANDIDATES if name in fonts), None)


def _panel(title, subtitle):
    font = _font()
    family = font or "DejaVu Sans"
    fig, axes = plt.subplots(2, 1, figsize=(7.4, 7.0), layout="constrained")
    fig.set_facecolor(PAPER)
    fig.get_layout_engine().set(rect=(0, 0, 1, 0.915), w_pad=0.16, h_pad=0.14, hspace=0.16)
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
        0.938,
        subtitle[bool(font)],
        fontsize=9.5,
        color=MUTED,
        fontfamily=family,
        ha="left",
        va="top",
    )
    for ax in axes:
        ax.set_facecolor(PAPER)
        ax.set_axisbelow(True)
        ax.grid(True, axis="y", color=GRID, linestyle=(0, (3, 3)), linewidth=0.7)
        ax.spines["top"].set_visible(False)
        ax.spines["right"].set_visible(False)
        for side in ("left", "bottom"):
            ax.spines[side].set_visible(True)
            ax.spines[side].set_color(SPINE)
            ax.spines[side].set_linewidth(0.8)
        ax.tick_params(direction="out", length=3.5, width=0.75, labelsize=9, colors=SLATE, pad=4)
        ax.yaxis.set_major_locator(ticker.MaxNLocator(5))
    return fig, axes, font


def _label(ax, font, letter, title, xlabel="", ylabel="", percent="y"):
    family = font or "DejaVu Sans"
    ax.set_title(
        f"{letter}   {title}",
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


def _ks_peak(frame: pd.DataFrame) -> tuple[float, float, float]:
    fpr, tpr, _ = roc_curve(frame["actual_label"], frame["bad_probability"], drop_intermediate=False)
    bad_rate = float(frame["actual_label"].mean())
    population = tpr * bad_rate + fpr * (1.0 - bad_rate)
    gap = tpr - fpr
    peak = int(np.argmax(gap))
    return float(population[peak]), float(tpr[peak]), float(fpr[peak])


def caption_discrimination(split_cn: str, frame: pd.DataFrame, metrics: dict, window: str = "") -> str:
    n_obs = len(frame)
    bads = int(frame["actual_label"].sum())
    bad_rate = float(frame["actual_label"].mean())
    auc = float(metrics["auc"])
    ks = float(metrics["ks"])
    peak_pop, peak_tpr, _ = _ks_peak(frame)
    win = f"（{window}）" if window else ""
    return (
        f"{split_cn}{win}共 {n_obs:,} 笔样本（坏样本 {bads:,} 笔，占比 {bad_rate:.1%}）；"
        f"AUC = {auc:.3f}、KS = {ks:.3f}，在风险最高的前 {peak_pop:.0%} 样本中累计捕获 {peak_tpr:.0%} 坏样本。"
    )


def caption_score_profile(split_cn: str, frame: pd.DataFrame, bands=None) -> str:
    if bands is None:
        bands = shared.score_bands(frame["actual_label"], frame["bad_probability"], frame["score"])
    overall = float(frame["actual_label"].mean())
    good_mean = float(frame.loc[frame["actual_label"] == 0, "score"].mean())
    bad_mean = float(frame.loc[frame["actual_label"] == 1, "score"].mean())
    if bands:
        low_band, high_band = bands[0], bands[-1]
        return (
            f"{split_cn}整体坏率 {overall:.1%}，最低分段（{low_band['low']:.0f}–{low_band['high']:.0f}）实测坏率 {low_band['bad_rate']:.1%}，"
            f"最高分段（{high_band['low']:.0f}–{high_band['high']:.0f}）降至 {high_band['bad_rate']:.1%}；好/坏样本均值分别为 {good_mean:.0f} 与 {bad_mean:.0f}。"
        )
    return f"{split_cn}整体坏率 {overall:.1%}，好样本均值 {good_mean:.0f}，坏样本均值 {bad_mean:.0f}。"


def caption_stability(development: pd.DataFrame, oot: pd.DataFrame, psi: dict) -> str:
    psi_val = float(psi["psi"])
    status_cn, _, _ = _psi_status(psi_val)
    dev_mean = float(development["score"].mean())
    oot_mean = float(oot["score"].mean())
    return (
        f"跨期对比开发验证（{len(development):,} 笔，均值 {dev_mean:.0f}）与独立 OOT（{len(oot):,} 笔，均值 {oot_mean:.0f}），"
        f"预测概率分布 PSI = {psi_val:.4f}，判定为「{status_cn}」（行业参考：< 0.10 稳定，≥ 0.25 预警）。"
    )


def discrimination(split, frame, metrics, window=""):
    n_obs = len(frame)
    bads = int(frame["actual_label"].sum())
    bad_rate = float(frame["actual_label"].mean())
    win_cn = f"  ·  {window}" if window else ""
    win_en = f"  ·  {window}" if window else ""
    fig, (roc, ks), font = _panel(
        (f"{split[0]} · Discrimination", f"{split[1]} · 模型区分度"),
        (
            f"n = {n_obs:,} observations  ·  {bads:,} bads ({bad_rate:.1%}){win_en}",
            f"n = {n_obs:,} 笔样本  ·  坏样本 {bads:,} 笔（{bad_rate:.1%}）{win_cn}",
        ),
    )
    family = font or "DejaVu Sans"
    fpr, tpr, _ = roc_curve(frame["actual_label"], frame["bad_probability"], drop_intermediate=False)
    population = tpr * bad_rate + fpr * (1.0 - bad_rate)
    gap = tpr - fpr
    peak = int(np.argmax(gap))
    auc = float(metrics["auc"])
    ks_val = float(metrics["ks"])
    gini = 2.0 * auc - 1.0

    # Panel (a): ROC curve
    roc.plot([0, 1], [0, 1], color="#94A3B8", ls=(0, (4, 4)), lw=1.1)
    roc.fill_between(fpr, fpr, tpr, where=tpr >= fpr, color=NAVY, alpha=0.09)
    roc.plot(fpr, tpr, color=NAVY, lw=2.1, label="ROC 曲线" if font else "ROC curve")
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
        0.08,
        f"AUC = {auc:.3f}\nGini = {gini:.3f}",
        ha="right",
        va="bottom",
        fontsize=9.2,
        weight="semibold",
        color=INK,
        fontfamily=family,
        bbox=dict(boxstyle="round,pad=0.45", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
    )
    _label(
        roc,
        font,
        "a",
        "ROC 曲线" if font else "ROC curve",
        xlabel="假正率 FPR（累计好样本占比）" if font else "False positive rate",
        ylabel="真正率 TPR" if font else "True positive rate",
        percent="xy",
    )
    _legend(roc, font, loc="upper left")

    # Panel (b): K-S separation curve
    px = float(population[peak])
    y_bad = float(tpr[peak])
    y_good = float(fpr[peak])
    ks.fill_between(population, fpr, tpr, color=TEAL, alpha=0.08)
    ks.plot(population, tpr, color=CRIMSON, lw=2.0, label="累计坏样本" if font else "Cumulative bads")
    ks.plot(population, fpr, color=NAVY, lw=1.85, label="累计好样本" if font else "Cumulative goods")
    ks.vlines(px, y_good, y_bad, color=INK, linestyles="dashed", lw=1.25, zorder=3)
    ks.scatter([px, px], [y_good, y_bad], color=[NAVY, CRIMSON], edgecolors=PAPER, linewidths=1.2, s=42, zorder=4)

    y_mid = 0.5 * (y_good + y_bad)
    place_right = px <= 0.54
    tx = min(0.96, px + 0.08) if place_right else max(0.04, px - 0.08)
    ty = min(0.84, max(0.24, y_mid - 0.02))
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
        fontsize=8.6,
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
    fig, (rates, distribution), font = _panel(
        (f"{split[0]} · Score profile", f"{split[1]} · 评分分层与分布"),
        (
            f"n = {len(frame):,}  ·  overall bad rate {overall:.1%}  ·  higher score = lower risk",
            f"n = {len(frame):,} 笔样本  ·  整体坏率 {overall:.1%}  ·  评分越高，违约风险越低",
        ),
    )
    family = font or "DejaVu Sans"
    if bands is None:
        bands = shared.score_bands(frame["actual_label"], frame["bad_probability"], frame["score"])

    # Panel (a): Observed bad rate by score band
    positions = np.arange(len(bands))
    values = [float(band["bad_rate"]) for band in bands]
    colors = [CRIMSON if v >= overall else TEAL for v in values]
    rates.bar(positions, values, color=colors, width=0.60, edgecolor=PAPER, linewidth=0.5, zorder=3)
    rates.axhline(overall, color="#64748B", ls=(0, (4, 3)), lw=1.15, zorder=2)

    top_rate = max(max(values, default=0.05) * 1.32, overall * 1.38, 0.08)
    y_cap = min(1.06, top_rate)
    rates.set_ylim(0, y_cap)
    for pos, val in zip(positions, values):
        rates.text(
            pos,
            val + y_cap * 0.022,
            f"{val:.1%}",
            ha="center",
            va="bottom",
            fontsize=8.2,
            color=INK if val > 0 else MUTED,
            fontfamily=family,
            zorder=4,
            bbox=dict(boxstyle="round,pad=0.12", facecolor=PAPER, edgecolor="none", alpha=0.9),
        )
    if len(positions):
        rates.text(
            positions[-1] + 0.42,
            overall + y_cap * 0.018,
            f"{'整体坏率' if font else 'Overall'} {overall:.1%}",
            ha="right",
            va="bottom",
            fontsize=8.4,
            color=SLATE,
            fontfamily=family,
            zorder=4,
            bbox=dict(boxstyle="round,pad=0.18", facecolor=PAPER, edgecolor="none", alpha=0.9),
        )
    # Explicit Patch handles for bar risk coloring
    legend_handles = [
        Patch(facecolor=CRIMSON, edgecolor=PAPER, label="高于整体坏率" if font else "Above overall"),
        Patch(facecolor=TEAL, edgecolor=PAPER, label="低于整体坏率" if font else "Below overall"),
    ]
    rates.set_xticks(positions, [f"{band['low']:.0f}–{band['high']:.0f}" for band in bands], rotation=22, ha="right")
    _label(
        rates,
        font,
        "a",
        "各评分区间实测坏率" if font else "Observed bad rate by score band",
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
        prop={"family": family, "size": 8.8},
    )

    # Panel (b): Good vs Bad score distribution
    goods = frame.loc[frame["actual_label"] == 0, "score"]
    bads = frame.loc[frame["actual_label"] == 1, "score"]
    _distribution(
        distribution,
        [
            (goods, "好样本" if font else "Goods"),
            (bads, "坏样本" if font else "Bads"),
        ],
        [TEAL, CRIMSON],
    )
    good_mean = float(goods.mean()) if len(goods) else 0.0
    bad_mean = float(bads.mean()) if len(bads) else 0.0
    ylim_top = distribution.get_ylim()[1]
    distribution.axvline(bad_mean, color=CRIMSON, ls=(0, (3, 3)), lw=1.0, alpha=0.75)
    distribution.axvline(good_mean, color=TEAL, ls=(0, (3, 3)), lw=1.0, alpha=0.75)
    span = max(1.0, float(frame["score"].max() - frame["score"].min()))
    close_means = abs(good_mean - bad_mean) < span * 0.14
    bad_ha = ("right" if bad_mean <= good_mean else "left") if close_means else "center"
    good_ha = ("left" if bad_mean <= good_mean else "right") if close_means else "center"
    distribution.text(
        bad_mean,
        ylim_top * 0.94,
        f"{'坏均值' if font else 'Bad μ'} {bad_mean:.0f}",
        ha=bad_ha,
        va="top",
        fontsize=8.2,
        color=CRIMSON,
        fontfamily=family,
    )
    distribution.text(
        good_mean,
        ylim_top * 0.85 if close_means else ylim_top * 0.94,
        f"{'好均值' if font else 'Good μ'} {good_mean:.0f}",
        ha=good_ha,
        va="top",
        fontsize=8.2,
        color=TEAL,
        fontfamily=family,
    )
    _label(
        distribution,
        font,
        "b",
        "好坏样本评分分布" if font else "Score distribution by outcome",
        xlabel="评分分值" if font else "Score",
        ylabel="组内占比" if font else "Within-class share",
    )
    _legend(distribution, font, loc="upper left")
    return fig


def stability(development, oot, psi):
    psi_val = float(psi["psi"])
    status_cn, status_en, status_color = _psi_status(psi_val)
    fig, (distribution, bins), font = _panel(
        ("Development vs OOT · Stability", "开发验证与 OOT · 跨期稳定性"),
        (
            f"Dev n = {len(development):,} vs OOT n = {len(oot):,}  ·  PSI = {psi_val:.4f} ({status_en})",
            f"开发验证 n = {len(development):,} vs 独立 OOT n = {len(oot):,}  ·  PSI = {psi_val:.4f}（{status_cn}）",
        ),
    )
    family = font or "DejaVu Sans"
    dev_label = "开发验证" if font else "Development"
    oot_label = "独立 OOT" if font else "OOT"

    # Panel (a): Shared score distribution
    _distribution(distribution, [(development["score"], dev_label), (oot["score"], oot_label)], [NAVY, TEAL])
    dev_mean = float(development["score"].mean())
    oot_mean = float(oot["score"].mean())
    ylim_a = distribution.get_ylim()[1]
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

    # Panel (b): Probability bin shift & PSI diagnostic
    psi_bins = psi.get("bins") or []
    positions = np.arange(len(psi_bins))
    exp_rates = [float(item["expected_rate"]) for item in psi_bins]
    act_rates = [float(item["actual_rate"]) for item in psi_bins]
    bins.bar(positions - 0.18, exp_rates, width=0.36, color=NAVY, label=dev_label, zorder=3)
    bins.bar(positions + 0.18, act_rates, width=0.36, color=TEAL, label=oot_label, zorder=3)

    max_rate = max(max(exp_rates, default=0.1), max(act_rates, default=0.1))
    bins.set_ylim(0, max(max_rate * 1.36, 0.12))
    if len(psi_bins):
        diffs = [act - exp for exp, act in zip(exp_rates, act_rates)]
        worst_idx = int(np.argmax([abs(d) for d in diffs]))
        if abs(diffs[worst_idx]) >= 0.015:
            top_bar = max(exp_rates[worst_idx], act_rates[worst_idx])
            bins.text(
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
    bins.text(
        0.98,
        0.94,
        badge_text,
        transform=bins.transAxes,
        ha="right",
        va="top",
        fontsize=8.4,
        weight="semibold",
        color=status_color,
        fontfamily=family,
        bbox=dict(boxstyle="round,pad=0.38", facecolor=CALLOUT_BG, edgecolor=CALLOUT_EDGE, linewidth=0.85),
    )
    bins.set_xticks(positions, [str(i + 1) for i in positions])
    _label(
        bins,
        font,
        "b",
        f"分箱占比对比与 PSI 诊断" if font else "Probability bin shift & PSI diagnostic",
        xlabel="按开发期预测坏概率从低到高分箱" if font else "Development probability bins, low to high",
        ylabel="分箱占比" if font else "Bin share",
    )
    _legend(bins, font, loc="upper left")
    return fig
