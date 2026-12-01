"""A train-only WOE + LR example with a portable JSON scorecard."""
from __future__ import annotations
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression

import shared


DEFAULT_PARAMS = {"bins": 5, "smoothing": 0.5, "C": 1.0, "max_iter": 1000, "base_score": 600, "pdo": 20, "good_bad_odds": 20}


def _woe(groups, labels, count, smoothing):
    good, bad = [], []
    for index in range(count):
        selected = labels[np.asarray(groups) == index]
        good.append(int(np.sum(selected == 0)))
        bad.append(int(np.sum(selected == 1)))
    return np.log((np.array(good) + smoothing) / (sum(good) + smoothing * count) /
                  ((np.array(bad) + smoothing) / (sum(bad) + smoothing * count))).tolist()


def train(train_path: str | Path, validation_path: str | Path, target: str, features: list[str], output_dir: str | Path, *, id_column: str | None = None, time_column: str | None = None, params: dict | None = None) -> dict:
    train_frame, validation, y_train, y_validation, inputs = shared.development_inputs(train_path, validation_path, target, features, id_column, time_column)
    shared.empty_output(output_dir)
    settings = DEFAULT_PARAMS.copy()
    if params and set(params) - set(settings):
        raise ValueError(f"Unknown scorecard parameters: {sorted(set(params) - set(settings))}")
    settings.update(params or {})
    if not 2 <= settings["bins"] <= 50 or int(settings["bins"]) != settings["bins"] or settings["smoothing"] <= 0 or settings["C"] <= 0 or settings["max_iter"] < 1 or settings["pdo"] <= 0 or settings["good_bad_odds"] <= 0 or not all(np.isfinite(v) for v in settings.values()):
        raise ValueError("Invalid scorecard parameters")
    preprocess = {"method": "woe", "features": list(features), "columns": {}}
    for feature in features:
        if pd.api.types.is_numeric_dtype(train_frame[feature]):
            values = shared.numeric_values(train_frame[feature])
            finite = values[np.isfinite(values)]
            cuts = np.unique(np.quantile(finite, np.linspace(0, 1, int(settings["bins"]) + 1)[1:-1])).tolist() if len(finite) else []
            groups = np.searchsorted(cuts, values, side="right")
            groups[np.isnan(values)] = len(cuts) + 1
            weights = _woe(groups, y_train, len(cuts) + 2, settings["smoothing"])
            spec = {"kind": "numeric", "cuts": cuts, "woe": weights[:-1], "missing_woe": weights[-1]}
        else:
            keys = [shared.category_key(v) for v in train_frame[feature]]
            categories = sorted(set(keys))
            lookup = {key: index for index, key in enumerate(categories)}
            weights = _woe([lookup[key] for key in keys], y_train, len(categories), settings["smoothing"])
            spec = {"kind": "categorical", "mapping": dict(zip(categories, weights)), "unknown": 0.0}
        preprocess["columns"][feature] = spec
    x_train = shared.transform(train_frame, preprocess)
    classifier = LogisticRegression(C=settings["C"], max_iter=int(settings["max_iter"]), solver="lbfgs", random_state=42)
    classifier.fit(x_train, y_train)
    model = {"coef": classifier.coef_[0].tolist(), "intercept": float(classifier.intercept_[0]),
             "score_scale": {key: settings[key] for key in ("base_score", "pdo", "good_bad_odds")}}
    return shared.save_bundle(output_dir, "woe_lr", target, features, id_column, time_column, settings, inputs, preprocess, model,
                              shared.metrics(y_train, classifier.predict_proba(x_train)[:, 1]),
                              shared.metrics(y_validation, classifier.predict_proba(shared.transform(validation, preprocess))[:, 1]))


if __name__ == "__main__":
    shared.train_cli(train)
