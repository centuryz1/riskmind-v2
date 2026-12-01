"""Review charts must report signed evidence and keep annotations readable."""
import importlib
import sys
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
import pytest

PACK = Path(__file__).resolve().parents[2] / "capabilities/tabular-risk-modeling/scripts"


@pytest.fixture
def charts():
    sys.path.insert(0, str(PACK))
    try:
        yield importlib.import_module("scorecard_charts")
    finally:
        plt.close("all")
        sys.path.remove(str(PACK))


def test_negative_significant_delta_is_counted_and_never_called_a_gain(charts):
    caption = charts.caption_experiment_forest([
        {"id": "EXP02", "delta": -0.0037, "ci_low": -0.0067, "ci_high": -0.0009, "significant": True},
    ])
    assert "1 项 95% CI 不跨零" in caption
    assert "显著上升 0 项、显著下降 1 项" in caption
    assert "未观察到正向增益" in caption
    assert "最大下降来自 EXP02（-0.0037）" in caption
    assert "最大增益" not in caption


def test_zero_anchor_is_excluded_from_gain_and_significance_counts(charts):
    caption = charts.caption_experiment_forest([
        {"id": "EXP01", "kind": "anchor", "delta": 0.0, "ci_low": 0.0, "ci_high": 0.0},
        {"id": "EXP02", "delta": -0.0029, "ci_low": -0.0066, "ci_high": 0.0010, "significant": False},
    ])
    assert "1 项受控实验" in caption
    assert "另含 1 个零增量基准锚点" in caption
    assert "未观察到正向增益" in caption
    assert "最大下降来自 EXP02" in caption


def test_positive_cross_zero_delta_is_not_claimed_as_verified_gain(charts):
    caption = charts.caption_experiment_forest([
        {"id": "EXP02", "delta": 0.0002, "ci_low": -0.0002, "ci_high": 0.0007, "significant": False},
    ])
    assert "最大正向变化来自 EXP02" in caption
    assert "尚未证实正向增益" in caption


def test_forest_numeric_annotations_are_outside_plot_and_zero_line(charts):
    fig = charts.experiment_forest([
        {"id": "EXP02", "label": "EXP02 · 特征消融", "delta": -0.0037, "ci_low": -0.0067, "ci_high": -0.0009, "significant": True},
        {"id": "EXP04", "label": "EXP04 · 数据驱动选择", "delta": 0.0045, "ci_low": 0.0011, "ci_high": 0.0077, "significant": True},
    ])
    fig.canvas.draw()
    ax = fig.axes[0]
    renderer = fig.canvas.get_renderer()
    plot_right = ax.get_window_extent(renderer).x1
    zero_x = ax.transData.transform((0.0, 0.0))[0]
    annotations = [text for text in ax.texts if "[" in text.get_text()]
    assert len(annotations) == 2
    for annotation in annotations:
        bounds = annotation.get_window_extent(renderer)
        assert bounds.x0 > plot_right
        assert bounds.x0 > zero_x
        assert bounds.x1 < fig.bbox.x1


@pytest.mark.parametrize("split", ["独立 OOT", "独立 OOT "])
def test_score_profile_caption_separates_oot_and_chinese_text(charts, split):
    frame = pd.DataFrame({"actual_label": [0, 1, 0, 1], "bad_probability": [0.1, 0.8, 0.2, 0.7], "score": [650, 500, 620, 520]})
    caption = charts.caption_score_profile(split, frame, bands=[])
    assert caption.startswith("独立 OOT 整体坏率")
    assert "OOT  整体" not in caption
