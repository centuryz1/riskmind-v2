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


def test_evaluation_saves_portable_paths_and_short_directory(modules, inputs, tmp_path):
    output = tmp_path / "scorecard"
    fit(modules, "train_scorecard", inputs, output)
    result = modules["shared"].evaluate(output, inputs["test"], "bad")
    saved = json.loads(Path(result["receipt_path"]).read_text(encoding="utf8"))
    for field in ("receipt_path", "prediction_path"):
        assert Path(result[field]).is_absolute() and Path(result[field]).is_file()
        assert not Path(saved[field]).is_absolute()
        assert (output / saved[field]).resolve() == Path(result[field])
    assert len(Path(result["prediction_path"]).relative_to(output).as_posix()) <= 45
    assert len(saved["input_sha256"]) == 64


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("model", ["train_scorecard", "train_xgboost"])
def test_copied_evaluation_reuses_receipt_at_current_root(modules, inputs, tmp_path, model, legacy):
    import shutil

    shared = modules["shared"]
    output = tmp_path / "original-model"
    fit(modules, model, inputs, output)
    original = shared.evaluate(output, inputs["test"], "bad")
    receipt_path = Path(original["receipt_path"])
    if legacy:
        legacy_dir = output / "evaluations" / original["input_sha256"]
        if receipt_path.parent != legacy_dir:
            legacy_dir.parent.mkdir(exist_ok=True)
            receipt_path.parent.rename(legacy_dir)
        receipt_path = legacy_dir / "receipt.json"
        saved = shared.read_json(receipt_path)
        shared.write_json(receipt_path, {**saved, "receipt_path": str(receipt_path),
                                        "prediction_path": str(legacy_dir / "predictions.csv")})
    copied = tmp_path / "copied-model"
    shutil.copytree(output, copied)
    copied_receipt = copied / receipt_path.relative_to(output)
    before = copied_receipt.read_bytes()
    timestamp = copied_receipt.stat().st_mtime_ns
    shutil.rmtree(output)

    reused = shared.evaluate(copied, inputs["test"], "bad")
    assert reused["reused"] is True
    for field in ("model_sha256", "input_sha256", "prediction_sha256", "metrics", "evaluated_at"):
        assert reused[field] == original[field]
    for field in ("receipt_path", "prediction_path"):
        path = Path(reused[field])
        assert path.is_relative_to(copied) and path.is_file()
    assert copied_receipt.read_bytes() == before
    assert copied_receipt.stat().st_mtime_ns == timestamp


def test_evaluation_avoids_windows_checkout_path_limit(modules, inputs, tmp_path):
    # A realistic case-root length makes the old two full-hash layout exceed MAX_PATH.
    root = tmp_path.parent / "portable-case"
    root = root / ("r" * max(1, 91 - len(str(root)) - 1))
    output = root / "workspace/scorecard/models" / ("a" * 32) / ("b" * 64)
    fit(modules, "train_scorecard", inputs, output)
    result = modules["shared"].evaluate(output, inputs["test"], "bad")
    legacy_prediction = output / "evaluations" / result["input_sha256"] / "predictions.csv"
    assert len(str(legacy_prediction)) >= 260
    assert len(str(Path(result["prediction_path"]))) < 260
    assert Path(result["prediction_path"]).is_file()


def test_evaluation_rejects_full_hash_collision_and_path_escape(modules, inputs, tmp_path):
    shared = modules["shared"]
    output = tmp_path / "scorecard"
    fit(modules, "train_scorecard", inputs, output)
    result = shared.evaluate(output, inputs["test"], "bad")
    receipt = Path(result["receipt_path"])
    original = receipt.read_bytes()
    saved = shared.read_json(receipt)
    collision = saved["input_sha256"][:16] + ("0" if saved["input_sha256"][16] != "0" else "1") + saved["input_sha256"][17:]
    shared.write_json(receipt, {**saved, "input_sha256": collision})
    with pytest.raises(ValueError, match="(?i)hash|checksum|校验"):
        shared.evaluate(output, inputs["test"], "bad")
    receipt.write_bytes(original)
    with pytest.raises(ValueError, match="(?i)path|路径"):
        shared.evaluation_paths(output, {**result, "prediction_path": "../outside/predictions.csv"})


def test_legacy_evaluation_migration_preserves_verified_content(modules, inputs, tmp_path):
    shared = modules["shared"]
    output = tmp_path / "scorecard"
    fit(modules, "train_scorecard", inputs, output)
    result = shared.evaluate(output, inputs["test"], "bad")
    old_dir = output / "evaluations" / result["input_sha256"]
    current_dir = Path(result["receipt_path"]).parent
    if current_dir != old_dir:
        old_dir.parent.mkdir(exist_ok=True)
        current_dir.rename(old_dir)
    saved = shared.read_json(old_dir / "receipt.json")
    shared.write_json(old_dir / "receipt.json", {**saved, "receipt_path": str(old_dir / "receipt.json"),
                                               "prediction_path": str(old_dir / "predictions.csv")})
    prediction_bytes = (old_dir / "predictions.csv").read_bytes()
    frozen_bytes = {name: (output / name).read_bytes() for name in ("freeze.json", "manifest.json", "model.json", "preprocess.json")}

    receipt_path, prediction_path = shared.evaluation_paths(output, result, migrate=True)
    migrated = shared.read_json(receipt_path)
    assert receipt_path.parent != old_dir and not old_dir.exists()
    assert prediction_path.read_bytes() == prediction_bytes
    assert all((output / name).read_bytes() == content for name, content in frozen_bytes.items())
    assert {k: v for k, v in migrated.items() if k not in ("receipt_path", "prediction_path")} == {
        k: v for k, v in saved.items() if k not in ("receipt_path", "prediction_path")}
    assert (output / migrated["receipt_path"]).resolve() == receipt_path
    assert (output / migrated["prediction_path"]).resolve() == prediction_path
    assert shared.evaluate(output, inputs["test"], "bad")["evaluated_at"] == result["evaluated_at"]


@pytest.mark.parametrize("damaged", ["predictions", "metrics", "model"])
def test_legacy_evaluation_migration_refuses_corruption_before_moving(modules, inputs, tmp_path, damaged):
    shared = modules["shared"]
    output = tmp_path / "scorecard"
    fit(modules, "train_scorecard", inputs, output)
    result = shared.evaluate(output, inputs["test"], "bad")
    short_dir = Path(result["receipt_path"]).parent
    old_dir = output / "evaluations" / result["input_sha256"]
    old_dir.parent.mkdir(exist_ok=True)
    short_dir.rename(old_dir)
    saved = shared.read_json(old_dir / "receipt.json")
    saved.update(receipt_path=str(old_dir / "receipt.json"), prediction_path=str(old_dir / "predictions.csv"))
    if damaged == "metrics":
        saved["metrics"]["auc"] = 1 - saved["metrics"]["auc"]
    shared.write_json(old_dir / "receipt.json", saved)
    if damaged == "predictions":
        with (old_dir / "predictions.csv").open("ab") as stream:
            stream.write(b"\n")
    if damaged == "model":
        with (output / "model.json").open("ab") as stream:
            stream.write(b" ")
    before = {p: p.read_bytes() for p in (old_dir / "receipt.json", old_dir / "predictions.csv", output / "model.json")}
    with pytest.raises(ValueError, match="(?i)hash|checksum|校验"):
        shared.evaluation_paths(output, result["input_sha256"], migrate=True)
    assert old_dir.is_dir() and not short_dir.exists()
    assert all(p.read_bytes() == content for p, content in before.items())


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


@pytest.fixture
def project_scope(tmp_path, inputs):
    from shutil import copyfile
    (tmp_path / "manifests").mkdir()
    (tmp_path / "inputs").mkdir()
    source = tmp_path / "inputs/dataset.csv"
    copyfile(inputs["train"], source)
    (tmp_path / "manifests/input-files.json").write_text(json.dumps({"files": [
        {"path": "inputs/dataset.csv", "sha256": hashlib.sha256(source.read_bytes()).hexdigest()}
    ]}))
    return {"sample_unit": "申请", "prediction_time": "申请日", "target": "bad",
            "label_definition": "1=满30天逾期，0=未达到", "performance_window": "放款后180天",
            "split_rule": "按观察日先训练后验证，主体不重叠", "id_column": "subject", "time_column": "observed",
            "excluded_features": ["sector"], "sources": {"label": "用户回答 #1", "split": "项目字典"}}


def test_scorecard_project_recovers_verified_baseline_without_fitting_again(modules, tmp_path, inputs, project_scope, monkeypatch):
    project = modules["scorecard_project"]
    assert project.resume(tmp_path)["next"] == "record_scope"
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    model = project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount", "utilization"])
    assert model["delivery_tool"] == "deliver_scorecard_baseline"
    recovered = project.resume(tmp_path)
    assert recovered["terms"] == project_scope and recovered["next"] == "verify_baseline"
    assert recovered["baseline"]["model_sha256"] == model["model_sha256"]
    with monkeypatch.context() as mp:
        mp.setattr(modules["train_scorecard"].LogisticRegression, "fit", lambda *a: pytest.fail("unexpected refit"))
        reused = project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount", "utilization"], params={"C": 1})
        assert reused["reused"] and reused["delivery_tool"] == model["delivery_tool"]
        verified = project.verify_baseline(tmp_path, rev)
    preds = pd.read_csv(tmp_path / verified["predictions"])
    assert len(preds) == 60
    assert verified["metrics"]["auc"] == pytest.approx(roc_auc_score(preds.actual_label, preds.bad_probability))
    assert project.resume(tmp_path)["next"] == "deliver"
    assert project.verify_baseline(tmp_path, rev)["reused"]
    (tmp_path / verified["predictions"]).write_text("damaged")
    assert project.resume(tmp_path)["next"] == "verify_baseline"
    assert not project.verify_baseline(tmp_path, rev)["reused"]


def test_oot_project_saves_case_relative_evaluation_paths(modules, tmp_path, inputs, project_scope, monkeypatch):
    project = modules["scorecard_project"]
    monkeypatch.setattr(project, "_chart_saver", None)
    revision = project.record_scope(tmp_path, project_scope)["revision"]
    model = project.baseline(tmp_path, revision, inputs["train"], inputs["validation"], ["amount", "utilization"])
    project.verify_baseline(tmp_path, revision)
    immediate = project.evaluate_oot(tmp_path, revision, inputs["test"])
    state = json.loads((tmp_path / "workspace/scorecard/project.json").read_text(encoding="utf8"))
    saved = state["versions"][revision]["oot_evaluation"]
    on_disk = json.loads((tmp_path / model["path"] / "oot-report.json").read_text(encoding="utf8"))
    assert on_disk == saved
    assert Path(immediate["prediction_path"]).is_file()
    for field in ("receipt_path", "prediction_path"):
        assert not Path(saved[field]).is_absolute()
        assert (tmp_path / saved[field]).is_file()


@pytest.mark.parametrize("legacy", [False, True])
def test_copied_scorecard_project_reuses_oot_and_exports_checked_predictions(modules, tmp_path, inputs, project_scope, monkeypatch, legacy):
    import shutil
    import matplotlib.pyplot as plt

    project = modules["scorecard_project"]
    monkeypatch.setattr(project, "_chart_saver", None)
    revision = project.record_scope(tmp_path, project_scope)["revision"]
    project.baseline(tmp_path, revision, inputs["train"], inputs["validation"], ["amount", "utilization"])
    project.verify_baseline(tmp_path, revision)
    original = project.evaluate_oot(tmp_path, revision, inputs["test"])
    if legacy:
        state_path = tmp_path / "workspace/scorecard/project.json"
        state = modules["shared"].read_json(state_path)
        model_dir = tmp_path / state["versions"][revision]["baseline"]["path"]
        legacy_dir = model_dir / "evaluations" / original["input_sha256"]
        legacy_dir.parent.mkdir(exist_ok=True)
        Path(original["receipt_path"]).parent.rename(legacy_dir)
        legacy_paths = {"receipt_path": str(legacy_dir / "receipt.json"),
                        "prediction_path": str(legacy_dir / "predictions.csv")}
        receipt = modules["shared"].read_json(legacy_dir / "receipt.json")
        modules["shared"].write_json(legacy_dir / "receipt.json", {**receipt, **legacy_paths})
        legacy_report = {**original, **legacy_paths}
        modules["shared"].write_json(model_dir / "oot-report.json", legacy_report)
        state["versions"][revision]["oot_evaluation"] = legacy_report
        modules["shared"].write_json(state_path, state)
    copied = tmp_path.parent / f"copied-scorecard-case-{legacy}"
    shutil.copytree(tmp_path, copied)
    shutil.rmtree(tmp_path)

    def save_chart(name, title, *, fig, key, caption="", category=""):
        plt.close(fig)
        return name

    monkeypatch.setattr(project, "_chart_saver", save_chart)
    assert len(project.publish_charts(copied, revision)) == 6
    exported = project.export_report(copied, revision)
    cutoff = pd.read_csv(copied / exported["cutoff_path"])
    assert set(cutoff["split"]) == {"dev", "oot"}
    reused = project.evaluate_oot(copied, revision, "test.csv")
    assert reused["reused"] is True
    assert reused["evaluated_at"] == original["evaluated_at"]
    assert reused["metrics"] == original["metrics"]
    predictions = Path(reused["prediction_path"])
    predictions.write_bytes(predictions.read_bytes() + b"\n")
    with pytest.warns(UserWarning, match="(?i)hash|checksum|校验"):
        with pytest.raises(ValueError, match="(?i)hash|checksum|校验"):
            project.export_report(copied, revision)


def test_scorecard_publishes_development_and_oot_charts_at_their_checkpoints(modules, tmp_path, inputs, project_scope, monkeypatch):
    import matplotlib.pyplot as plt

    project = modules["scorecard_project"]
    charts = {}
    captions = {}
    categories = {}
    def save_chart(name, title, *, fig, key, caption="", category=""):
        charts.setdefault(key, title)
        captions.setdefault(key, caption)
        categories.setdefault(key, category)
        plt.close(fig)
        return name

    monkeypatch.setattr(project, "_chart_saver", save_chart, raising=False)
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount", "utilization"])
    project.verify_baseline(tmp_path, rev)
    assert list(charts.values()) == ["开发验证 · ROC 与 KS", "开发验证 · 分档坏率与分数分布", "模型解释 · 特征贡献与 WOE 分箱"]
    project.evaluate_oot(tmp_path, rev, inputs["test"])
    assert list(charts.values())[3:] == ["独立 OOT · ROC 与 KS", "独立 OOT · 分档坏率与分数分布", "跨期稳定性 · 分布与 PSI"]
    assert len(charts) == 6
    assert all(captions[k] for k in charts)
    assert all(categories[k] == "review" for k in charts)

    # export_report creates illustrated report + scale CSV + cutoff CSV
    report = project.export_report(tmp_path, rev)
    assert (tmp_path / report["scale_path"]).is_file()
    assert (tmp_path / report["cutoff_path"]).is_file()
    assert "BASE_POINTS" in (tmp_path / report["scale_path"]).read_text(encoding="utf-8-sig")
    assert "approval_rate" in (tmp_path / report["cutoff_path"]).read_text(encoding="utf-8-sig")

    # Legacy 4-arg save_chart mock without caption/category parameter remains supported
    legacy_charts = {}
    def legacy_save_chart(name, title, *, fig, key):
        legacy_charts.setdefault(key, title)
        plt.close(fig)
        return name

    monkeypatch.setattr(project, "_chart_saver", legacy_save_chart, raising=False)
    (tmp_path / "scratch/charts/index.json").unlink(missing_ok=True)
    published = project.publish_charts(tmp_path, rev)
    assert len(published) == 6
    assert len(legacy_charts) == 6


def test_scorecard_report_images_resolve_relative_to_report(modules, tmp_path, inputs, project_scope, monkeypatch):
    import re
    import matplotlib.pyplot as plt

    project = modules["scorecard_project"]
    monkeypatch.setattr(project, "_chart_saver", None)
    revision = project.record_scope(tmp_path, project_scope)["revision"]
    model = project.baseline(tmp_path, revision, inputs["train"], inputs["validation"], ["amount", "utilization"])
    project.verify_baseline(tmp_path, revision)

    chart_dir = tmp_path / "scratch/charts"
    chart_dir.mkdir(parents=True)
    chart_path = chart_dir / "fixture.png"
    plt.imsave(chart_path, np.zeros((2, 2, 3)))
    (chart_dir / "index.json").write_text(json.dumps([{
        "key": f"scorecard:{revision}:{model['model_sha256']}:dev:roc-ks:fixture",
        "filename": chart_path.name,
        "title": "Development ROC and KS",
    }]), encoding="utf8")

    exported = project.export_report(tmp_path, revision)
    report_path = tmp_path / exported["report_path"]
    references = re.findall(r"!\[[^\]]*\]\(([^)]+)\)", report_path.read_text(encoding="utf8"))
    assert len(references) == 1
    resolved_image = (report_path.parent / references[0]).resolve()
    assert resolved_image.is_file()
    assert resolved_image == chart_path.resolve()


def test_project_comparison_requires_question_and_reuses_budget(modules, tmp_path, inputs, project_scope):
    project = modules["scorecard_project"]
    rev = project.record_scope(tmp_path, project_scope, comparison_budget=1)["revision"]
    base = project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
    with pytest.raises(ValueError, match="问题"):
        project.compare(tmp_path, rev, "", ["utilization"])
    project.verify_baseline(tmp_path, rev)
    with pytest.raises(ValueError, match="排除"):
        project.compare(tmp_path, rev, "行业有增量吗", ["sector"])
    trial = project.compare(tmp_path, rev, "额度使用率有增量吗", ["amount", "utilization"])
    assert trial["baseline_sha256"] == base["model_sha256"]
    assert project.compare(tmp_path, rev, "核对已有对照", ["amount", "utilization"])["reused"]
    with pytest.raises(ValueError, match="预算"):
        project.compare(tmp_path, rev, "更强正则化是否稳定", ["amount"], params={"C": 0.25})
    assert len(project.resume(tmp_path)["comparisons"]) == 1


def test_project_scope_revision_and_input_changes_invalidate_old_model(modules, tmp_path, inputs, project_scope):
    project = modules["scorecard_project"]
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    base = project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
    revised = project.record_scope(tmp_path, {**project_scope, "performance_window": "放款后90天"}, previous=rev)
    assert revised["revision"] != rev and revised["baseline"] is None
    assert (tmp_path / base["path"] / "freeze.json").is_file()
    with pytest.raises(ValueError, match="版本"):
        project.verify_baseline(tmp_path, rev)
    with pytest.raises(ValueError, match="版本"):
        project.record_scope(tmp_path, project_scope, previous="outdated")
    inputs["validation"].write_text("changed split")
    (tmp_path / "inputs/dataset.csv").write_text("changed input")
    assert project.resume(tmp_path)["next"] == "review_inputs"


def test_project_rejects_missing_terms_and_changed_split(modules, tmp_path, inputs, project_scope):
    project = modules["scorecard_project"]
    with pytest.raises(ValueError, match="performance_window"):
        project.record_scope(tmp_path, {**project_scope, "performance_window": " "})
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
    inputs["validation"].write_text("unrelated rows")
    assert project.resume(tmp_path)["next"] == "review_splits"
    with pytest.raises(ValueError, match="划分"):
        project.verify_baseline(tmp_path, rev)


def test_project_failed_baseline_can_be_corrected_and_answer_evidence_is_checked(modules, tmp_path, inputs, project_scope):
    project = modules["scorecard_project"]
    answers = tmp_path / "runtime/agent-interactions.json"
    answers.parent.mkdir()
    answers.write_text(json.dumps({"sessions": {"s1": {"requests": {"q1": {
        "status": "answered", "answers": {"event": "30天逾期，180天内观察"}}}}}}), encoding="utf8")
    source = {"session_id": "s1", "request_id": "q1", "question_id": "event", "quote": "90天"}
    terms = {**project_scope, "sources": {"label_definition": source}}
    with pytest.raises(ValueError, match="回答"):
        project.record_scope(tmp_path, terms)
    source["quote"] = "30天逾期，180天内观察"
    rev = project.record_scope(tmp_path, terms)["revision"]
    with pytest.raises(ValueError):
        project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["missing_field"])
    assert project.resume(tmp_path)["next"] == "review_baseline"
    assert project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])["model_sha256"]
    newer = project.record_scope(tmp_path, {**terms, "split_rule": "新的训练与开发验证期间"}, previous=rev)
    assert newer["changed_fields"] == ["split_rule"]
    assert newer["previous_revision"] == rev


def test_adopt_matching_existing_bundle_without_fitting_and_keep_original(modules, tmp_path, inputs, project_scope, monkeypatch):
    import shutil
    project = modules["scorecard_project"]
    old = tmp_path / "workspace/models/legacy-baseline"
    fitted = modules["train_scorecard"].train(inputs["train"], inputs["validation"], "bad", ["amount"], old,
                                               id_column="subject", time_column="observed")
    assert "workspace/models/legacy-baseline" in project.resume(tmp_path)["existing_model_paths"]
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    monkeypatch.setattr(modules["train_scorecard"].LogisticRegression, "fit", lambda *a: pytest.fail("unexpected fit"))
    with pytest.raises(ValueError, match="已有模型"):
        project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["utilization"], existing_model=old)
    reused = project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"], existing_model=old)
    assert reused["reused"] and reused["model_sha256"] == fitted["model_sha256"]
    assert (old / "freeze.json").is_file()
    shutil.rmtree(tmp_path / reused["path"])
    with pytest.raises(ValueError, match="冻结模型缺失"):
        project.resume(tmp_path)


def test_unverified_baseline_precedes_additional_experiments(modules, tmp_path, inputs, project_scope):
    project = modules["scorecard_project"]
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
    with pytest.raises(ValueError, match="先核验"):
        project.compare(tmp_path, rev, "增加额度使用率是否改善", ["amount", "utilization"])
    assert project.resume(tmp_path)["remaining_comparisons"] == 1


@pytest.mark.parametrize("comparison", [False, True])
def test_interrupted_frozen_fit_is_published_without_refit(modules, tmp_path, inputs, project_scope, monkeypatch, comparison):
    project = modules["scorecard_project"]
    trainer = modules["train_scorecard"]
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    def run():
        if comparison:
            return project.compare(tmp_path, rev, "使用率是否有增量", ["amount", "utilization"])
        return project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
    if comparison:
        project.baseline(tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
        project.verify_baseline(tmp_path, rev)
    freeze = trainer.train
    saved = []
    def interrupt_after_freezing(*args, **kwargs):
        saved.append(freeze(*args, **kwargs)["model_sha256"])
        raise KeyboardInterrupt()
    with monkeypatch.context() as mp:
        mp.setattr(trainer, "train", interrupt_after_freezing)
        with pytest.raises(KeyboardInterrupt):
            run()
    state = project.resume(tmp_path)
    if comparison:
        assert state["next"] == "resume_comparison" and state["remaining_comparisons"] == 0
    monkeypatch.setattr(trainer, "train", lambda *args, **kwargs: pytest.fail("refitted existing frozen bundle"))
    recovered = run()
    assert recovered["reused"] and recovered["model_sha256"] == saved[0]
    assert project.resume(tmp_path)["next"] == ("deliver" if comparison else "verify_baseline")


def test_interrupted_model_adoption_recovers_saved_source(modules, tmp_path, inputs, project_scope, monkeypatch):
    project = modules["scorecard_project"]
    trainer = modules["train_scorecard"]
    old = tmp_path / "workspace/legacy"
    fitted = trainer.train(inputs["train"], inputs["validation"], "bad", ["amount"], old,
                           id_column="subject", time_column="observed")
    rev = project.record_scope(tmp_path, project_scope)["revision"]
    args = (tmp_path, rev, inputs["train"], inputs["validation"], ["amount"])
    with monkeypatch.context() as mp:
        def interrupt_copy(*args, **kwargs):
            raise OSError("copy interrupted")
        mp.setattr(project.shutil, "copyfile", interrupt_copy)
        with pytest.raises(OSError, match="copy interrupted"):
            project.baseline(*args, existing_model=old)
    monkeypatch.setattr(trainer, "train", lambda *args, **kwargs: pytest.fail("refitted existing independent model"))
    recovered = project.baseline(*args)
    assert recovered["reused"] and recovered["model_sha256"] == fitted["model_sha256"]


def test_changed_label_window_requires_review_when_reusing_identical_splits(modules, tmp_path, inputs, project_scope):
    project = modules["scorecard_project"]
    original = project.record_scope(tmp_path, project_scope)["revision"]
    args = (inputs["train"], inputs["validation"], ["amount"])
    first = project.baseline(tmp_path, original, *args)
    current = project.record_scope(tmp_path, {**project_scope, "performance_window": "放款后90天"}, previous=original)["revision"]
    with pytest.raises(ValueError, match="切分"):
        project.baseline(tmp_path, current, *args)
    assert project.resume(tmp_path)["baseline"] is None
    # A shorter window can produce identical labels. Keep the evidence for that decision.
    reason = "已用逐笔还款记录按90天重算，训练与验证样本的标签均一致"
    reused = project.baseline(tmp_path, current, *args, existing_model=first["path"], split_reuse_reason=reason)
    assert reused["reused"] and reused["model_sha256"] == first["model_sha256"]
    assert project.resume(tmp_path)["split_reuse_reason"] == reason
    assert (tmp_path / first["path"] / "freeze.json").is_file()
