"""A train-only numeric/category preprocessor and actual saved XGBoost booster."""
from __future__ import annotations
from pathlib import Path

import numpy as np
import pandas as pd
from xgboost import XGBClassifier

import shared


DEFAULT_PARAMS = {
    "n_estimators": 80,
    "max_depth": 3,
    "learning_rate": 0.08,
    "subsample": 0.9,
    "colsample_bytree": 0.9,
    "min_child_weight": 1.0,
    "reg_lambda": 1.0,
    "random_state": 42,
}


def train(train_path: str | Path, validation_path: str | Path, target: str, features: list[str], output_dir: str | Path, *, id_column: str | None = None, time_column: str | None = None, params: dict | None = None) -> dict:
    train_frame, validation, y_train, y_validation, inputs = shared.development_inputs(train_path, validation_path, target, features, id_column, time_column)
    shared.empty_output(output_dir)
    settings = DEFAULT_PARAMS.copy()
    allowed_extra = {"scale_pos_weight", "early_stopping_rounds"}
    if params and set(params) - (set(settings) | allowed_extra):
        raise ValueError(f"Unknown XGBoost parameters: {sorted(set(params) - (set(settings) | allowed_extra))}")
    settings.update(params or {})
    for key in DEFAULT_PARAMS:
        if not isinstance(settings[key], (int, float)) or not np.isfinite(settings[key]):
            raise ValueError("Invalid XGBoost parameters")
    if (settings["n_estimators"] < 1 or int(settings["n_estimators"]) != settings["n_estimators"]
            or not 1 <= settings["max_depth"] <= 16 or int(settings["max_depth"]) != settings["max_depth"]
            or settings["learning_rate"] <= 0 or not 0 < settings["subsample"] <= 1
            or not 0 < settings["colsample_bytree"] <= 1 or settings["min_child_weight"] < 0 or settings["reg_lambda"] < 0):
        raise ValueError("Invalid XGBoost parameters")
    if "scale_pos_weight" in settings:
        spw = settings["scale_pos_weight"]
        if not isinstance(spw, (int, float)) or isinstance(spw, bool) or not np.isfinite(spw) or spw <= 0:
            raise ValueError("Invalid XGBoost scale_pos_weight parameter")
    early_stopping = settings.get("early_stopping_rounds")
    if early_stopping is not None:
        if not isinstance(early_stopping, int) or isinstance(early_stopping, bool) or early_stopping < 1:
            raise ValueError("Invalid XGBoost early_stopping_rounds parameter")
    preprocess = {"method": "ordinal", "features": list(features), "columns": {}}
    for feature in features:
        if pd.api.types.is_numeric_dtype(train_frame[feature]):
            values = shared.numeric_values(train_frame[feature])
            spec = {"kind": "numeric", "median": float(np.nanmedian(values)) if np.isfinite(values).any() else 0.0}
        else:
            categories = sorted({shared.category_key(v) for v in train_frame[feature] if not pd.isna(v)})
            mapping = {key: index + 2 for index, key in enumerate(categories)}
            mapping["missing:"] = 1
            spec = {"kind": "categorical", "mapping": mapping, "unknown": 0}
        preprocess["columns"][feature] = spec
    classifier = XGBClassifier(**settings, n_jobs=1, tree_method="hist", objective="binary:logistic", eval_metric="logloss")
    x_train = shared.transform(train_frame, preprocess)
    x_val = shared.transform(validation, preprocess)
    if early_stopping is not None:
        classifier.fit(x_train, y_train, eval_set=[(x_val, y_validation)], verbose=False)
    else:
        classifier.fit(x_train, y_train)
    booster = classifier.get_booster()
    bundle = shared.save_bundle(output_dir, "xgboost", target, features, id_column, time_column, settings, inputs, preprocess, booster,
                                shared.metrics(y_train, classifier.predict_proba(x_train)[:, 1]),
                                shared.metrics(y_validation, classifier.predict_proba(x_val)[:, 1]))
    gain_raw = booster.get_score(importance_type="gain")
    weight_raw = booster.get_score(importance_type="weight")
    importance = []
    for idx, feature in enumerate(features):
        fkey = f"f{idx}"
        importance.append({
            "feature": feature,
            "gain": float(gain_raw.get(fkey, gain_raw.get(feature, 0.0))),
            "weight": float(weight_raw.get(fkey, weight_raw.get(feature, 0.0))),
        })
    importance.sort(key=lambda item: item["gain"], reverse=True)
    details = {"feature_importance": importance}
    if early_stopping is not None and hasattr(classifier, "best_iteration"):
        details["best_iteration"] = int(classifier.best_iteration)
    shared.write_json(Path(bundle["model_dir"]) / "xgboost_details.json", details)
    return bundle


if __name__ == "__main__":
    shared.train_cli(train)
