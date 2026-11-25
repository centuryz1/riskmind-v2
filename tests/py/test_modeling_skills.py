"""Optional models must use honest split boundaries and saved, reusable artifacts."""
import hashlib
import importlib
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from sklearn.metrics import roc_auc_score, roc_curve

PACK = Path(__file__).resolve().parents[2] / "capabilities/tabular-risk-modeling"
FEATURES = ["amount", "utilization", "sector"]


@pytest.fixture
def modules():
    class Resources:
        def __getitem__(self, name):
            assert (PACK / "scripts" / f"{name}.py").is_file(), f"Modeling resource {name} is missing"
            return importlib.import_module(name)

    sys.path.insert(0, str(PACK / "scripts"))
    try:
        yield Resources()
    finally:
        sys.path.remove(str(PACK / "scripts"))


@pytest.fixture
def inputs(tmp_path):
    rng = np.random.default_rng(41)
    n = 300
    utilization = rng.uniform(0, 1, n)
    amount = rng.normal(500, 80, n)
    probability = 1 / (1 + np.exp(-(-2.2 + 3 * utilization + (amount - 500) / 120)))
    frame = pd.DataFrame({"subject": [f"customer-{i}" for i in range(n)], "observed": pd.date_range("2022-01-01", periods=n).astype(str),
                          "amount": amount, "utilization": utilization, "sector": rng.choice(["trade", "services"], n),
                          "bad": rng.binomial(1, probability)})
    frame.loc[5:12, "amount"] = np.nan
    paths = {}
    for name, part in (("train", frame.iloc[:180]), ("validation", frame.iloc[180:240]), ("test", frame.iloc[240:])):
        paths[name] = tmp_path / f"{name}.csv"
        part.to_csv(paths[name], index=False)
    return paths


def fit(modules, model, inputs, output, **extra):
    return modules[model].train(inputs["train"], inputs["validation"], "bad", FEATURES, output,
                              id_column="subject", time_column="observed", **extra)


@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
@pytest.mark.parametrize("forbidden", ["bad", "subject", "observed"])
def test_rejects_label_subject_and_time_predictors(modules, inputs, tmp_path, model, forbidden):
    with pytest.raises(ValueError, match="(?i)feature|特征"):
        modules[model].train(inputs["train"], inputs["validation"], "bad", [*FEATURES, forbidden], tmp_path / model,
                             id_column="subject", time_column="observed")
    assert not (tmp_path / model).exists()


@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
@pytest.mark.parametrize("invalid", [2, 0.5, None, "unknown"])
def test_rejects_invalid_binary_labels(modules, inputs, tmp_path, model, invalid):
    frame = pd.read_csv(inputs["train"])
    frame["bad"] = frame["bad"].astype(object)
    frame.loc[0, "bad"] = invalid
    frame.to_csv(inputs["train"], index=False)
    with pytest.raises(ValueError, match="label|标签"):
        fit(modules, model, inputs, tmp_path / model)


@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
def test_rejects_overlapping_subjects_and_inverted_time(modules, inputs, tmp_path, model):
    validation = pd.read_csv(inputs["validation"])
    original = validation.copy()
    validation.loc[0, "subject"] = pd.read_csv(inputs["train"]).loc[0, "subject"]
    validation.to_csv(inputs["validation"], index=False)
    with pytest.raises(ValueError, match="overlap|重叠"):
        fit(modules, model, inputs, tmp_path / model)
    original.loc[0, "observed"] = "2020-01-01"
    original.to_csv(inputs["validation"], index=False)
    with pytest.raises(ValueError, match="(?i)time|时间"):
        fit(modules, model, inputs, tmp_path / model)


@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
def test_validation_extremes_never_change_fitted_preprocessing(modules, inputs, tmp_path, model):
    first, second = tmp_path / f"{model}-first", tmp_path / f"{model}-second"
    fit(modules, model, inputs, first)
    validation = pd.read_csv(inputs["validation"])
    validation["amount"] = 1e12
    validation["sector"] = "only-validation"
    validation.to_csv(inputs["validation"], index=False)
    fit(modules, model, inputs, second)
    assert json.loads((first / "preprocess.json").read_text()) == json.loads((second / "preprocess.json").read_text())
    fresh = pd.read_csv(inputs["test"])
    fresh["sector"] = "unseen"
    fresh["amount"] = np.nan
    probabilities = modules["shared"].predict(first, fresh)
    assert len(probabilities) == len(fresh) and np.isfinite(probabilities).all()
    assert ((probabilities >= 0) & (probabilities <= 1)).all()


@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
def test_saved_models_predict_consistently_and_metrics_are_recomputed(modules, inputs, tmp_path, model):
    output = tmp_path / model
    result = fit(modules, model, inputs, output)
    validation = pd.read_csv(inputs["validation"])
    probabilities = modules["shared"].predict(output, validation)
    assert result["validation_metrics"]["auc"] == pytest.approx(roc_auc_score(validation.bad, probabilities))
    fpr, tpr, _ = roc_curve(validation.bad, probabilities)
    assert result["validation_metrics"]["ks"] == pytest.approx(np.max(tpr - fpr))
    assert result["inputs"]["train"]["sha256"] == hashlib.sha256(inputs["train"].read_bytes()).hexdigest()
    preprocess = json.loads((output / "preprocess.json").read_text())
    x = modules["shared"].transform(validation, preprocess)
    if model == "train_scorecard":
        saved = json.loads((output / "model.json").read_text())
        independent = 1 / (1 + np.exp(-(x @ np.array(saved["coef"]) + saved["intercept"])))
    else:
        import xgboost as xgb
        saved = xgb.Booster()
        saved.load_model(output / "model.json")
        independent = saved.predict(xgb.DMatrix(x))
    np.testing.assert_allclose(probabilities, independent, rtol=1e-6, atol=1e-8)
    assert len(result["model_sha256"]) == 64


def test_scorecard_scale_has_lower_scores_for_higher_default_probability(modules, inputs, tmp_path):
    output = tmp_path / "scorecard"
    fit(modules, "train_scorecard", inputs, output)
    frame = pd.read_csv(inputs["test"])
    probabilities = modules["shared"].predict(output, frame)
    scores = modules["shared"].score(output, frame)
    order = np.argsort(probabilities)
    assert np.all(np.diff(scores[order]) <= 1e-9)
    scale = json.loads((output / "model.json").read_text())["score_scale"]
    base_pd = 1 / (1 + scale["good_bad_odds"])
    doubled_good_odds_pd = 1 / (1 + 2 * scale["good_bad_odds"])
    points = modules["shared"].score_from_probability(np.array([base_pd, doubled_good_odds_pd]), scale)
    np.testing.assert_allclose(points, [scale["base_score"], scale["base_score"] + scale["pdo"]])


@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
def test_final_evaluation_is_frozen_isolated_and_reuses_unchanged_receipt(modules, inputs, tmp_path, model):
    output = tmp_path / model
    fitted = fit(modules, model, inputs, output)
    shared = modules["shared"]
    first = shared.evaluate(output, inputs["test"], "bad")
    receipt = Path(first["receipt_path"])
    timestamp, content = receipt.stat().st_mtime_ns, receipt.read_bytes()
    second = shared.evaluate(output, inputs["test"], "bad")
    assert second["reused"] is True and receipt.stat().st_mtime_ns == timestamp and receipt.read_bytes() == content
    assert first["model_sha256"] == fitted["model_sha256"]
    test_frame = pd.read_csv(inputs["test"])
    predictions = shared.predict(output, test_frame)
    assert first["metrics"]["auc"] == pytest.approx(roc_auc_score(test_frame.bad, predictions))
    assert Path(first["prediction_path"]).is_file()
    with pytest.raises(ValueError, match="overlap|重叠"):
        shared.evaluate(output, inputs["train"], "bad")
    overlapping = test_frame.copy()
    overlapping.loc[0, "subject"] = "customer-1"
    overlapping.to_csv(inputs["test"], index=False)
    with pytest.raises(ValueError, match="overlap|重叠"):
        shared.evaluate(output, inputs["test"], "bad")
    test_frame.loc[0, "observed"] = "2020-01-01"
    test_frame.to_csv(inputs["test"], index=False)
    with pytest.raises(ValueError, match="(?i)time|时间"):
        shared.evaluate(output, inputs["test"], "bad")
    (output / "model.json").write_bytes((output / "model.json").read_bytes() + b" ")
    with pytest.raises(ValueError, match="hash|checksum|冻结|校验"):
        shared.evaluate(output, inputs["test"], "bad")


def test_frozen_outputs_are_not_overwritten_by_retraining(modules, inputs, tmp_path):
    output = tmp_path / "frozen"
    fit(modules, "train_scorecard", inputs, output)
    before = (output / "model.json").read_bytes()
    with pytest.raises((ValueError, FileExistsError), match="empty|frozen|空|冻结"):
        fit(modules, "train_scorecard", inputs, output, params={"C": 0.5})
    assert (output / "model.json").read_bytes() == before


def test_demo_actually_trains_both_models_on_the_same_three_splits(modules, tmp_path):
    output = tmp_path / "demo"
    result = modules["demo"].run(output)
    assert result["synthetic"] is True
    assert set(result["models"]) == {"scorecard", "xgboost"}
    for name, model in result["models"].items():
        folder = Path(model["model_dir"])
        assert (folder / "model.json").is_file() and (folder / "freeze.json").is_file()
        assert model["inputs"]["train"]["sha256"] == result["splits"]["train"]["sha256"]
        assert model["inputs"]["validation"]["sha256"] == result["splits"]["validation"]["sha256"]
        frame = pd.read_csv(result["splits"]["test"]["path"])
        probabilities = modules["shared"].predict(folder, frame)
        assert model["test"]["metrics"]["auc"] == pytest.approx(roc_auc_score(frame.defaulted, probabilities))
        assert model["test"]["input_sha256"] == result["splits"]["test"]["sha256"]
        assert np.isfinite(model["test"]["metrics"]["ks"])
    assert (output / "report.md").is_file()
