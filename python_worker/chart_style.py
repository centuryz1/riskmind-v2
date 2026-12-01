"""Shared modern top-journal matplotlib aesthetic for RiskMind charts."""
from __future__ import annotations

from cycler import cycler
from matplotlib import font_manager
import matplotlib.pyplot as plt

PALETTE = {
    "navy": "#1B4965",
    "teal": "#2A7B6F",
    "crimson": "#C2513B",
    "ochre": "#C88A2E",
    "steel": "#5B7C99",
    "plum": "#6E5080",
    "ink": "#14212B",
    "ink_secondary": "#4A5D6A",
    "muted": "#7E8F9B",
    "spine": "#A7B6C0",
    "grid": "#E6ECEF",
    "paper": "#FFFFFF",
    "callout_bg": "#F8FAFB",
    "callout_edge": "#D5DFE5",
}

FONT_CANDIDATES = (
    "Microsoft YaHei",
    "PingFang SC",
    "Noto Sans CJK SC",
    "Source Han Sans SC",
    "HarmonyOS Sans SC",
    "SimHei",
    "WenQuanYi Zen Hei",
)


def resolve_cjk_font() -> str | None:
    """Return the first installed CJK font family name, or None if unavailable."""
    installed = {font.name for font in font_manager.fontManager.ttflist}
    return next((name for name in FONT_CANDIDATES if name in installed), None)


def apply_academic_style() -> str | None:
    """Apply modern top-journal clean sans-serif rcParams and return the active CJK font."""
    cjk_font = resolve_cjk_font()
    plt.rcParams.update({
        "font.sans-serif": [*FONT_CANDIDATES, "Arial Unicode MS", "DejaVu Sans"],
        "axes.unicode_minus": False,
        "figure.facecolor": PALETTE["paper"],
        "axes.facecolor": PALETTE["paper"],
        "savefig.facecolor": PALETTE["paper"],
        "figure.dpi": 150,
        "savefig.dpi": 240,
        "savefig.bbox": "tight",
        "savefig.pad_inches": 0.16,
        "axes.edgecolor": PALETTE["spine"],
        "axes.linewidth": 0.8,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.axisbelow": True,
        "axes.grid": True,
        "axes.grid.axis": "y",
        "grid.color": PALETTE["grid"],
        "grid.linestyle": (0, (3, 3)),
        "grid.linewidth": 0.7,
        "axes.labelcolor": PALETTE["ink_secondary"],
        "axes.labelsize": 9.5,
        "axes.labelpad": 6,
        "axes.titlecolor": PALETTE["ink"],
        "axes.titlesize": 11.5,
        "axes.titleweight": "semibold",
        "axes.titlepad": 10,
        "xtick.color": PALETTE["ink_secondary"],
        "ytick.color": PALETTE["ink_secondary"],
        "xtick.labelsize": 9,
        "ytick.labelsize": 9,
        "xtick.direction": "out",
        "ytick.direction": "out",
        "xtick.major.size": 3.5,
        "ytick.major.size": 3.5,
        "xtick.major.width": 0.75,
        "ytick.major.width": 0.75,
        "lines.linewidth": 1.85,
        "lines.markersize": 5,
        "legend.frameon": True,
        "legend.facecolor": PALETTE["paper"],
        "legend.framealpha": 0.92,
        "legend.edgecolor": "#E2E8EC",
        "legend.fontsize": 9,
        "axes.prop_cycle": cycler(color=[
            PALETTE["navy"],
            PALETTE["crimson"],
            PALETTE["teal"],
            PALETTE["ochre"],
            PALETTE["steel"],
            PALETTE["plum"],
        ]),
    })
    return cjk_font


def style_axes(ax, *, grid_axis: str = "y"):
    """Format an Axes with classic left/bottom hairline spines, outward ticks, and subtle dashed grid."""
    ax.set_facecolor(PALETTE["paper"])
    ax.set_axisbelow(True)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    for side in ("left", "bottom"):
        ax.spines[side].set_visible(True)
        ax.spines[side].set_color(PALETTE["spine"])
        ax.spines[side].set_linewidth(0.8)
    if grid_axis:
        ax.grid(True, axis=grid_axis, color=PALETTE["grid"], linestyle=(0, (3, 3)), linewidth=0.7)
    else:
        ax.grid(False)
    ax.tick_params(
        direction="out",
        length=3.5,
        width=0.75,
        labelsize=9,
        colors=PALETTE["ink_secondary"],
        pad=4,
    )
    return ax
