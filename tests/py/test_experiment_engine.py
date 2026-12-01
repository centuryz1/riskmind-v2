"""Tests for industrial-grade controlled experiment primitives in experiment_engine.py."""
import importlib
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "capabilities/tabular-risk-modeling/scripts"


@pytest.fixture
def engine():
    sys.path.insert(0, str(SCRIPTS))
    try:
        for mod in ("shared", "experiment_engine"):
            if mod in sys.modules:
                del sys.modules[mod]
        return importlib.import_module("experiment_engine")
    finally:
        sys.path.remove(str(SCRIPTS))


@pytest.fixture
def synthetic_panel():
    rng = np.random.default_rng(123)
    n_entities = 180
    rows = []
    dates = pd.date_range("2022-01-01", periods=360, freq="2D")
    for idx in range(360):
        ent = f"ent-{idx % n_entities:03d}"
        bank = "bank_a" if (idx % 3) != 0 else "bank_b"
        x1 = rng.normal(0.0, 1.0)
        x2 = x1 * 0.92 + rng.normal(0.0, 0.2)  # highly correlated with x1
        x3 = rng.uniform(-1.0, 1.0)
        noise = rng.normal(0.0, 1.0)
        logit = -1.6 + 1.4 * x1 - 0.8 * x3 + (0.3 if bank == "bank_b" else 0.0)
        p = 1.0 / (1.0 + np.exp(-logit))
        bad = int(rng.random() < p)
        rows.append({
            "entity_id": ent,
            "apply_date": str(dates[idx].date()),
            "bank": bank,
            "f_main": x1,
            "f_dup": x2,
            "f_rev": x3,
            "f_noise": noise,
            "bad": bad,
        })
    df = pd.DataFrame(rows)
    df.loc[5:15, "f_main"] = np.nan
    return df


def test_experiment_json_roundtrip_preserves_numpy_probabilities(engine, tmp_path):
    output = tmp_path / "oof.json"
    result = {
        "oof_probabilities": np.array([0.125, 0.5, 0.875]),
        "metrics": {"rows": np.int64(3), "auc": np.float32(0.75), "passed": np.bool_(True)},
        "nested": [{"coefficients": np.array([1.0, 2.0])}],
    }
    engine.shared.write_json(output, result)
    restored = json.loads(output.read_text(encoding="utf-8"))
    assert restored == {
        "oof_probabilities": [0.125, 0.5, 0.875],
        "metrics": {"rows": 3, "auc": 0.75, "passed": True},
        "nested": [{"coefficients": [1.0, 2.0]}],
    }
    np.testing.assert_array_equal(np.asarray(restored["oof_probabilities"]), result["oof_probabilities"])


@pytest.mark.parametrize("invalid", [float("nan"), float("inf"), -float("inf")])
def test_experiment_json_rejects_nonfinite_numpy_values(engine, tmp_path, invalid):
    output = tmp_path / "oof.json"
    with pytest.raises(ValueError):
        engine.shared.write_json(output, {"oof_probabilities": np.array([0.1, invalid])})
    assert not output.exists()


@pytest.mark.parametrize("invalid", [
    "[0.1 0.2 ... 0.9]",
    np.array(None, dtype=object),
    [0.1] * 11,
    [[0.1]] * 12,
    [float("nan")] * 12,
    [float("inf")] * 12,
    [-0.1] * 12,
    [1.1] * 12,
])
def test_ceiling_rejects_invalid_reused_oof_probabilities(engine, invalid):
    df = pd.DataFrame({"bad": [0, 1] * 6, "feature": [0.0, 1.0] * 6})
    with pytest.raises(ValueError, match="sparse_oof_probs.*np.save"):
        engine.decompose_ceiling(df, "bad", ["feature"], n_splits=2, sparse_oof_probs=invalid)


def test_entity_oof_never_falls_back_to_overlapping_row_folds(engine):
    df = pd.DataFrame({"entity_id": np.repeat(["a", "b", "c"], 6), "bad": [0, 1] * 9})
    with pytest.raises(ValueError, match="entity.*n_splits"):
        engine.build_entity_oof_splits(df, "bad", id_column="entity_id", n_splits=5)


def test_entity_oof_requires_the_requested_identifier_column(engine):
    df = pd.DataFrame({"bad": [0, 1] * 6})
    with pytest.raises(ValueError, match="entity_id"):
        engine.build_entity_oof_splits(df, "bad", id_column="entity_id", n_splits=2)


def test_audit_detects_pure_bad_slices_and_stability(engine, synthetic_panel):
    df = synthetic_panel.copy()
    # Inject a pure-bad 100% contaminated slice for bank_c in 2023-07+
    pure_bad = pd.DataFrame([
        {
            "entity_id": f"bad-ent-{i}",
            "apply_date": f"2024-01-{10 + i:02d}",
            "bank": "bank_c",
            "f_main": 1.2,
            "f_dup": 1.1,
            "f_rev": -0.5,
            "f_noise": 0.1,
            "bad": 1,
        }
        for i in range(6)
    ])
    df = pd.concat([df, pure_bad], ignore_index=True)
    report = engine.audit_dataset(df, "bad", id_column="entity_id", time_column="apply_date", group_column="bank")
    assert report["pure_bad_slice_count"] >= 1
    assert any(s["group"] == "bank_c" and s["rows"] == 6 for s in report["pure_bad_slices"])
    assert len(report["feature_stability"]) >= 4


def test_pava_monotonic_binning_and_lossless_cut_rounding(engine):
    rng = np.random.default_rng(9)
    x = rng.normal(100.0, 25.0, 400)
    # Deliberately noisy non-monotone middle bump
    p = 1.0 / (1.0 + np.exp(-(-1.5 + 0.04 * (x - 100.0))))
    y = rng.binomial(1, p)
    x[10:25] = np.nan

    res = engine.pava_monotonic_binning(x, y, max_bins=5, min_share=0.05)
    assert res["non_monotonic_count"] == 0
    assert len(res["cuts"]) <= 4
    assert np.isfinite(res["missing_woe"])

    finite = x[np.isfinite(x)]
    rounded = engine.round_cuts_safe(res["cuts"], finite)
    assert np.array_equal(
        np.searchsorted(res["cuts"], finite, side="right"),
        np.searchsorted(rounded, finite, side="right"),
    )


def test_fit_clean_lr_guarantees_zero_neg_coefs_and_vif_limit(engine):
    rng = np.random.default_rng(21)
    n = 300
    f1 = rng.normal(0, 1, n)
    f2 = f1 * 0.96 + rng.normal(0, 0.1, n)  # collinear duplicate
    f3 = -f1 + rng.normal(0, 0.4, n)        # negatively aligned with positive f1
    f4 = rng.normal(0, 1, n)
    y = (f1 + 0.7 * f4 + rng.normal(0, 0.8, n) > 0.3).astype(np.int32)
    X = np.column_stack([f1, f2, f3, f4])
    res = engine.fit_clean_lr(X, y, ["f1", "f2", "f3", "f4"], c_l1=0.2, c_l2=0.05, max_corr=0.75, max_vif=5.0)
    assert res["neg_coef_count"] == 0
    assert res["max_vif"] <= 5.0
    assert not ({"f1", "f2"}.issubset(set(res["selected_features"])))


def test_oof_evaluation_ceiling_bootstrap_and_portable_replay(engine, synthetic_panel, tmp_path):
    features = ["f_main", "f_dup", "f_rev", "f_noise"]
    oof_res = engine.evaluate_scorecard_oof(
        synthetic_panel,
        "bad",
        features,
        id_column="entity_id",
        time_column="apply_date",
        group_column="bank",
        n_splits=5,
        c_l1=0.1,
        c_l2=0.05,
    )
    assert oof_res["in_fold_reselection"] is True
    assert oof_res["non_monotonic_count"] == 0
    assert oof_res["neg_coef_count"] == 0
    assert oof_res["max_vif"] <= 5.0
    assert 0.5 < oof_res["oof_auc"] <= 1.0
    assert oof_res["group_auc"] is not None
    assert len(oof_res["time_slices"]) >= 1

    ceil = engine.decompose_ceiling(
        synthetic_panel,
        "bad",
        features,
        id_column="entity_id",
        group_column="bank",
        n_splits=5,
        sparse_oof_probs=oof_res["oof_probabilities"],
    )
    assert set(ceil["models"].keys()) == {"HGB_d2_Raw", "HGB_d1_WOE5", "LR_All_WOE5", "LR_Sparse"}
    assert ceil["recommended_action"] in {
        "fix_selection_loss",
        "explore_interactions_or_tree",
        "stop_ceiling_reached",
        "incremental_feature_engineering",
    }

    # Bootstrap against a perturbed predictor
    rng = np.random.default_rng(7)
    worse_probs = np.clip(oof_res["oof_probabilities"] * 0.5 + rng.uniform(0.0, 0.25, len(synthetic_panel)), 0.01, 0.99)
    boot = engine.paired_cluster_bootstrap(
        synthetic_panel["bad"].to_numpy(),
        worse_probs,
        oof_res["oof_probabilities"],
        clusters=synthetic_panel["entity_id"].to_numpy(),
        n_boot=50,
    )
    assert "ci_low" in boot and "ci_high" in boot and isinstance(boot["significant"], bool)

    # Portable scorecard export & 1e-12 zero-dependency replay
    export_dir = tmp_path / "portable"
    exp_res = engine.export_portable_scorecard(oof_res["full_model"], export_dir, reference_df=synthetic_panel)
    assert exp_res["replay_passed"] is True
    assert exp_res["max_abs_diff"] <= 1e-12
    assert (export_dir / "portable_model.json").is_file()
    assert (export_dir / "inference_scorecard.py").is_file()
    assert json.loads((export_dir / "replay_audit.json").read_text(encoding="utf-8"))["passed"] is True

    # Explain a single row with zero-dependency module
    spec = importlib.util.spec_from_file_location("standalone_sc", str(export_dir / "inference_scorecard.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    row = synthetic_panel.iloc[6].to_dict()  # missing f_main row
    exp = mod.explain_row(row)
    assert 0.0 < exp["bad_probability"] < 1.0
    assert len(exp["contributions"]) == len(oof_res["selected_features"])

    # Diagnostic plotting helpers (ceiling waterfall & experiment forest)
    import matplotlib.pyplot as plt
    saved = []
    def mock_saver(name, title, *, fig, caption="", category=""):
        out_png = tmp_path / f"{name}.png"
        fig.savefig(out_png, dpi=120)
        plt.close(fig)
        saved.append((name, category, caption, out_png))
        return str(out_png)
    engine._chart_saver = mock_saver
    engine.plot_ceiling_waterfall(ceil)
    engine.plot_experiment_forest([
        {"id": "EXP01", "title": "基线", "changedAxis": "features", "deltaVsParent": {}},
        {"id": "EXP02", "title": "加衍生特征", "changedAxis": "features", "deltaVsParent": {"oof_auc": 0.018}, "bootstrapCi": boot},
    ])
    assert len(saved) == 2
    assert all(cat == "diagnostic" and cap and path.is_file() for _, cat, cap, path in saved)
