"""Shared data checks and frozen-model prediction; no dependency on the Agent host."""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score, roc_curve


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def canonical(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":")).encode("utf8")


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, indent=2) + "\n", encoding="utf8")


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf8"))


def read_table(path: str | Path, id_column=None, time_column=None) -> tuple[pd.DataFrame, str]:
    path = Path(path).resolve()
    before = sha256_file(path)
    name = path.name.lower()
    # Preserve identifiers and textual dates rather than inferring lossy numbers.
    dtype = {column: "string" for column in (id_column, time_column) if column}
    if name.endswith((".csv", ".csv.gz", ".tsv", ".tsv.gz", ".txt")):
        frame = pd.read_csv(path, sep="\t" if name.endswith((".tsv", ".tsv.gz")) else ",", dtype=dtype or None)
    elif name.endswith(".parquet"):
        frame = pd.read_parquet(path)
    elif name.endswith((".xlsx", ".xls", ".xlsm")):
        frame = pd.read_excel(path, dtype=dtype or None)
    else:
        raise ValueError("Input must be an explicit CSV, TSV, Excel or Parquet table")
    if before != sha256_file(path):
        raise ValueError("Input checksum changed while reading the table")
    return frame, before


def validate_columns(frame, target, features, id_column=None, time_column=None):
    if not isinstance(features, list) or not features or any(not isinstance(f, str) or not f for f in features) or len(set(features)) != len(features):
        raise ValueError("Explicit feature names must be nonempty and unique")
    roles = [column for column in (target, id_column, time_column) if column]
    if len(set(roles)) != len(roles) or set(features) & set(roles):
        raise ValueError("Feature leakage: label, subject ID and time columns cannot be predictors")
    missing = set([*features, *roles]) - set(frame.columns)
    if missing or not frame.columns.is_unique or frame.empty:
        raise ValueError(f"Missing columns, duplicate columns or empty input: {sorted(missing)}")
    labels = pd.to_numeric(frame[target], errors="coerce")
    if labels.isna().any() or not labels.isin([0, 1]).all() or set(labels.unique()) != {0, 1}:
        raise ValueError("Binary labels must be nonmissing 0 and 1, with both classes in each evaluation split")
    return labels.to_numpy(dtype=np.int32)


def _cell(value):
    if pd.isna(value):
        return "<missing>"
    if isinstance(value, (int, float, np.integer, np.floating)):
        return format(float(value), ".17g")
    return str(value).strip()


def describe_split(frame, checksum, target, features, id_column=None, time_column=None):
    columns = [*features, target, *([id_column] if id_column else []), *([time_column] if time_column else [])]
    rows = sorted({hashlib.sha256(canonical([_cell(v) for v in row])).hexdigest() for row in frame[columns].itertuples(index=False, name=None)})
    subjects = []
    if id_column:
        values = frame[id_column]
        if values.isna().any() or values.astype(str).str.strip().eq("").any():
            raise ValueError("Subject IDs must be nonmissing and nonempty")
        subjects = sorted({hashlib.sha256(str(v).strip().encode("utf8")).hexdigest() for v in values})
    times = None
    if time_column:
        parsed = pd.to_datetime(frame[time_column].astype("string"), errors="coerce", utc=True, format="mixed")
        if parsed.isna().any():
            raise ValueError("Time values must be valid, nonmissing observation timestamps")
        times = {"min": parsed.min().isoformat(), "max": parsed.max().isoformat()}
    return {"sha256": checksum, "rows": len(frame), "subject_hashes": subjects, "row_hashes": rows, "time": times}


def assert_separate(earlier, later):
    if earlier["sha256"] == later["sha256"] or set(earlier["subject_hashes"]) & set(later["subject_hashes"]) or set(earlier["row_hashes"]) & set(later["row_hashes"]):
        raise ValueError("Split overlap: development and evaluation subjects/rows must be separate")
    if earlier["time"] and later["time"] and pd.Timestamp(earlier["time"]["max"]) >= pd.Timestamp(later["time"]["min"]):
        raise ValueError("Time ordering requires earlier split max < later split min")


def development_inputs(train_path, validation_path, target, features, id_column=None, time_column=None):
    train, train_sha = read_table(train_path, id_column, time_column)
    validation, validation_sha = read_table(validation_path, id_column, time_column)
    y_train = validate_columns(train, target, features, id_column, time_column)
    y_validation = validate_columns(validation, target, features, id_column, time_column)
    train_info = describe_split(train, train_sha, target, features, id_column, time_column)
    validation_info = describe_split(validation, validation_sha, target, features, id_column, time_column)
    assert_separate(train_info, validation_info)
    return train, validation, y_train, y_validation, {"train": train_info, "validation": validation_info}


def category_key(value):
    return "missing:" if pd.isna(value) else "value:" + str(value)


def numeric_values(series):
    return pd.to_numeric(series, errors="coerce").replace([np.inf, -np.inf], np.nan).to_numpy(dtype=np.float64, na_value=np.nan)


def transform(frame: pd.DataFrame, preprocess: dict) -> np.ndarray:
    missing = set(preprocess["features"]) - set(frame.columns)
    if missing:
        raise ValueError(f"Prediction feature columns missing: {sorted(missing)}")
    columns = []
    for feature in preprocess["features"]:
        spec = preprocess["columns"][feature]
        if spec["kind"] == "numeric":
            values = numeric_values(frame[feature])
            if preprocess["method"] == "woe":
                encoded = np.asarray(spec["woe"])[np.searchsorted(spec["cuts"], values, side="right")]
                encoded[np.isnan(values)] = spec["missing_woe"]
            else:
                encoded = np.where(np.isnan(values), spec["median"], values)
        else:
            keys = [category_key(v) for v in frame[feature]]
            encoded = np.array([spec["mapping"].get(key, spec["unknown"]) for key in keys])
        columns.append(encoded)
    dtype = np.float64 if preprocess["method"] == "woe" else np.float32
    result = np.column_stack(columns).astype(dtype)
    if not np.isfinite(result).all():
        raise ValueError("Encoded prediction features are not finite")
    return result


def metrics(labels, probability):
    probability = np.asarray(probability)
    if len(probability) != len(labels) or not np.isfinite(probability).all():
        raise ValueError("Prediction values are missing or nonfinite")
    fpr, tpr, _ = roc_curve(labels, probability)
    return {"auc": float(roc_auc_score(labels, probability)), "ks": float(np.max(tpr - fpr)), "rows": len(labels), "bad_rate": float(np.mean(labels))}


def compute_psi(expected, actual, *, bins: int = 10, eps: float = 1e-6) -> dict:
    if int(bins) != bins or bins < 1:
        raise ValueError("PSI bins must be a positive integer")
    exp_arr = np.asarray(expected, dtype=np.float64)
    act_arr = np.asarray(actual, dtype=np.float64)
    exp_arr = exp_arr[np.isfinite(exp_arr)]
    act_arr = act_arr[np.isfinite(act_arr)]
    if len(exp_arr) == 0 or len(act_arr) == 0:
        raise ValueError("PSI requires nonempty finite expected and actual arrays")
    edges = np.unique(np.quantile(exp_arr, np.linspace(0, 1, int(bins) + 1)))
    inner = edges[1:-1]
    exp_idx = np.searchsorted(inner, exp_arr, side="right")
    act_idx = np.searchsorted(inner, act_arr, side="right")
    n_bins = len(inner) + 1
    min_val = float(min(exp_arr.min(), act_arr.min()))
    max_val = float(max(exp_arr.max(), act_arr.max()))
    rows = []
    total_psi = 0.0
    for i in range(n_bins):
        low = min_val if i == 0 else float(inner[i - 1])
        high = max_val if i == n_bins - 1 else float(inner[i])
        exp_c = int(np.sum(exp_idx == i))
        act_c = int(np.sum(act_idx == i))
        exp_r = exp_c / len(exp_arr)
        act_r = act_c / len(act_arr)
        exp_p = max(exp_r, eps)
        act_p = max(act_r, eps)
        bin_psi = float((act_p - exp_p) * np.log(act_p / exp_p))
        total_psi += bin_psi
        rows.append({
            "label": f"[{low:.4g}, {high:.4g}{']' if i == n_bins - 1 else ')'}",
            "low": low,
            "high": high,
            "expected_count": exp_c,
            "actual_count": act_c,
            "expected_rate": float(exp_r),
            "actual_rate": float(act_r),
            "psi": bin_psi,
        })
    return {"psi": float(total_psi), "expected_rows": int(len(exp_arr)), "actual_rows": int(len(act_arr)), "bins": rows}


def score_bands(labels, probabilities, scores=None, *, bins: int = 10) -> list[dict]:
    if int(bins) != bins or bins < 1:
        raise ValueError("score_bands bins must be a positive integer")
    y = np.asarray(labels, dtype=np.int32)
    probs = np.asarray(probabilities, dtype=np.float64)
    axis = np.asarray(scores if scores is not None else probs, dtype=np.float64)
    if len(y) == 0 or len(probs) != len(y) or len(axis) != len(y) or not np.isfinite(axis).all():
        raise ValueError("score_bands inputs must be nonempty, matching length, and finite")
    edges = np.unique(np.quantile(axis, np.linspace(0, 1, int(bins) + 1)))
    inner = edges[1:-1]
    idx = np.searchsorted(inner, axis, side="right")
    n_bins = len(inner) + 1
    overall_bad = float(np.mean(y))
    cum_count = 0
    cum_bad = 0
    bands = []
    for i in range(n_bins):
        mask = idx == i
        count = int(np.sum(mask))
        if count == 0:
            continue
        low = float(edges[0] if i == 0 else inner[i - 1])
        high = float(edges[-1] if i == n_bins - 1 else inner[i])
        bad_count = int(np.sum(y[mask] == 1))
        bad_rate = float(bad_count / count)
        cum_count += count
        cum_bad += bad_count
        bands.append({
            "band": f"[{low:.2f}, {high:.2f}{']' if i == n_bins - 1 else ')'}",
            "low": low,
            "high": high,
            "count": count,
            "bad_count": bad_count,
            "bad_rate": bad_rate,
            "cumulative_bad_rate": float(cum_bad / cum_count),
            "lift": float(bad_rate / overall_bad) if overall_bad > 0 else 0.0,
        })
    return bands


def empty_output(output_dir):
    output = Path(output_dir).resolve()
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise FileExistsError("Use an empty output directory; frozen models and existing files cannot be overwritten")
    return output


def save_bundle(output_dir, model_type, target, features, id_column, time_column, params, inputs, preprocess, model, training_metrics, validation_metrics):
    output = empty_output(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    write_json(output / "preprocess.json", preprocess)
    if model_type == "woe_lr":
        write_json(output / "model.json", model)
    else:
        model.save_model(output / "model.json")
    manifest = {"schema_version": 1, "model_type": model_type, "target": target, "features": features,
                "id_column": id_column, "time_column": time_column, "params": params, "inputs": inputs,
                "training_metrics": training_metrics, "validation_metrics": validation_metrics,
                "frozen_at": datetime.now(timezone.utc).isoformat()}
    write_json(output / "manifest.json", manifest)
    hashes = {name: sha256_file(output / name) for name in ("manifest.json", "preprocess.json", "model.json")}
    model_sha = hashlib.sha256(canonical(hashes)).hexdigest()
    pending = output / "freeze.pending"
    write_json(pending, {"artifact_sha256": hashes, "model_sha256": model_sha})
    pending.replace(output / "freeze.json")
    return {**manifest, "model_dir": str(output), "model_sha256": model_sha}


def verify_bundle(model_dir):
    folder = Path(model_dir).resolve()
    freeze = read_json(folder / "freeze.json")
    hashes = {name: sha256_file(folder / name) for name in ("manifest.json", "preprocess.json", "model.json")}
    if freeze.get("artifact_sha256") != hashes or freeze.get("model_sha256") != hashlib.sha256(canonical(hashes)).hexdigest():
        raise ValueError("Frozen model checksum/hash mismatch; evaluation refused")
    return folder, read_json(folder / "manifest.json"), freeze["model_sha256"]


def predict(model_dir: str | Path, frame: pd.DataFrame) -> np.ndarray:
    folder, manifest, _ = verify_bundle(model_dir)
    x = transform(frame, read_json(folder / "preprocess.json"))
    if manifest["model_type"] == "woe_lr":
        model = read_json(folder / "model.json")
        linear = np.clip(x @ np.asarray(model["coef"]) + model["intercept"], -700, 700)
        return 1 / (1 + np.exp(-linear))
    if manifest["model_type"] == "xgboost":
        import xgboost as xgb
        booster = xgb.Booster(params={"nthread": 1})
        booster.load_model(folder / "model.json")
        return booster.predict(xgb.DMatrix(x))
    raise ValueError(f"Unknown saved model type: {manifest['model_type']}")


def score_from_probability(probability, scale):
    values = np.asarray(probability, dtype=np.float64)
    if not np.isfinite(values).all() or ((values < 0) | (values > 1)).any():
        raise ValueError("Default probabilities must be finite within [0, 1]")
    values = np.clip(values, 1e-12, 1 - 1e-12)
    return scale["base_score"] + scale["pdo"] / np.log(2) * (np.log((1 - values) / values) - np.log(scale["good_bad_odds"]))


def score(model_dir, frame):
    folder, manifest, _ = verify_bundle(model_dir)
    if manifest["model_type"] != "woe_lr":
        raise ValueError("Score scale is available only for the saved scorecard")
    return score_from_probability(predict(folder, frame), read_json(folder / "model.json")["score_scale"])


def evaluate(model_dir: str | Path, test_path: str | Path, target: str) -> dict:
    folder, manifest, model_sha = verify_bundle(model_dir)
    if target != manifest["target"]:
        raise ValueError("Evaluation label must match the frozen model target")
    frame, input_sha = read_table(test_path, manifest["id_column"], manifest["time_column"])
    labels = validate_columns(frame, target, manifest["features"], manifest["id_column"], manifest["time_column"])
    description = describe_split(frame, input_sha, target, manifest["features"], manifest["id_column"], manifest["time_column"])
    for earlier in manifest["inputs"].values():
        assert_separate(earlier, description)
    probability = predict(folder, frame)
    actual_metrics = metrics(labels, probability)
    predictions = pd.DataFrame({"row_index": np.arange(len(frame)), "bad_probability": probability, "actual_label": labels})
    if manifest["model_type"] == "woe_lr":
        predictions["score"] = score(folder, frame)
    csv = predictions.to_csv(index=False).encode("utf8")
    prediction_sha = hashlib.sha256(csv).hexdigest()
    evaluation_dir = folder / "evaluations" / input_sha
    receipt_path, prediction_path = evaluation_dir / "receipt.json", evaluation_dir / "predictions.csv"
    if receipt_path.exists():
        receipt = read_json(receipt_path)
        if receipt.get("model_sha256") != model_sha or receipt.get("input_sha256") != input_sha or receipt.get("metrics") != actual_metrics or receipt.get("prediction_sha256") != prediction_sha or not prediction_path.is_file() or sha256_file(prediction_path) != prediction_sha:
            raise ValueError("Saved evaluation receipt checksum or metrics mismatch")
        return {**receipt, "reused": True}
    evaluation_dir.mkdir(parents=True, exist_ok=True)
    prediction_path.write_bytes(csv)
    receipt = {"model_sha256": model_sha, "input_sha256": input_sha, "target": target, "metrics": actual_metrics,
               "prediction_sha256": prediction_sha, "evaluated_at": datetime.now(timezone.utc).isoformat(),
               "receipt_path": str(receipt_path), "prediction_path": str(prediction_path)}
    write_json(receipt_path, receipt)
    return {**receipt, "reused": False}


def evaluate_with_stability(model_dir: str | Path, test_path: str | Path, target: str, reference_probabilities=None) -> dict:
    result = evaluate(model_dir, test_path, target)
    preds = pd.read_csv(result["prediction_path"])
    bands = score_bands(
        preds["actual_label"].to_numpy(),
        preds["bad_probability"].to_numpy(),
        preds["score"].to_numpy() if "score" in preds.columns else None,
    )
    extra = {"score_bands": bands}
    if reference_probabilities is not None:
        extra["psi"] = compute_psi(reference_probabilities, preds["bad_probability"].to_numpy())
    return {**result, **extra}


def train_cli(train):
    parser = argparse.ArgumentParser(description="Train and freeze a model using explicit development inputs")
    parser.add_argument("--train", required=True)
    parser.add_argument("--validation", required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--features", required=True, help="Comma-separated predictor names")
    parser.add_argument("--output", required=True)
    parser.add_argument("--id-column")
    parser.add_argument("--time-column")
    args = parser.parse_args()
    result = train(args.train, args.validation, args.target, [f.strip() for f in args.features.split(",")], args.output, id_column=args.id_column, time_column=args.time_column)
    print(json.dumps({key: result[key] for key in ("model_dir", "model_sha256", "validation_metrics")}, ensure_ascii=False))
