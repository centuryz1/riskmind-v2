"""A train-only WOE + LR example with a portable JSON scorecard."""
from __future__ import annotations
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.tree import DecisionTreeClassifier

import shared


DEFAULT_PARAMS = {"bins": 5, "smoothing": 0.5, "C": 1.0, "max_iter": 1000, "base_score": 600, "pdo": 20, "good_bad_odds": 20}


def _bin_stats(groups, labels, count, smoothing):
    good, bad = [], []
    for index in range(count):
        selected = labels[np.asarray(groups) == index]
        good.append(int(np.sum(selected == 0)))
        bad.append(int(np.sum(selected == 1)))
    good_arr = np.asarray(good, dtype=np.float64)
    bad_arr = np.asarray(bad, dtype=np.float64)
    good_dist = (good_arr + smoothing) / (good_arr.sum() + smoothing * count)
    bad_dist = (bad_arr + smoothing) / (bad_arr.sum() + smoothing * count)
    woe = np.log(good_dist / bad_dist)
    iv_contrib = (good_dist - bad_dist) * woe
    return good, bad, woe.tolist(), iv_contrib.tolist()


def _woe(groups, labels, count, smoothing):
    return _bin_stats(groups, labels, count, smoothing)[2]


def _tree_cuts(finite: np.ndarray, y_finite: np.ndarray, max_bins: int) -> list[float]:
    if len(np.unique(finite)) <= 1 or len(np.unique(y_finite)) < 2:
        return []
    min_leaf = max(5, int(len(y_finite) * 0.05))
    if len(y_finite) < min_leaf * 2:
        min_leaf = max(1, len(y_finite) // max(2, max_bins))
    tree = DecisionTreeClassifier(max_leaf_nodes=int(max_bins), min_samples_leaf=min_leaf, random_state=42)
    tree.fit(finite.reshape(-1, 1), y_finite)
    thresholds = tree.tree_.threshold[tree.tree_.children_left != -1]
    return sorted({float(t) for t in thresholds if np.isfinite(t)})


def _monotonic_cuts(values: np.ndarray, y_train: np.ndarray, cuts: list[float], smoothing: float) -> list[float]:
    current = list(cuts)
    mask = np.isfinite(values)
    finite = values[mask]
    y_fin = y_train[mask]
    if len(current) == 0 or len(finite) == 0:
        return current
    while len(current) > 0:
        groups = np.searchsorted(current, finite, side="right")
        good, bad, woes, _ = _bin_stats(groups, y_fin, len(current) + 1, smoothing)
        totals = [g + b for g, b in zip(good, bad)]
        rates = [(b / t if t > 0 else 0.0) for b, t in zip(bad, totals)]
        direction = 1 if rates[-1] >= rates[0] else -1
        diffs = [(rates[i + 1] - rates[i]) * direction for i in range(len(rates) - 1)]
        if all(d >= -1e-12 for d in diffs):
            break
        bad_idx = min(range(len(diffs)), key=lambda i: (diffs[i], totals[i] + totals[i + 1]))
        current.pop(bad_idx)
    return current


def _compute_vifs(x_train: np.ndarray) -> list[float | None]:
    n_samples, n_features = x_train.shape
    if n_features < 2 or n_samples <= n_features:
        return [None] * n_features
    vifs: list[float | None] = []
    for j in range(n_features):
        y = x_train[:, j]
        var = float(np.var(y))
        if var <= 1e-12:
            vifs.append(None)
            continue
        others = np.delete(x_train, j, axis=1)
        design = np.column_stack([np.ones(n_samples, dtype=np.float64), others])
        coef, *_ = np.linalg.lstsq(design, y, rcond=None)
        resid = y - design @ coef
        ss_res = float(np.sum(resid ** 2))
        ss_tot = float(np.sum((y - np.mean(y)) ** 2))
        r2 = 1.0 - (ss_res / ss_tot) if ss_tot > 1e-12 else 1.0
        if r2 >= 1.0 - 1e-9:
            vifs.append(None)
        else:
            vifs.append(float(1.0 / max(1e-9, 1.0 - r2)))
    return vifs


def train(train_path: str | Path, validation_path: str | Path, target: str, features: list[str], output_dir: str | Path, *, id_column: str | None = None, time_column: str | None = None, params: dict | None = None) -> dict:
    train_frame, validation, y_train, y_validation, inputs = shared.development_inputs(train_path, validation_path, target, features, id_column, time_column)
    shared.empty_output(output_dir)
    settings = DEFAULT_PARAMS.copy()
    allowed_extra = {"binning", "monotonic"}
    if params and set(params) - (set(settings) | allowed_extra):
        raise ValueError(f"Unknown scorecard parameters: {sorted(set(params) - (set(settings) | allowed_extra))}")
    binning = (params or {}).get("binning", "quantile")
    monotonic = (params or {}).get("monotonic", False)
    if binning not in ("quantile", "tree") or not isinstance(monotonic, bool):
        raise ValueError("Invalid scorecard binning or monotonic parameter")
    settings.update(params or {})
    numeric_keys = set(DEFAULT_PARAMS)
    if (not 2 <= settings["bins"] <= 50 or int(settings["bins"]) != settings["bins"] or settings["smoothing"] <= 0
            or settings["C"] <= 0 or settings["max_iter"] < 1 or settings["pdo"] <= 0 or settings["good_bad_odds"] <= 0
            or not all(isinstance(settings[k], (int, float)) and np.isfinite(settings[k]) for k in numeric_keys)):
        raise ValueError("Invalid scorecard parameters")
    preprocess = {"method": "woe", "features": list(features), "columns": {}}
    raw_details = {}
    for feature in features:
        if pd.api.types.is_numeric_dtype(train_frame[feature]):
            values = shared.numeric_values(train_frame[feature])
            finite_mask = np.isfinite(values)
            finite = values[finite_mask]
            if len(finite):
                if binning == "tree":
                    cuts = _tree_cuts(finite, y_train[finite_mask], int(settings["bins"]))
                else:
                    cuts = []
                if not cuts:
                    cuts = np.unique(np.quantile(finite, np.linspace(0, 1, int(settings["bins"]) + 1)[1:-1])).tolist()
                if monotonic and cuts:
                    cuts = _monotonic_cuts(values, y_train, cuts, settings["smoothing"])
            else:
                cuts = []
            groups = np.searchsorted(cuts, values, side="right")
            groups[np.isnan(values)] = len(cuts) + 1
            good, bad, weights, ivs = _bin_stats(groups, y_train, len(cuts) + 2, settings["smoothing"])
            spec = {"kind": "numeric", "cuts": cuts, "woe": weights[:-1], "missing_woe": weights[-1]}
            bins_meta = []
            for idx in range(len(cuts) + 1):
                low = None if idx == 0 else float(cuts[idx - 1])
                high = None if idx == len(cuts) else float(cuts[idx])
                total = good[idx] + bad[idx]
                bins_meta.append({
                    "bin": f"(-inf, {high:.4g})" if low is None and high is not None else f"[{low:.4g}, +inf)" if high is None and low is not None else "(-inf, +inf)" if low is None else f"[{low:.4g}, {high:.4g})",
                    "low": low, "high": high, "missing": False,
                    "good": good[idx], "bad": bad[idx], "total": total,
                    "bad_rate": float(bad[idx] / total) if total > 0 else 0.0,
                    "woe": float(weights[idx]), "iv": float(ivs[idx]),
                })
            miss_total = good[-1] + bad[-1]
            bins_meta.append({
                "bin": "MISSING", "low": None, "high": None, "missing": True,
                "good": good[-1], "bad": bad[-1], "total": miss_total,
                "bad_rate": float(bad[-1] / miss_total) if miss_total > 0 else 0.0,
                "woe": float(weights[-1]), "iv": float(ivs[-1]),
            })
            raw_details[feature] = {"kind": "numeric", "iv": float(sum(ivs)), "bins": bins_meta}
        else:
            keys = [shared.category_key(v) for v in train_frame[feature]]
            categories = sorted(set(keys))
            lookup = {key: index for index, key in enumerate(categories)}
            good, bad, weights, ivs = _bin_stats([lookup[key] for key in keys], y_train, len(categories), settings["smoothing"])
            spec = {"kind": "categorical", "mapping": dict(zip(categories, weights)), "unknown": 0.0}
            bins_meta = []
            for idx, cat in enumerate(categories):
                total = good[idx] + bad[idx]
                bins_meta.append({
                    "bin": cat, "missing": cat == "missing:",
                    "good": good[idx], "bad": bad[idx], "total": total,
                    "bad_rate": float(bad[idx] / total) if total > 0 else 0.0,
                    "woe": float(weights[idx]), "iv": float(ivs[idx]),
                })
            raw_details[feature] = {"kind": "categorical", "iv": float(sum(ivs)), "bins": bins_meta}
        preprocess["columns"][feature] = spec
    x_train = shared.transform(train_frame, preprocess)
    classifier = LogisticRegression(C=settings["C"], max_iter=int(settings["max_iter"]), solver="lbfgs", random_state=42)
    classifier.fit(x_train, y_train)
    coefs = classifier.coef_[0].tolist()
    intercept = float(classifier.intercept_[0])
    scale = {key: settings[key] for key in ("base_score", "pdo", "good_bad_odds")}
    model = {"coef": coefs, "intercept": intercept, "score_scale": scale}
    bundle = shared.save_bundle(output_dir, "woe_lr", target, features, id_column, time_column, settings, inputs, preprocess, model,
                                shared.metrics(y_train, classifier.predict_proba(x_train)[:, 1]),
                                shared.metrics(y_validation, classifier.predict_proba(shared.transform(validation, preprocess))[:, 1]))
    factor = float(scale["pdo"] / np.log(2))
    base_points = float(scale["base_score"] - factor * np.log(scale["good_bad_odds"]) - factor * intercept)
    vifs = _compute_vifs(x_train)
    feature_details = []
    for idx, feature in enumerate(features):
        coef = float(coefs[idx])
        info = raw_details[feature]
        for b in info["bins"]:
            b["points"] = float(-factor * coef * b["woe"])
        feature_details.append({
            "feature": feature,
            "kind": info["kind"],
            "coef": coef,
            "iv": info["iv"],
            "vif": vifs[idx],
            "bins": info["bins"],
        })
    shared.write_json(Path(bundle["model_dir"]) / "scorecard_details.json", {
        "base_points": base_points,
        "factor": factor,
        "score_scale": scale,
        "intercept": intercept,
        "features": feature_details,
    })
    return bundle


if __name__ == "__main__":
    shared.train_cli(train)
