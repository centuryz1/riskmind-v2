"""Tests for deepened scorecard, XGBoost project workflow, EDA, and post-loan monitoring."""
import hashlib
import importlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[2]
TABULAR_SCRIPTS = ROOT / "capabilities/tabular-risk-modeling/scripts"
EDA_SCRIPTS = ROOT / "capabilities/data-quality-eda/scripts"
MON_SCRIPTS = ROOT / "capabilities/post-loan-monitoring/scripts"


def _load(folder: Path, name: str):
    sys.path.insert(0, str(folder))
    try:
        if name in sys.modules:
            del sys.modules[name]
        return importlib.import_module(name)
    finally:
        sys.path.remove(str(folder))


@pytest.fixture
def risk_splits(tmp_path):
    rng = np.random.default_rng(7)
    n = 360
    utilization = rng.uniform(0.05, 0.95, n)
    income = rng.lognormal(9.5, 0.6, n)
    sector = rng.choice(["trade", "services", "tech"], n)
    logit = -2.4 + 3.2 * utilization - 0.6 * (np.log(income) - 9.5) + 0.35 * (sector == "trade")
    bad = rng.binomial(1, 1 / (1 + np.exp(-logit)))
    frame = pd.DataFrame({
        "subject": [f"c-{i:04d}" for i in range(n)],
        "observed": pd.date_range("2023-01-01", periods=n).astype(str),
        "utilization": utilization,
        "income": income,
        "sector": sector,
        "bad": bad,
    })
    frame.loc[10:18, "income"] = np.nan
    paths = {}
    for name, part in (("train", frame.iloc[:180]), ("validation", frame.iloc[180:270]), ("oot", frame.iloc[270:])):
        p = tmp_path / f"{name}.csv"
        part.to_csv(p, index=False)
        paths[name] = p
    (tmp_path / "manifests").mkdir()
    (tmp_path / "inputs").mkdir()
    (tmp_path / "inputs/dataset.csv").write_bytes(paths["train"].read_bytes())
    (tmp_path / "manifests/input-files.json").write_text(json.dumps({
        "files": [{"path": "inputs/dataset.csv", "sha256": hashlib.sha256(paths["train"].read_bytes()).hexdigest()}]
    }))
    return paths


def test_tree_monotonic_scorecard_points_and_oot_report(tmp_path, risk_splits):
    shared = _load(TABULAR_SCRIPTS, "shared")
    train_sc = _load(TABULAR_SCRIPTS, "train_scorecard")
    sc_proj = _load(TABULAR_SCRIPTS, "scorecard_project")

    out = tmp_path / "workspace/sc-mono"
    bundle = train_sc.train(
        risk_splits["train"], risk_splits["validation"], "bad", ["utilization", "income", "sector"], out,
        id_column="subject", time_column="observed", params={"bins": 5, "binning": "tree", "monotonic": True},
    )
    details = json.loads((out / "scorecard_details.json").read_text(encoding="utf8"))
    util_detail = next(f for f in details["features"] if f["feature"] == "utilization")
    non_missing_rates = [b["bad_rate"] for b in util_detail["bins"] if not b["missing"] and b["total"] > 0]
    diffs = np.diff(non_missing_rates)
    assert len(non_missing_rates) >= 2
    assert np.all(diffs >= -1e-12) or np.all(diffs <= 1e-12)
    assert all("iv" in f and "vif" in f for f in details["features"])

    # Verify scorecard point decomposition sums cleanly to shared.score()
    val_df = pd.read_csv(risk_splits["validation"])
    expected_scores = shared.score(out, val_df)
    reconstructed = np.full(len(val_df), details["base_points"], dtype=np.float64)
    preprocess = json.loads((out / "preprocess.json").read_text(encoding="utf8"))
    for feat_detail in details["features"]:
        fname = feat_detail["feature"]
        spec = preprocess["columns"][fname]
        if spec["kind"] == "numeric":
            vals = shared.numeric_values(val_df[fname])
            idx = np.searchsorted(spec["cuts"], vals, side="right")
            idx[np.isnan(vals)] = len(spec["cuts"]) + 1
            pts = np.array([b["points"] for b in feat_detail["bins"]], dtype=np.float64)
            reconstructed += pts[idx]
        else:
            pt_map = {b["bin"]: b["points"] for b in feat_detail["bins"]}
            keys = [shared.category_key(v) for v in val_df[fname]]
            reconstructed += np.array([pt_map.get(k, 0.0) for k in keys], dtype=np.float64)
    np.testing.assert_allclose(reconstructed, expected_scores, rtol=1e-5, atol=1e-5)

    # Project OOT + report export
    terms = {
        "sample_unit": "申请", "prediction_time": "申请日", "target": "bad",
        "label_definition": "1=逾期", "performance_window": "180天",
        "split_rule": "按日期切分", "id_column": "subject", "time_column": "observed",
        "sources": {"label": "字典"},
    }
    rev = sc_proj.record_scope(tmp_path, terms)["revision"]
    sc_proj.baseline(tmp_path, rev, risk_splits["train"], risk_splits["validation"], ["utilization", "income", "sector"],
                     params={"binning": "tree", "monotonic": True})
    sc_proj.verify_baseline(tmp_path, rev)
    oot = sc_proj.evaluate_oot(tmp_path, rev, risk_splits["oot"])
    assert np.isfinite(oot["psi"]["psi"]) and oot["psi"]["psi"] >= 0
    assert [b["low"] for b in oot["score_bands"]] == sorted(b["low"] for b in oot["score_bands"])
    report = sc_proj.export_report(tmp_path, rev)
    assert (tmp_path / report["report_path"]).is_file()
    assert "独立 OOT 验证" in report["text"]
    delivery = sc_proj.deliver_baseline(tmp_path, include_experience=True)
    assert delivery["experience"]["oot"]["rows"] == 90
    assert len(delivery["experience"]["topFeatures"]) == 3


def test_xgboost_project_early_stopping_and_scorecard_comparison(tmp_path, risk_splits):
    train_xgb = _load(TABULAR_SCRIPTS, "train_xgboost")
    sc_proj = _load(TABULAR_SCRIPTS, "scorecard_project")
    xg_proj = _load(TABULAR_SCRIPTS, "xgboost_project")

    out = tmp_path / "workspace/xgb-es"
    train_xgb.train(
        risk_splits["train"], risk_splits["validation"], "bad", ["utilization", "income", "sector"], out,
        id_column="subject", time_column="observed", params={"scale_pos_weight": 1.5, "early_stopping_rounds": 5},
    )
    details = json.loads((out / "xgboost_details.json").read_text(encoding="utf8"))
    assert "best_iteration" in details
    assert {item["feature"] for item in details["feature_importance"]} == {"utilization", "income", "sector"}

    terms = {
        "sample_unit": "申请", "prediction_time": "申请日", "target": "bad",
        "label_definition": "1=逾期", "performance_window": "180天",
        "split_rule": "按日期切分", "id_column": "subject", "time_column": "observed",
        "sources": {"label": "字典"},
    }
    sc_rev = sc_proj.record_scope(tmp_path, terms)["revision"]
    sc_proj.baseline(tmp_path, sc_rev, risk_splits["train"], risk_splits["validation"], ["utilization", "income"])
    sc_proj.verify_baseline(tmp_path, sc_rev)

    xg_rev = xg_proj.record_scope(tmp_path, terms)["revision"]
    xg_proj.baseline(tmp_path, xg_rev, risk_splits["train"], risk_splits["validation"], ["utilization", "income", "sector"])
    xg_proj.verify_baseline(tmp_path, xg_rev)
    xg_oot = xg_proj.evaluate_oot(tmp_path, xg_rev, risk_splits["oot"])
    assert np.isfinite(xg_oot["psi"]["psi"])
    comp = xg_proj.compare_with_scorecard(tmp_path)
    assert (tmp_path / comp["json_path"]).is_file()
    assert (tmp_path / comp["markdown_path"]).is_file()
    assert np.isfinite(comp["delta_xgboost_minus_scorecard"]["auc"])
    assert comp["development_risk_deciles"]["scorecard"][0]["decile"] == 1
    assert sum(b["sample_count"] for b in comp["development_risk_deciles"]["xgboost"]) == 90
    delivery = xg_proj.deliver_baseline(tmp_path, include_experience=True)
    assert delivery["experience"]["modelType"] == "xgboost"
    assert len(delivery["experience"]["topFeatures"]) == 3


def test_prediction_deciles_use_actual_label_and_descending_pd():
    shared = _load(TABULAR_SCRIPTS, "shared")
    predictions = pd.DataFrame({
        "actual_label": [0, 1, 0, 1],
        "bad_probability": [0.1, 0.8, 0.2, 0.9],
        "score": [650, 575, 620, 540],
    })
    deciles = shared.prediction_risk_deciles(predictions, bins=2)
    assert [(d["decile"], d["sample_count"], d["bad_rate"]) for d in deciles] == [
        (1, 2, 1.0), (2, 2, 0.0),
    ]


def test_eda_profile_and_post_loan_monitoring_packs():
    eda = _load(EDA_SCRIPTS, "eda_profile")
    mon = _load(MON_SCRIPTS, "monitoring_tools")

    rng = np.random.default_rng(19)
    n = 200
    bad = rng.binomial(1, 0.2, n)
    df = pd.DataFrame({
        "cid": [f"id-{i}" for i in range(n)],
        "apply_date": pd.date_range("2024-01-01", periods=n, freq="2D").astype(str),
        "income": rng.normal(100, 20, n),
        "const_col": 1,
        "post_loan_overdue_days": bad * 45,
        "score": 650 - bad * 80 + rng.normal(0, 25, n),
        "old_pass": (rng.random(n) > 0.3).astype(int),
        "new_pass": (rng.random(n) > 0.25).astype(int),
        "bad": bad,
    })
    prof = eda.profile_dataset(df, target="bad", id_column="cid", time_column="apply_date")
    assert prof["rows"] == 200 and "const_col" in prof["constant_columns"]
    trend = eda.monthly_trend(df, "apply_date", "bad")
    assert sum(r["rows"] for r in trend) == 200
    iv_rank = eda.univariate_iv_screen(df, "bad", features=["income", "post_loan_overdue_days"])
    assert iv_rank[0]["feature"] == "post_loan_overdue_days"
    leaks = eda.leakage_screen(df, "bad", id_column="cid", time_column="apply_date")
    assert any(item["feature"] == "post_loan_overdue_days" for item in leaks)

    csi = mon.compute_csi_table(df.iloc[:100], df.iloc[100:], ["income", "score"])
    assert len(csi) == 2 and all(r["csi"] >= 0 for r in csi)
    perf = mon.monthly_performance(df, "apply_date", "bad", "score", higher_is_riskier=False)
    assert len(perf) > 1
    cuts = mon.cutoff_table(df["bad"], df["score"], bins=5, higher_is_better=True)
    assert len(cuts) >= 1 and all(0 <= c["approval_rate"] <= 1 for c in cuts)
    swap = mon.swap_set_matrix(df["bad"], df["old_pass"], df["new_pass"])
    assert swap["keep_in"]["count"] + swap["swap_out"]["count"] + swap["swap_in"]["count"] + swap["keep_out"]["count"] == n
    vdf = pd.DataFrame({"cohort": ["2024-01", "2024-01", "2024-02"], "mob": [1, 1, 1], "is_bad": [0, 1, 0]})
    vt = mon.vintage_table(vdf, "cohort", "mob", "is_bad")
    assert vt[0]["bad_rate"] == pytest.approx(0.5)
