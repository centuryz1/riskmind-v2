"""Render compact scorecard panels from checked out-of-sample predictions."""
from __future__ import annotations

from hashlib import sha256
from io import BytesIO

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from matplotlib import font_manager, ticker
from sklearn.metrics import roc_curve

import shared


INK = "#152D31"
MUTED = "#496269"
TEAL = "#09796B"
BLUE = "#345CBC"
AMBER = "#C85D32"
GRID = "#E0EAE6"
PAPER = "#F6FAF8"
FONT_CANDIDATES = ("Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "SimHei", "WenQuanYi Zen Hei")


def read_predictions(file, expected_sha):
    raw = file.read_bytes()
    if sha256(raw).hexdigest() != expected_sha:
        raise ValueError("逐笔预测的 SHA256 与回执不一致")
    frame = pd.read_csv(BytesIO(raw), usecols=["actual_label", "bad_probability", "score"])
    if set(frame["actual_label"]) != {0, 1} or not np.isfinite(frame.to_numpy(dtype=float)).all():
        raise ValueError("绘图需要完整的二元标签、预测概率及分数")
    return frame


def _panel(title, subtitle):
    fonts = {font.name for font in font_manager.fontManager.ttflist}
    font = next((name for name in FONT_CANDIDATES if name in fonts), None)
    fig, axes = plt.subplots(2, 1, figsize=(7.3, 6.6), layout="constrained")
    fig.set_facecolor(PAPER)
    fig.get_layout_engine().set(w_pad=0.20, h_pad=0.15, hspace=0.18)
    fig.suptitle(title[bool(font)], fontsize=22, color=INK, weight="bold", fontfamily=font or "DejaVu Sans", x=.06, ha="left")
    fig.supxlabel(subtitle[bool(font)], fontsize=11.5, color=MUTED, fontfamily=font or "DejaVu Sans")
    for ax in axes:
        ax.set_facecolor(PAPER)
        ax.set_axisbelow(True)
        ax.grid(axis="y", color=GRID)
        ax.spines[["top", "right", "left"]].set_visible(False)
        ax.spines["bottom"].set_color(GRID)
        ax.tick_params(length=0, labelsize=10, colors=MUTED, pad=5)
        ax.yaxis.set_major_locator(ticker.MaxNLocator(5))
    return fig, axes, font


def _label(ax, font, title, xlabel="", percent="y"):
    ax.set_title(title, loc="left", color=INK, fontsize=15, weight="bold", fontfamily=font, pad=10)
    ax.set_xlabel(xlabel, color=MUTED, fontsize=11, fontfamily=font)
    if "x" in percent:
        ax.xaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))
    if "y" in percent:
        ax.yaxis.set_major_formatter(ticker.PercentFormatter(1, decimals=0))


def _legend(ax, font):
    ax.legend(loc="best", frameon=False, labelcolor=INK, prop={"family": font or "DejaVu Sans", "size": 10})


def discrimination(split, frame, metrics, window=""):
    fig, (roc, ks), font = _panel(
        (f"{split[0]} · Discrimination", f"{split[1]} · 模型区分度"),
        (f"{len(frame):,} observations", f"{len(frame):,} 笔样本" + (f"  ·  {window}" if window else "")),
    )
    fpr, tpr, _ = roc_curve(frame["actual_label"], frame["bad_probability"], drop_intermediate=False)
    bad_rate = frame["actual_label"].mean()
    population = tpr * bad_rate + fpr * (1 - bad_rate)
    gap = tpr - fpr
    peak = int(np.argmax(gap))
    roc.plot([0, 1], [0, 1], color="#859D9F", ls=(0, (4, 4)), lw=1.25)
    roc.fill_between(fpr, fpr, tpr, where=tpr >= fpr, color=TEAL, alpha=.11)
    roc.plot(fpr, tpr, color=TEAL, lw=2.5, label=f"AUC  {metrics['auc']:.3f}")
    _label(roc, font, "ROC 曲线" if font else "ROC curve", "累计好样本占比（FPR）" if font else "False positive rate", "xy")
    _legend(roc, font)
    ks.fill_between(population, fpr, tpr, color=TEAL, alpha=.12)
    ks.plot(population, tpr, color=AMBER, lw=2, label="累计坏样本" if font else "Cumulative bads")
    ks.plot(population, fpr, color=BLUE, lw=2, label="累计好样本" if font else "Cumulative goods")
    ks.vlines(population[peak], fpr[peak], tpr[peak], color=INK, linestyles="dashed", lw=1.4)
    ks.scatter([population[peak], population[peak]], [fpr[peak], tpr[peak]], color=[BLUE, AMBER], edgecolors=PAPER, s=36, zorder=4)
    _label(ks, font, f"KS 峰值  {metrics['ks']:.3f}" if font else f"Peak KS  {metrics['ks']:.3f}",
           "按预测风险从高到低的累计样本占比" if font else "Cumulative population, highest risk first", "xy")
    _legend(ks, font)
    for ax in (roc, ks):
        ax.set(xlim=(0, 1), ylim=(0, 1.03))
    return fig


def _distribution(ax, series, colors):
    edges = np.histogram_bin_edges(np.concatenate([scores for scores, _ in series]), bins=18)
    for (scores, label), color in zip(series, colors):
        counts, _ = np.histogram(scores, bins=edges)
        fraction = counts / len(scores)
        ax.stairs(fraction, edges, fill=True, color=color, alpha=.13, baseline=0)
        ax.stairs(fraction, edges, color=color, lw=2, label=label)
    ax.set_ylim(bottom=0)


def score_profile(split, frame, bands=None):
    fig, (rates, distribution), font = _panel(
        (f"{split[0]} · Score profile", f"{split[1]} · 评分分布"),
        ("Higher score means lower predicted risk", "评分越高，预测风险越低"),
    )
    if bands is None:
        bands = shared.score_bands(frame["actual_label"], frame["bad_probability"], frame["score"])
    positions = np.arange(len(bands))
    values = [band["bad_rate"] for band in bands]
    rates.bar(positions, values, color=[AMBER if value >= frame["actual_label"].mean() else TEAL for value in values], width=.65)
    rates.axhline(frame["actual_label"].mean(), color=MUTED, ls=(0, (4, 4)), lw=1.3, label="整体坏率" if font else "Overall bad rate")
    rates.set_xticks(positions, [f"{band['low']:.0f}–{band['high']:.0f}" for band in bands], rotation=25, ha="right")
    rates.set_ylim(0, min(1.03, max(max(values) * 1.23, .10)))
    _label(rates, font, "各分档实测坏率" if font else "Observed bad rate by score band")
    _legend(rates, font)
    _distribution(distribution, [
        (frame.loc[frame["actual_label"] == 0, "score"], "好样本" if font else "Goods"),
        (frame.loc[frame["actual_label"] == 1, "score"], "坏样本" if font else "Bads"),
    ], [TEAL, AMBER])
    _label(distribution, font, "好坏样本分数分布" if font else "Score distribution by outcome",
           "评分 · 纵轴为组内样本占比" if font else "Score · share within class")
    _legend(distribution, font)
    return fig


def stability(development, oot, psi):
    fig, (distribution, bins), font = _panel(
        ("Development vs OOT · Stability", "开发验证与 OOT · 跨期稳定性"),
        ("Reference: development validation · shared score intervals", "以开发验证为基准 · 上图使用共同的分数区间"),
    )
    dev_label = "开发验证" if font else "Development"
    oot_label = "独立 OOT" if font else "OOT"
    _distribution(distribution, [(development["score"], dev_label), (oot["score"], oot_label)], [TEAL, BLUE])
    _label(distribution, font, "两期分数分布" if font else "Score distribution across periods", "评分" if font else "Score")
    _legend(distribution, font)
    positions = np.arange(len(psi["bins"]))
    bins.bar(positions - .18, [item["expected_rate"] for item in psi["bins"]], width=.35, color=TEAL)
    bins.bar(positions + .18, [item["actual_rate"] for item in psi["bins"]], width=.35, color=BLUE)
    bins.set_xticks(positions, positions + 1)
    _label(bins, font, f"预测坏概率分布  ·  PSI {psi['psi']:.4f}" if font else f"Predicted bad probability  ·  PSI {psi['psi']:.4f}",
           "按开发验证的预测坏概率从低到高分箱" if font else "Development probability bins, from low to high")
    return fig
