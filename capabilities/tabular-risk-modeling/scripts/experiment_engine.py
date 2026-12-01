"""Industrial-grade controlled experiment primitives for tabular risk modeling."""
from __future__ import annotations

import importlib.util
import inspect
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score, roc_curve
from sklearn.model_selection import StratifiedGroupKFold, StratifiedKFold
from sklearn.tree import DecisionTreeClassifier

import shared


def _fit_l1_logistic(x: np.ndarray, y: np.ndarray, c_val: float) -> LogisticRegression:
    sig = inspect.signature(LogisticRegression)
    kwargs: dict[str, Any] = {"C": float(c_val), "solver": "liblinear", "max_iter": 1000, "random_state": 42}
    if "l1_ratio" in sig.parameters:
        kwargs["l1_ratio"] = 1.0
    else:
        kwargs["penalty"] = "l1"
    model = LogisticRegression(**kwargs)
    model.fit(x, y)
    return model


def _fit_l2_logistic(x: np.ndarray, y: np.ndarray, c_val: float) -> LogisticRegression:
    model = LogisticRegression(C=float(c_val), solver="lbfgs", max_iter=1000, random_state=42)
    model.fit(x, y)
    return model


def _safe_auc(y: np.ndarray, p: np.ndarray) -> float | None:
    if len(y) == 0 or len(np.unique(y)) < 2:
        return None
    return float(roc_auc_score(y, p))


def _safe_ks(y: np.ndarray, p: np.ndarray) -> float | None:
    if len(y) == 0 or len(np.unique(y)) < 2:
        return None
    fpr, tpr, _ = roc_curve(y, p)
    return float(np.max(tpr - fpr))


def _top_lift(y: np.ndarray, p: np.ndarray, frac: float) -> float:
    n = len(y)
    if n == 0:
        return 0.0
    base = float(np.mean(y))
    if base <= 0:
        return 0.0
    k = max(1, int(math.ceil(n * frac)))
    order = np.argsort(-p)[:k]
    return float(np.mean(y[order]) / base)


def _group_weighted_auc(y: np.ndarray, p: np.ndarray, groups: np.ndarray | None) -> float | None:
    if groups is None:
        return None
    total_weight = 0
    weighted_sum = 0.0
    for grp in pd.unique(pd.Series(groups)):
        mask = groups == grp
        y_g = y[mask]
        if len(y_g) < 20 or len(np.unique(y_g)) < 2:
            continue
        auc_g = _safe_auc(y_g, p[mask])
        if auc_g is not None:
            w = int(len(y_g))
            weighted_sum += auc_g * w
            total_weight += w
    if total_weight == 0:
        return None
    return float(weighted_sum / total_weight)


def _compute_vifs(x_train: np.ndarray) -> list[float | None]:
    n_samples, n_features = x_train.shape
    if n_features < 2 or n_samples <= n_features:
        return [None] * n_features
    vifs: list[float | None] = []
    for j in range(n_features):
        y_col = x_train[:, j]
        if float(np.var(y_col)) <= 1e-12:
            vifs.append(None)
            continue
        others = np.delete(x_train, j, axis=1)
        design = np.column_stack([np.ones(n_samples, dtype=np.float64), others])
        coef, *_ = np.linalg.lstsq(design, y_col, rcond=None)
        resid = y_col - design @ coef
        ss_res = float(np.sum(resid ** 2))
        ss_tot = float(np.sum((y_col - np.mean(y_col)) ** 2))
        r2 = 1.0 - (ss_res / ss_tot) if ss_tot > 1e-12 else 1.0
        vifs.append(None if r2 >= 1.0 - 1e-9 else float(1.0 / max(1e-9, 1.0 - r2)))
    return vifs


def audit_dataset(
    df: pd.DataFrame,
    target: str,
    *,
    id_column: str | None = None,
    time_column: str | None = None,
    group_column: str | None = None,
    time_freq: str = "6ME",
) -> dict[str, Any]:
    """Audit dataset integrity: duplicates, coverage, pure-bad slices (AP-08), and feature PSI."""
    if target not in df.columns:
        raise ValueError(f"Missing target column: {target}")
    y = pd.to_numeric(df[target], errors="coerce")
    if y.isna().any() or not y.isin([0, 1]).all():
        raise ValueError("Target must be non-missing 0/1")
    y_arr = y.to_numpy(dtype=np.int32)

    duplicate_id_time_rows = 0
    if id_column and time_column and id_column in df.columns and time_column in df.columns:
        duplicate_id_time_rows = int(df.duplicated(subset=[id_column, time_column]).sum())
    elif id_column and id_column in df.columns:
        duplicate_id_time_rows = int(df.duplicated(subset=[id_column]).sum())

    parsed_time = None
    time_coverage: list[dict[str, Any]] = []
    if time_column and time_column in df.columns:
        parsed_time = pd.to_datetime(df[time_column].astype("string"), errors="coerce", format="mixed")
        valid_t = parsed_time.dropna()
        if len(valid_t):
            periods = parsed_time.dt.to_period("Q").astype(str)
            tmp = pd.DataFrame({"period": periods, "y": y_arr})
            for p_name, grp in tmp.groupby("period", sort=True):
                time_coverage.append({
                    "period": str(p_name),
                    "rows": int(len(grp)),
                    "bad": int(grp["y"].sum()),
                    "bad_rate": float(grp["y"].mean()),
                })

    pure_bad_slices: list[dict[str, Any]] = []
    group_coverage: list[dict[str, Any]] = []
    slice_df = pd.DataFrame({"y": y_arr})
    if group_column and group_column in df.columns:
        slice_df["group"] = df[group_column].astype(str).fillna("<NA>")
        for g_name, grp in slice_df.groupby("group", sort=True):
            group_coverage.append({
                "group": str(g_name),
                "rows": int(len(grp)),
                "bad": int(grp["y"].sum()),
                "bad_rate": float(grp["y"].mean()),
            })
    else:
        slice_df["group"] = "ALL"

    if parsed_time is not None and parsed_time.notna().any():
        slice_df["window"] = parsed_time.dt.to_period("6M" if "6" in time_freq else "Q").astype(str)
    else:
        slice_df["window"] = "ALL"

    for (g_name, w_name), grp in slice_df.groupby(["group", "window"], sort=True):
        cnt = int(len(grp))
        bad_cnt = int(grp["y"].sum())
        if cnt > 0 and cnt == bad_cnt:
            pure_bad_slices.append({
                "group": str(g_name),
                "window": str(w_name),
                "rows": cnt,
                "bad": bad_cnt,
            })

    excluded = {target, id_column, time_column, group_column}
    feature_stability: list[dict[str, Any]] = []
    if parsed_time is not None and parsed_time.notna().sum() >= 20:
        median_t = parsed_time.dropna().median()
        early_mask = (parsed_time <= median_t).to_numpy()
        late_mask = (parsed_time > median_t).to_numpy()
        for col in df.columns:
            if col in excluded or not pd.api.types.is_numeric_dtype(df[col]):
                continue
            vals = shared.numeric_values(df[col])
            e_vals = vals[early_mask & np.isfinite(vals)]
            l_vals = vals[late_mask & np.isfinite(vals)]
            tpsi = None
            if len(e_vals) >= 10 and len(l_vals) >= 10:
                tpsi = float(shared.compute_psi(e_vals, l_vals)["psi"])
            bpsi = None
            if group_column and group_column in df.columns:
                top_groups = slice_df["group"].value_counts().head(2).index.tolist()
                if len(top_groups) == 2:
                    g0 = vals[(slice_df["group"] == top_groups[0]).to_numpy() & np.isfinite(vals)]
                    g1 = vals[(slice_df["group"] == top_groups[1]).to_numpy() & np.isfinite(vals)]
                    if len(g0) >= 10 and len(g1) >= 10:
                        bpsi = float(shared.compute_psi(g0, g1)["psi"])
            feature_stability.append({"feature": col, "tpsi": tpsi, "bpsi": bpsi})

    return {
        "rows": int(len(df)),
        "bad": int(np.sum(y_arr == 1)),
        "bad_rate": float(np.mean(y_arr)),
        "duplicate_id_time_rows": duplicate_id_time_rows,
        "pure_bad_slices": pure_bad_slices,
        "pure_bad_slice_count": len(pure_bad_slices),
        "pure_bad_row_count": int(sum(item["rows"] for item in pure_bad_slices)),
        "time_coverage": time_coverage,
        "group_coverage": group_coverage,
        "feature_stability": feature_stability,
    }


def build_entity_oof_splits(
    df: pd.DataFrame,
    target: str,
    *,
    id_column: str | None = None,
    n_splits: int = 5,
    random_state: int = 42,
) -> list[tuple[np.ndarray, np.ndarray]]:
    """Build entity-isolated StratifiedGroupKFold splits (or StratifiedKFold when id_column is absent)."""
    y = pd.to_numeric(df[target], errors="coerce").to_numpy(dtype=np.int32)
    n_splits = max(2, int(n_splits))
    if id_column:
        if id_column not in df.columns:
            raise ValueError(f"Missing entity identifier column: {id_column}")
        groups = df[id_column].astype(str).to_numpy()
        unique_groups = len(np.unique(groups))
        if unique_groups < n_splits:
            raise ValueError(f"Cannot build entity-isolated OOF: {unique_groups} entity groups < n_splits={n_splits}")
        splitter = StratifiedGroupKFold(n_splits=n_splits, shuffle=True, random_state=random_state)
        folds = [(tr, va) for tr, va in splitter.split(np.zeros(len(y)), y, groups)]
        if not all(len(np.unique(y[tr])) == 2 and len(np.unique(y[va])) == 2 for tr, va in folds):
            raise ValueError("Cannot build entity-isolated OOF with both target classes in every fold; adjust n_splits or provide more labeled entities")
        for tr, va in folds:
            if not set(groups[tr]).isdisjoint(set(groups[va])):
                raise ValueError("Entity overlap detected across OOF folds")
        return folds
    splitter = StratifiedKFold(n_splits=n_splits, shuffle=True, random_state=random_state)
    return [(tr, va) for tr, va in splitter.split(np.zeros(len(y)), y)]


def _pava_merge_rates(bad_counts: list[float], totals: list[float], direction: int) -> list[list[int]]:
    """Pool Adjacent Violators Algorithm returning grouped original bin index lists."""
    blocks = [{"indices": [i], "bad": float(bad_counts[i]), "total": float(totals[i])} for i in range(len(totals))]
    idx = 0
    while idx < len(blocks) - 1:
        r1 = blocks[idx]["bad"] / max(blocks[idx]["total"], 1e-12)
        r2 = blocks[idx + 1]["bad"] / max(blocks[idx + 1]["total"], 1e-12)
        violated = (r1 > r2 + 1e-12) if direction == 1 else (r1 < r2 - 1e-12)
        if violated:
            merged = {
                "indices": blocks[idx]["indices"] + blocks[idx + 1]["indices"],
                "bad": blocks[idx]["bad"] + blocks[idx + 1]["bad"],
                "total": blocks[idx]["total"] + blocks[idx + 1]["total"],
            }
            blocks[idx : idx + 2] = [merged]
            if idx > 0:
                idx -= 1
        else:
            idx += 1
    return [b["indices"] for b in blocks]


def _count_non_monotonic(rates: list[float]) -> int:
    if len(rates) < 2:
        return 0
    diffs = np.diff(rates)
    inc_viol = int(np.sum(diffs < -1e-12))
    dec_viol = int(np.sum(diffs > 1e-12))
    return min(inc_viol, dec_viol)


def pava_monotonic_binning(
    values: np.ndarray,
    y: np.ndarray,
    *,
    max_bins: int = 5,
    min_share: float = 0.05,
    min_count: int = 20,
    smoothing: float = 0.5,
    tree_leaves: int = 12,
) -> dict[str, Any]:
    """Fit bidirectional smoothed-odds PAVA strictly monotonic binning on finite values + separate missing bin."""
    vals = np.asarray(values, dtype=np.float64)
    labels = np.asarray(y, dtype=np.int32)
    finite_mask = np.isfinite(vals)
    finite = vals[finite_mask]
    y_fin = labels[finite_mask]

    if len(finite) == 0 or len(np.unique(finite)) <= 1:
        cuts: list[float] = []
    else:
        min_leaf = max(5, min(int(len(y_fin) * 0.03), max(5, len(y_fin) // 4)))
        if len(y_fin) >= min_leaf * 2 and len(np.unique(y_fin)) >= 2:
            tree = DecisionTreeClassifier(max_leaf_nodes=int(tree_leaves), min_samples_leaf=min_leaf, random_state=42)
            tree.fit(finite.reshape(-1, 1), y_fin)
            thresholds = tree.tree_.threshold[tree.tree_.children_left != -1]
            cuts = sorted({float(t) for t in thresholds if np.isfinite(t)})
        else:
            cuts = []
        if not cuts:
            cuts = np.unique(np.quantile(finite, np.linspace(0, 1, int(max_bins) + 1)[1:-1])).tolist()

    def build_for_direction(direction: int) -> dict[str, Any]:
        cur_cuts = list(cuts)
        # Step 1: initial PAVA on fine tree bins
        if cur_cuts:
            groups = np.searchsorted(cur_cuts, finite, side="right")
            n_bins = len(cur_cuts) + 1
            bads = [float(np.sum(y_fin[groups == i] == 1)) + smoothing for i in range(n_bins)]
            tots = [float(np.sum(groups == i)) + 2.0 * smoothing for i in range(n_bins)]
            merged_groups = _pava_merge_rates(bads, tots, direction)
            cur_cuts = [cur_cuts[g[-1]] for g in merged_groups[:-1]]

        # Step 2: enforce minimum bin size & max_bins, then re-run PAVA
        min_req = min(max(5, int(min_count)), max(5, int(len(finite) * min_share))) if len(finite) > 0 else 0
        while cur_cuts:
            groups = np.searchsorted(cur_cuts, finite, side="right")
            counts = [int(np.sum(groups == i)) for i in range(len(cur_cuts) + 1)]
            too_small = [i for i, c in enumerate(counts) if c < min_req]
            if too_small:
                idx = too_small[0]
                if idx == 0:
                    cur_cuts.pop(0)
                elif idx == len(counts) - 1:
                    cur_cuts.pop(-1)
                else:
                    drop = idx - 1 if counts[idx - 1] <= counts[idx + 1] else idx
                    cur_cuts.pop(drop)
            elif len(counts) > max_bins:
                pair_sums = [counts[i] + counts[i + 1] for i in range(len(counts) - 1)]
                cur_cuts.pop(int(np.argmin(pair_sums)))
            else:
                break

            if cur_cuts:
                groups = np.searchsorted(cur_cuts, finite, side="right")
                n_bins = len(cur_cuts) + 1
                bads = [float(np.sum(y_fin[groups == i] == 1)) + smoothing for i in range(n_bins)]
                tots = [float(np.sum(groups == i)) + 2.0 * smoothing for i in range(n_bins)]
                merged_groups = _pava_merge_rates(bads, tots, direction)
                cur_cuts = [cur_cuts[g[-1]] for g in merged_groups[:-1]]

        # Final stats across all rows (including missing)
        full_groups = np.searchsorted(cur_cuts, vals, side="right")
        full_groups[~finite_mask] = len(cur_cuts) + 1
        n_total_bins = len(cur_cuts) + 2
        good_c = [int(np.sum((full_groups == i) & (labels == 0))) for i in range(n_total_bins)]
        bad_c = [int(np.sum((full_groups == i) & (labels == 1))) for i in range(n_total_bins)]
        good_arr = np.asarray(good_c, dtype=np.float64)
        bad_arr = np.asarray(bad_c, dtype=np.float64)
        good_dist = (good_arr + smoothing) / (good_arr.sum() + smoothing * n_total_bins)
        bad_dist = (bad_arr + smoothing) / (bad_arr.sum() + smoothing * n_total_bins)
        # Positive WOE = higher bad rate (aligned with positive LR coef)
        woe = np.log(bad_dist / good_dist)
        iv = float(np.sum((bad_dist - good_dist) * woe))
        rates = [float(bad_c[i] / max(1, good_c[i] + bad_c[i])) for i in range(len(cur_cuts) + 1) if (good_c[i] + bad_c[i]) > 0]
        return {
            "kind": "numeric",
            "cuts": cur_cuts,
            "woe": woe[:-1].tolist(),
            "missing_woe": float(woe[-1]),
            "direction": "UP" if direction == 1 else "DOWN",
            "iv": iv,
            "non_monotonic_count": _count_non_monotonic(rates),
            "good_counts": good_c,
            "bad_counts": bad_c,
        }

    up_res = build_for_direction(1)
    down_res = build_for_direction(-1)
    return up_res if up_res["iv"] >= down_res["iv"] else down_res


def round_cuts_safe(cuts: list[float], finite_values: np.ndarray) -> list[float]:
    """Losslessly round right-closed cutpoints (-inf, c] with 0 training row movement."""
    if not cuts or len(finite_values) == 0:
        return list(cuts)
    finite = np.asarray(finite_values, dtype=np.float64)
    finite = finite[np.isfinite(finite)]
    if len(finite) == 0:
        return list(cuts)
    orig_idx = np.searchsorted(cuts, finite, side="right")
    rounded = []
    for c in cuts:
        left_vals = finite[finite <= c]
        right_vals = finite[finite > c]
        obs_left = float(np.max(left_vals)) if len(left_vals) else -np.inf
        obs_right = float(np.min(right_vals)) if len(right_vals) else np.inf
        chosen = float(c)
        for nd in (2, 4, 6):
            scale = 10 ** nd
            low_int = -math.inf if not np.isfinite(obs_left) else math.ceil(obs_left * scale)
            high_int = math.inf if not np.isfinite(obs_right) else math.ceil(obs_right * scale) - 1
            if low_int <= high_int:
                cand_int = round(c * scale)
                cand_int = max(cand_int, low_int) if np.isfinite(low_int) else cand_int
                cand_int = min(cand_int, high_int) if np.isfinite(high_int) else cand_int
                cand = float(cand_int / scale)
                if (not np.isfinite(obs_left) or obs_left <= cand) and (not np.isfinite(obs_right) or cand < obs_right):
                    chosen = cand
                    break
        rounded.append(chosen)
    if np.array_equal(orig_idx, np.searchsorted(rounded, finite, side="right")):
        return rounded
    return list(cuts)


def _fit_woe_preprocess(
    df_train: pd.DataFrame,
    y_train: np.ndarray,
    features: list[str],
    *,
    max_bins: int = 5,
    min_share: float = 0.05,
    smoothing: float = 0.5,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    preprocess: dict[str, Any] = {"method": "woe", "features": list(features), "columns": {}}
    details: dict[str, dict[str, Any]] = {}
    for feat in features:
        if pd.api.types.is_numeric_dtype(df_train[feat]):
            vals = shared.numeric_values(df_train[feat])
            res = pava_monotonic_binning(vals, y_train, max_bins=max_bins, min_share=min_share, smoothing=smoothing)
            preprocess["columns"][feat] = {
                "kind": "numeric",
                "cuts": res["cuts"],
                "woe": res["woe"],
                "missing_woe": res["missing_woe"],
            }
            details[feat] = res
        else:
            keys = [shared.category_key(v) for v in df_train[feat]]
            cats = sorted(set(keys))
            lookup = {k: i for i, k in enumerate(cats)}
            idx_arr = np.asarray([lookup[k] for k in keys], dtype=np.int32)
            good_c = np.asarray([int(np.sum((idx_arr == i) & (y_train == 0))) for i in range(len(cats))], dtype=np.float64)
            bad_c = np.asarray([int(np.sum((idx_arr == i) & (y_train == 1))) for i in range(len(cats))], dtype=np.float64)
            good_d = (good_c + smoothing) / (good_c.sum() + smoothing * max(1, len(cats)))
            bad_d = (bad_c + smoothing) / (bad_c.sum() + smoothing * max(1, len(cats)))
            woe = np.log(bad_d / good_d)
            iv = float(np.sum((bad_d - good_d) * woe))
            preprocess["columns"][feat] = {"kind": "categorical", "mapping": dict(zip(cats, woe.tolist())), "unknown": 0.0}
            details[feat] = {"kind": "categorical", "iv": iv, "non_monotonic_count": 0, "direction": "CAT"}
    return preprocess, details


def fit_clean_lr(
    x_train: np.ndarray,
    y_train: np.ndarray,
    features: list[str],
    *,
    c_l1: float = 0.05,
    c_l2: float = 0.01,
    max_corr: float = 0.75,
    max_vif: float = 5.0,
) -> dict[str, Any]:
    """L1 positive selection -> coef*std greedy decorrelation -> post-subset VIF -> L2 non-negative refit."""
    if len(features) == 0 or x_train.shape[1] != len(features):
        raise ValueError("features must match x_train columns")

    # 1. Full-pool L1 positive coefficient selection
    l1 = _fit_l1_logistic(x_train, y_train, c_l1)
    l1_coefs = l1.coef_[0]
    pos_idx = [i for i, c in enumerate(l1_coefs) if c > 1e-8]
    if not pos_idx:
        l1_loose = _fit_l1_logistic(x_train, y_train, max(c_l1 * 10.0, 1.0))
        l1_coefs = l1_loose.coef_[0]
        pos_idx = [i for i, c in enumerate(l1_coefs) if c > 1e-8]
    if not pos_idx:
        # Final fallback: rank by covariance with y_train
        corrs = [float(np.cov(x_train[:, i], y_train)[0, 1]) if np.std(x_train[:, i]) > 1e-12 else 0.0 for i in range(len(features))]
        best = int(np.argmax(corrs))
        pos_idx = [best]
        l1_coefs = np.ones(len(features), dtype=np.float64)

    # 2. Sort by standardized contribution coef * std(X) descending, greedy decorrelation
    stds = np.std(x_train, axis=0)
    ranked = sorted(pos_idx, key=lambda i: float(l1_coefs[i] * max(stds[i], 1e-9)), reverse=True)
    kept: list[int] = []
    for idx in ranked:
        col = x_train[:, idx]
        if float(np.std(col)) <= 1e-12:
            continue
        redundant = False
        for k_idx in kept:
            r = float(np.corrcoef(col, x_train[:, k_idx])[0, 1])
            if np.isfinite(r) and abs(r) >= max_corr:
                redundant = True
                break
        if not redundant:
            kept.append(idx)
    if not kept:
        kept = [ranked[0]]

    # 3. Iterative VIF trimming ONLY on the compact selected subset (avoids AP-01)
    while len(kept) >= 2:
        vifs = _compute_vifs(x_train[:, kept])
        finite_vifs = [(pos, v) for pos, v in enumerate(vifs) if v is not None]
        if not finite_vifs:
            break
        max_pos, max_val = max(finite_vifs, key=lambda item: item[1])
        if max_val <= max_vif:
            break
        kept.pop(max_pos)

    # 4. Strong L2 refit & iterative removal of any <= 0 coefficient
    while len(kept) >= 1:
        l2 = _fit_l2_logistic(x_train[:, kept], y_train, c_l2)
        coefs = l2.coef_[0]
        min_pos = int(np.argmin(coefs))
        if coefs[min_pos] > 0 or len(kept) == 1:
            vifs = _compute_vifs(x_train[:, kept])
            finite_vals = [v for v in vifs if v is not None]
            return {
                "selected_indices": list(kept),
                "selected_features": [features[i] for i in kept],
                "coef": [float(c) for c in coefs],
                "intercept": float(l2.intercept_[0]),
                "neg_coef_count": int(np.sum(coefs <= 0)),
                "max_vif": float(max(finite_vals)) if finite_vals else 1.0,
                "vifs": {features[kept[i]]: vifs[i] for i in range(len(kept))},
            }
        kept.pop(min_pos)

    raise RuntimeError("No features survived clean LR fitting")


def evaluate_scorecard_oof(
    df: pd.DataFrame,
    target: str,
    features: list[str],
    *,
    id_column: str | None = None,
    time_column: str | None = None,
    group_column: str | None = None,
    n_splits: int = 5,
    max_bins: int = 5,
    min_share: float = 0.05,
    smoothing: float = 0.5,
    c_l1: float = 0.05,
    c_l2: float = 0.01,
    max_corr: float = 0.75,
    max_vif: float = 5.0,
    max_tpsi: float | None = None,
) -> dict[str, Any]:
    """100% end-to-end in-fold OOF evaluation returning the 6+ dimensional risk scorecard."""
    y = pd.to_numeric(df[target], errors="coerce").to_numpy(dtype=np.int32)
    folds = build_entity_oof_splits(df, target, id_column=id_column, n_splits=n_splits)
    oof_probs = np.zeros(len(df), dtype=np.float64)
    in_fold_train_aucs: list[float] = []
    in_fold_train_ks: list[float] = []
    fold_selected_counts: list[int] = []

    parsed_time = None
    if time_column and time_column in df.columns:
        parsed_time = pd.to_datetime(df[time_column].astype("string"), errors="coerce", format="mixed")

    for tr_idx, va_idx in folds:
        df_tr = df.iloc[tr_idx].reset_index(drop=True)
        df_va = df.iloc[va_idx].reset_index(drop=True)
        y_tr = y[tr_idx]

        fold_features = list(features)
        if max_tpsi is not None and parsed_time is not None:
            t_tr = parsed_time.iloc[tr_idx]
            if t_tr.notna().sum() >= 20:
                med = t_tr.dropna().median()
                e_m = (t_tr <= med).to_numpy()
                l_m = (t_tr > med).to_numpy()
                filtered = []
                for f in fold_features:
                    if not pd.api.types.is_numeric_dtype(df_tr[f]):
                        filtered.append(f)
                        continue
                    v = shared.numeric_values(df_tr[f])
                    ev, lv = v[e_m & np.isfinite(v)], v[l_m & np.isfinite(v)]
                    if len(ev) >= 10 and len(lv) >= 10:
                        if shared.compute_psi(ev, lv)["psi"] <= max_tpsi:
                            filtered.append(f)
                    else:
                        filtered.append(f)
                if filtered:
                    fold_features = filtered

        prep, _ = _fit_woe_preprocess(df_tr, y_tr, fold_features, max_bins=max_bins, min_share=min_share, smoothing=smoothing)
        x_tr = shared.transform(df_tr, prep)
        fit_res = fit_clean_lr(x_tr, y_tr, fold_features, c_l1=c_l1, c_l2=c_l2, max_corr=max_corr, max_vif=max_vif)
        sel_feats = fit_res["selected_features"]
        sub_prep = {"method": "woe", "features": sel_feats, "columns": {f: prep["columns"][f] for f in sel_feats}}
        x_tr_sel = shared.transform(df_tr, sub_prep)
        x_va_sel = shared.transform(df_va, sub_prep)
        coef_vec = np.asarray(fit_res["coef"], dtype=np.float64)
        p_tr = 1.0 / (1.0 + np.exp(-np.clip(x_tr_sel @ coef_vec + fit_res["intercept"], -700, 700)))
        p_va = 1.0 / (1.0 + np.exp(-np.clip(x_va_sel @ coef_vec + fit_res["intercept"], -700, 700)))
        oof_probs[va_idx] = p_va
        t_auc = _safe_auc(y_tr, p_tr)
        t_ks = _safe_ks(y_tr, p_tr)
        if t_auc is not None:
            in_fold_train_aucs.append(t_auc)
        if t_ks is not None:
            in_fold_train_ks.append(t_ks)
        fold_selected_counts.append(len(sel_feats))

    # Full-dev fit for final model inspection & export
    full_prep, full_details = _fit_woe_preprocess(df, y, list(features), max_bins=max_bins, min_share=min_share, smoothing=smoothing)
    x_full = shared.transform(df, full_prep)
    full_fit = fit_clean_lr(x_full, y, list(features), c_l1=c_l1, c_l2=c_l2, max_corr=max_corr, max_vif=max_vif)
    sel_features = full_fit["selected_features"]
    sel_prep = {"method": "woe", "features": sel_features, "columns": {f: full_prep["columns"][f] for f in sel_features}}

    non_mono_total = sum(int(full_details[f]["non_monotonic_count"]) for f in sel_features)
    max_f_psi = 0.0
    if parsed_time is not None and parsed_time.notna().sum() >= 20:
        med = parsed_time.dropna().median()
        e_m = (parsed_time <= med).to_numpy()
        l_m = (parsed_time > med).to_numpy()
        for f in sel_features:
            if pd.api.types.is_numeric_dtype(df[f]):
                v = shared.numeric_values(df[f])
                ev, lv = v[e_m & np.isfinite(v)], v[l_m & np.isfinite(v)]
                if len(ev) >= 10 and len(lv) >= 10:
                    max_f_psi = max(max_f_psi, float(shared.compute_psi(ev, lv)["psi"]))

    time_slices: list[dict[str, Any]] = []
    if parsed_time is not None and parsed_time.notna().any():
        periods = parsed_time.dt.to_period("Q").astype(str)
        for p_name, grp_idx in pd.Series(np.arange(len(df))).groupby(periods, sort=True):
            idx = grp_idx.to_numpy()
            if len(idx) < 20 or len(np.unique(y[idx])) < 2:
                continue
            s_auc = _safe_auc(y[idx], oof_probs[idx])
            s_ks = _safe_ks(y[idx], oof_probs[idx])
            if s_auc is not None and s_ks is not None:
                time_slices.append({"period": str(p_name), "rows": int(len(idx)), "auc": s_auc, "ks": s_ks})

    oof_auc = float(_safe_auc(y, oof_probs) or 0.5)
    oof_ks = float(_safe_ks(y, oof_probs) or 0.0)
    train_auc = float(np.mean(in_fold_train_aucs)) if in_fold_train_aucs else oof_auc
    train_ks = float(np.mean(in_fold_train_ks)) if in_fold_train_ks else oof_ks
    worst_slice_ks = float(min(s["ks"] for s in time_slices)) if time_slices else oof_ks
    slice_ks_std = float(np.std([s["ks"] for s in time_slices])) if len(time_slices) > 1 else 0.0
    groups_arr = df[group_column].astype(str).to_numpy() if group_column and group_column in df.columns else None
    group_auc = _group_weighted_auc(y, oof_probs, groups_arr)

    bands = shared.score_bands(y, oof_probs)
    band_rates = [b["bad_rate"] for b in bands if b["count"] > 0]
    band_violations = _count_non_monotonic(band_rates)

    full_model_spec = {
        "model_type": "woe_lr",
        "target": target,
        "features": sel_features,
        "preprocess": sel_prep,
        "coef": full_fit["coef"],
        "intercept": full_fit["intercept"],
        "score_scale": {"base_score": 600.0, "pdo": 50.0, "good_bad_odds": 20.0},
        "vifs": full_fit["vifs"],
        "details": {f: full_details[f] for f in sel_features},
    }

    return {
        "oof_auc": oof_auc,
        "oof_ks": oof_ks,
        "train_auc": train_auc,
        "train_ks": train_ks,
        "train_val_gap": float(train_auc - oof_auc),
        "top10_lift": _top_lift(y, oof_probs, 0.10),
        "top5_lift": _top_lift(y, oof_probs, 0.05),
        "group_auc": group_auc,
        "worst_slice_ks": worst_slice_ks,
        "slice_ks_std": slice_ks_std,
        "time_slices": time_slices,
        "feature_count": len(sel_features),
        "selected_features": sel_features,
        "non_monotonic_count": non_mono_total,
        "neg_coef_count": full_fit["neg_coef_count"],
        "max_vif": full_fit["max_vif"],
        "max_feature_psi": float(max_f_psi),
        "band_monotonicity_violations": band_violations,
        "in_fold_reselection": True,
        "oof_probabilities": oof_probs,
        "full_model": full_model_spec,
    }


def decompose_ceiling(
    df: pd.DataFrame,
    target: str,
    features: list[str],
    *,
    id_column: str | None = None,
    group_column: str | None = None,
    n_splits: int = 5,
    sparse_oof_probs: np.ndarray | list[float] | None = None,
    c_l2: float = 0.1,
) -> dict[str, Any]:
    """Compare HGB_d2_Raw vs HGB_d1_WOE5 vs LR_All_WOE5 vs LR_Sparse on the exact same OOF folds."""
    y = pd.to_numeric(df[target], errors="coerce").to_numpy(dtype=np.int32)
    p_sparse = None
    if sparse_oof_probs is not None:
        message = (
            f"sparse_oof_probs must contain {len(df)} aligned, finite probabilities in a 1D array within [0, 1]; "
            "restore with np.save/np.load or shared.write_json/read_json instead of json default=str"
        )
        try:
            p_sparse = np.asarray(sparse_oof_probs, dtype=np.float64)
        except (TypeError, ValueError) as exc:
            raise ValueError(message) from exc
        if (p_sparse.ndim != 1 or len(p_sparse) != len(df) or not np.isfinite(p_sparse).all()
                or ((p_sparse < 0) | (p_sparse > 1)).any()):
            raise ValueError(message)
    folds = build_entity_oof_splits(df, target, id_column=id_column, n_splits=n_splits)

    p_hgb_d2 = np.zeros(len(df), dtype=np.float64)
    p_hgb_d1 = np.zeros(len(df), dtype=np.float64)
    p_lr_all = np.zeros(len(df), dtype=np.float64)

    for tr_idx, va_idx in folds:
        df_tr = df.iloc[tr_idx].reset_index(drop=True)
        df_va = df.iloc[va_idx].reset_index(drop=True)
        y_tr = y[tr_idx]

        # Raw numeric encoding for HGB_d2
        raw_cols_tr = []
        raw_cols_va = []
        for f in features:
            if pd.api.types.is_numeric_dtype(df_tr[f]):
                raw_cols_tr.append(shared.numeric_values(df_tr[f]))
                raw_cols_va.append(shared.numeric_values(df_va[f]))
            else:
                keys_tr = [shared.category_key(v) for v in df_tr[f]]
                cats = sorted(set(keys_tr))
                lookup = {k: float(i + 2) for i, k in enumerate(cats)}
                raw_cols_tr.append(np.array([lookup.get(k, 0.0) for k in keys_tr], dtype=np.float64))
                raw_cols_va.append(np.array([lookup.get(shared.category_key(v), 0.0) for v in df_va[f]], dtype=np.float64))
        x_raw_tr = np.column_stack(raw_cols_tr)
        x_raw_va = np.column_stack(raw_cols_va)

        hgb_d2 = HistGradientBoostingClassifier(max_depth=3, max_leaf_nodes=7, min_samples_leaf=max(5, min(20, len(df_tr) // 10)), max_iter=80, random_state=42)
        hgb_d2.fit(x_raw_tr, y_tr)
        p_hgb_d2[va_idx] = hgb_d2.predict_proba(x_raw_va)[:, 1]

        prep, _ = _fit_woe_preprocess(df_tr, y_tr, list(features), max_bins=5, min_share=0.05)
        x_woe_tr = shared.transform(df_tr, prep)
        x_woe_va = shared.transform(df_va, prep)

        hgb_d1 = HistGradientBoostingClassifier(max_depth=1, max_leaf_nodes=2, min_samples_leaf=max(5, min(20, len(df_tr) // 10)), max_iter=80, random_state=42)
        hgb_d1.fit(x_woe_tr, y_tr)
        p_hgb_d1[va_idx] = hgb_d1.predict_proba(x_woe_va)[:, 1]

        lr_all = _fit_l2_logistic(x_woe_tr, y_tr, c_l2)
        p_lr_all[va_idx] = lr_all.predict_proba(x_woe_va)[:, 1]

    if p_sparse is None:
        sparse_res = evaluate_scorecard_oof(df, target, list(features), id_column=id_column, group_column=group_column, n_splits=n_splits)
        p_sparse = sparse_res["oof_probabilities"]

    groups_arr = df[group_column].astype(str).to_numpy() if group_column and group_column in df.columns else None
    auc_d2 = float(_safe_auc(y, p_hgb_d2) or 0.5)
    auc_d1 = float(_safe_auc(y, p_hgb_d1) or 0.5)
    auc_lr_all = float(_safe_auc(y, p_lr_all) or 0.5)
    auc_sparse = float(_safe_auc(y, p_sparse) or 0.5)

    interaction_gap = float(auc_d2 - auc_d1)
    linearity_gap = float(auc_d1 - auc_lr_all)
    selection_gap = float(auc_lr_all - auc_sparse)
    total_gap = float(auc_d2 - auc_sparse)
    ceiling_reached = total_gap <= 0.002

    if selection_gap > 0.004:
        action = "fix_selection_loss"
    elif interaction_gap > 0.005:
        action = "explore_interactions_or_tree"
    elif ceiling_reached:
        action = "stop_ceiling_reached"
    else:
        action = "incremental_feature_engineering"

    return {
        "models": {
            "HGB_d2_Raw": {"auc": auc_d2, "ks": float(_safe_ks(y, p_hgb_d2) or 0.0), "group_auc": _group_weighted_auc(y, p_hgb_d2, groups_arr)},
            "HGB_d1_WOE5": {"auc": auc_d1, "ks": float(_safe_ks(y, p_hgb_d1) or 0.0), "group_auc": _group_weighted_auc(y, p_hgb_d1, groups_arr)},
            "LR_All_WOE5": {"auc": auc_lr_all, "ks": float(_safe_ks(y, p_lr_all) or 0.0), "group_auc": _group_weighted_auc(y, p_lr_all, groups_arr)},
            "LR_Sparse": {"auc": auc_sparse, "ks": float(_safe_ks(y, p_sparse) or 0.0), "group_auc": _group_weighted_auc(y, p_sparse, groups_arr)},
        },
        "interaction_and_bin_gap": interaction_gap,
        "linearity_gap": linearity_gap,
        "selection_loss_gap": selection_gap,
        "total_gap": total_gap,
        "ceiling_reached": ceiling_reached,
        "recommended_action": action,
    }


def paired_cluster_bootstrap(
    y_true: np.ndarray,
    probs_a: np.ndarray,
    probs_b: np.ndarray,
    *,
    clusters: np.ndarray | None = None,
    metric: str = "auc",
    n_boot: int = 200,
    random_state: int = 42,
) -> dict[str, Any]:
    """Clustered paired bootstrap 95% CI for metric(B) - metric(A)."""
    y = np.asarray(y_true, dtype=np.int32)
    pa = np.asarray(probs_a, dtype=np.float64)
    pb = np.asarray(probs_b, dtype=np.float64)
    fn = _safe_auc if metric == "auc" else _safe_ks
    obs_a = fn(y, pa)
    obs_b = fn(y, pb)
    if obs_a is None or obs_b is None:
        raise ValueError("Bootstrap requires both positive and negative labels")
    obs_delta = float(obs_b - obs_a)

    rng = np.random.default_rng(random_state)
    deltas: list[float] = []
    if clusters is not None:
        cl = np.asarray(clusters)
        unique_cl, inv = np.unique(cl, return_inverse=True)
        cl_indices = [np.where(inv == i)[0] for i in range(len(unique_cl))]
        n_cl = len(cl_indices)
        for _ in range(int(n_boot)):
            sampled = rng.integers(0, n_cl, size=n_cl)
            idx = np.concatenate([cl_indices[i] for i in sampled])
            if len(np.unique(y[idx])) < 2:
                continue
            va = fn(y[idx], pa[idx])
            vb = fn(y[idx], pb[idx])
            if va is not None and vb is not None:
                deltas.append(float(vb - va))
    else:
        n = len(y)
        for _ in range(int(n_boot)):
            idx = rng.integers(0, n, size=n)
            if len(np.unique(y[idx])) < 2:
                continue
            va = fn(y[idx], pa[idx])
            vb = fn(y[idx], pb[idx])
            if va is not None and vb is not None:
                deltas.append(float(vb - va))

    if len(deltas) < 10:
        return {"metric": metric, "delta": obs_delta, "ci_low": obs_delta, "ci_high": obs_delta, "significant": False, "n_valid": len(deltas)}
    ci_low = float(np.percentile(deltas, 2.5))
    ci_high = float(np.percentile(deltas, 97.5))
    significant = bool(ci_low > 0.0 or ci_high < 0.0)
    return {
        "metric": metric,
        "delta": obs_delta,
        "ci_low": ci_low,
        "ci_high": ci_high,
        "significant": significant,
        "n_valid": len(deltas),
    }


_chart_saver = globals().get("save_chart")


def _load_scorecard_charts():
    try:
        import scorecard_charts
        return scorecard_charts
    except ImportError:
        import sys
        scripts_dir = str(Path(__file__).resolve().parent)
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        spec = importlib.util.spec_from_file_location("scorecard_charts", str(Path(__file__).resolve().with_name("scorecard_charts.py")))
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod


def plot_ceiling_waterfall(
    ceiling_result: dict[str, Any],
    *,
    save: bool = True,
    name: str = "ceiling-waterfall",
    title: str = "上限拆解 · 模型差距归因",
):
    """Render ceiling decomposition waterfall chart and optionally save to canvas."""
    scorecard_charts = _load_scorecard_charts()

    fig = scorecard_charts.ceiling_waterfall(ceiling_result)
    caption = scorecard_charts.caption_ceiling_waterfall(ceiling_result)
    if save and _chart_saver is not None:
        sig = inspect.signature(_chart_saver)
        kwargs: dict[str, Any] = {"fig": fig}
        if "caption" in sig.parameters or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()):
            kwargs["caption"] = caption
        if "category" in sig.parameters or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()):
            kwargs["category"] = "diagnostic"
        return _chart_saver(name, title, **kwargs)
    return fig


def plot_experiment_forest(
    runs: list[dict[str, Any]],
    *,
    primary_metric: str = "oof_auc",
    save: bool = True,
    name: str = "experiment-forest",
    title: str = "受控实验 · 显著性森林图",
):
    """Render controlled experiment delta + 95% CI forest plot and optionally save to canvas."""
    scorecard_charts = _load_scorecard_charts()

    fig = scorecard_charts.experiment_forest(runs, primary_metric=primary_metric)
    caption = scorecard_charts.caption_experiment_forest(runs, primary_metric=primary_metric)
    if save and _chart_saver is not None:
        sig = inspect.signature(_chart_saver)
        kwargs: dict[str, Any] = {"fig": fig}
        if "caption" in sig.parameters or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()):
            kwargs["caption"] = caption
        if "category" in sig.parameters or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()):
            kwargs["category"] = "diagnostic"
        return _chart_saver(name, title, **kwargs)
    return fig


def export_portable_scorecard(
    model_spec: dict[str, Any],
    output_dir: str | Path,
    reference_df: pd.DataFrame | None = None,
) -> dict[str, Any]:
    """Export lossless rounded JSON bundle + zero-dependency inference script + atol=1e-12 replay audit."""
    out = Path(output_dir).resolve()
    out.mkdir(parents=True, exist_ok=True)
    prep = json.loads(json.dumps(model_spec["preprocess"]))
    features = list(model_spec["features"])
    if reference_df is not None:
        for feat in features:
            col = prep["columns"][feat]
            if col["kind"] == "numeric" and col["cuts"] and feat in reference_df.columns:
                col["cuts"] = round_cuts_safe(col["cuts"], shared.numeric_values(reference_df[feat]))

    bundle = {
        "schema_version": 1,
        "model_type": "woe_lr",
        "features": features,
        "preprocess": prep,
        "coef": [float(c) for c in model_spec["coef"]],
        "intercept": float(model_spec["intercept"]),
        "score_scale": model_spec["score_scale"],
    }
    model_json_path = out / "portable_model.json"
    shared.write_json(model_json_path, bundle)

    inference_code = '''"""Zero-dependency standalone scorecard inference and single-row explanation."""
import json
import math
from pathlib import Path

MODEL_PATH = Path(__file__).with_name("portable_model.json")
with MODEL_PATH.open("r", encoding="utf-8") as _f:
    MODEL = json.load(_f)


def _is_missing(val):
    if val is None:
        return True
    if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
        return True
    if isinstance(val, str) and val.strip() == "":
        return True
    return False


def _encode_feature(feat, raw_val):
    spec = MODEL["preprocess"]["columns"][feat]
    if spec["kind"] == "numeric":
        if _is_missing(raw_val):
            return float(spec["missing_woe"]), "MISSING"
        try:
            v = float(raw_val)
        except (TypeError, ValueError):
            return float(spec["missing_woe"]), "MISSING"
        if math.isnan(v) or math.isinf(v):
            return float(spec["missing_woe"]), "MISSING"
        cuts = spec["cuts"]
        idx = 0
        while idx < len(cuts) and v > cuts[idx]:
            idx += 1
        return float(spec["woe"][idx]), f"bin_{idx}"
    key = "missing:" if _is_missing(raw_val) else "value:" + str(raw_val)
    return float(spec["mapping"].get(key, spec.get("unknown", 0.0))), key


def predict_row(row):
    linear = float(MODEL["intercept"])
    for feat, coef in zip(MODEL["features"], MODEL["coef"]):
        woe_val, _ = _encode_feature(feat, row.get(feat))
        linear += float(coef) * woe_val
    linear = max(-700.0, min(700.0, linear))
    return 1.0 / (1.0 + math.exp(-linear))


def score_row(row):
    p = max(1e-12, min(1.0 - 1e-12, predict_row(row)))
    sc = MODEL["score_scale"]
    return float(sc["base_score"] + sc["pdo"] / math.log(2.0) * (math.log((1.0 - p) / p) - math.log(sc["good_bad_odds"])))


def explain_row(row):
    sc = MODEL["score_scale"]
    factor = float(sc["pdo"]) / math.log(2.0)
    base_points = float(sc["base_score"]) - factor * math.log(float(sc["good_bad_odds"])) - factor * float(MODEL["intercept"])
    contributions = []
    for feat, coef in zip(MODEL["features"], MODEL["coef"]):
        woe_val, bin_tag = _encode_feature(feat, row.get(feat))
        pts = -factor * float(coef) * woe_val
        contributions.append({"feature": feat, "bin": bin_tag, "woe": woe_val, "points": pts})
    contributions.sort(key=lambda item: abs(item["points"]), reverse=True)
    return {"base_points": base_points, "score": score_row(row), "bad_probability": predict_row(row), "contributions": contributions}
'''
    inference_path = out / "inference_scorecard.py"
    inference_path.write_text(inference_code, encoding="utf-8")

    result: dict[str, Any] = {
        "model_json_path": str(model_json_path),
        "inference_path": str(inference_path),
        "replay_passed": None,
    }
    if reference_df is not None:
        spec = importlib.util.spec_from_file_location("portable_inference_check", str(inference_path))
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        x_ref = shared.transform(reference_df, prep)
        ref_probs = 1.0 / (1.0 + np.exp(-np.clip(x_ref @ np.asarray(bundle["coef"]) + bundle["intercept"], -700, 700)))
        replay_probs = np.array([mod.predict_row(row) for row in reference_df[features].to_dict(orient="records")], dtype=np.float64)
        max_diff = float(np.max(np.abs(ref_probs - replay_probs))) if len(ref_probs) else 0.0
        np.testing.assert_allclose(replay_probs, ref_probs, rtol=0.0, atol=1e-12)
        audit = {"passed": True, "rows": int(len(reference_df)), "max_abs_diff": max_diff, "atol": 1e-12}
        shared.write_json(out / "replay_audit.json", audit)
        result["replay_passed"] = True
        result["max_abs_diff"] = max_diff
        result["replay_audit_path"] = str(out / "replay_audit.json")
    return result
