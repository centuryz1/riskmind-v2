"""Post-loan model stability monitoring (PSI/CSI/Vintage) and approval strategy analysis."""
from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score, roc_curve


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
            "low": low, "high": high,
            "expected_count": exp_c, "actual_count": act_c,
            "expected_rate": float(exp_r), "actual_rate": float(act_r), "psi": bin_psi,
        })
    return {"psi": float(total_psi), "expected_rows": int(len(exp_arr)), "actual_rows": int(len(act_arr)), "bins": rows}


def compute_csi_table(base_df: pd.DataFrame, current_df: pd.DataFrame, features: list[str], *, bins: int = 10, eps: float = 1e-6) -> list[dict]:
    """Compute Characteristic Stability Index (CSI) for each feature between base and current frames."""
    rows = []
    for feat in features:
        if feat not in base_df.columns or feat not in current_df.columns:
            raise ValueError(f"特征不存在: {feat}")
        s_base = base_df[feat]
        s_curr = current_df[feat]
        if pd.api.types.is_numeric_dtype(s_base) and pd.api.types.is_numeric_dtype(s_curr):
            b_vals = pd.to_numeric(s_base, errors="coerce").replace([np.inf, -np.inf], np.nan).dropna().to_numpy(dtype=np.float64)
            c_vals = pd.to_numeric(s_curr, errors="coerce").replace([np.inf, -np.inf], np.nan).dropna().to_numpy(dtype=np.float64)
            if len(b_vals) == 0 or len(c_vals) == 0:
                rows.append({"feature": feat, "csi": None, "status": "insufficient_finite"})
                continue
            res = compute_psi(b_vals, c_vals, bins=bins, eps=eps)
            csi = res["psi"]
        else:
            b_keys = pd.Series(["<MISSING>" if pd.isna(v) else str(v) for v in s_base])
            c_keys = pd.Series(["<MISSING>" if pd.isna(v) else str(v) for v in s_curr])
            cats = sorted(set(b_keys) | set(c_keys))
            b_counts = b_keys.value_counts()
            c_counts = c_keys.value_counts()
            csi = 0.0
            for cat in cats:
                bp = max(float(b_counts.get(cat, 0) / len(b_keys)), eps)
                cp = max(float(c_counts.get(cat, 0) / len(c_keys)), eps)
                csi += float((cp - bp) * np.log(cp / bp))
        status = "stable" if csi < 0.1 else "moderate_shift" if csi < 0.25 else "significant_shift"
        rows.append({"feature": feat, "csi": float(csi), "status": status})
    rows.sort(key=lambda r: (r["csi"] is not None, r["csi"] or 0.0), reverse=True)
    return rows


def monthly_performance(
    df: pd.DataFrame,
    time_column: str,
    target: str,
    score_or_prob: str,
    *,
    higher_is_riskier: bool = True,
) -> list[dict]:
    """Compute monthly volume, bad rate, AUC, and KS to track model decay over time."""
    for col in (time_column, target, score_or_prob):
        if col not in df.columns:
            raise ValueError(f"缺少字段: {col}")
    parsed = pd.to_datetime(df[time_column].astype("string"), errors="coerce", utc=True, format="mixed")
    y = pd.to_numeric(df[target], errors="coerce")
    s = pd.to_numeric(df[score_or_prob], errors="coerce").replace([np.inf, -np.inf], np.nan)
    mask = parsed.notna() & y.isin([0, 1]) & s.notna()
    if not mask.any():
        raise ValueError("无有效可用于计算月度表现的样本")
    work = pd.DataFrame({
        "month": parsed[mask].dt.tz_localize(None).dt.to_period("M").astype(str),
        "y": y[mask].to_numpy(dtype=np.int32),
        "signal": (s[mask] if higher_is_riskier else -s[mask]).to_numpy(dtype=np.float64),
    })
    out = []
    for month, grp in work.groupby("month", sort=True):
        labels = grp["y"].to_numpy()
        sig = grp["signal"].to_numpy()
        entry: dict = {
            "month": str(month),
            "rows": int(len(grp)),
            "bad_count": int(np.sum(labels == 1)),
            "bad_rate": float(np.mean(labels)),
            "auc": None,
            "ks": None,
        }
        if len(np.unique(labels)) == 2:
            fpr, tpr, _ = roc_curve(labels, sig)
            entry["auc"] = float(roc_auc_score(labels, sig))
            entry["ks"] = float(np.max(tpr - fpr))
        out.append(entry)
    return out


def vintage_table(df: pd.DataFrame, cohort_col: str, mob_col: str, bad_col: str) -> list[dict]:
    """Aggregate Vintage cohort x MOB bad-rate matrix."""
    for col in (cohort_col, mob_col, bad_col):
        if col not in df.columns:
            raise ValueError(f"缺少字段: {col}")
    work = df[[cohort_col, mob_col, bad_col]].dropna().copy()
    work["_bad"] = pd.to_numeric(work[bad_col], errors="coerce")
    work = work[work["_bad"].isin([0, 1])]
    rows = []
    for (cohort, mob), grp in work.groupby([cohort_col, mob_col], sort=True):
        rows.append({
            "cohort": str(cohort),
            "mob": int(mob) if isinstance(mob, (int, np.integer)) else str(mob),
            "count": int(len(grp)),
            "bad_count": int((grp["_bad"] == 1).sum()),
            "bad_rate": float((grp["_bad"] == 1).mean()),
        })
    return rows


def cutoff_table(labels, scores, *, step: float | None = None, bins: int = 10, higher_is_better: bool = True) -> list[dict]:
    """Simulate approval/rejection rates and bad rates across score cutoffs."""
    y = np.asarray(labels, dtype=np.int32)
    s = np.asarray(scores, dtype=np.float64)
    if len(y) == 0 or len(y) != len(s) or not np.isfinite(s).all():
        raise ValueError("cutoff_table 输入须非空、等长且有限")
    if step is not None:
        if step <= 0:
            raise ValueError("step 须为正数")
        lo, hi = float(np.floor(s.min() / step) * step), float(np.ceil(s.max() / step) * step)
        thresholds = np.arange(lo, hi + step * 0.5, step, dtype=np.float64)
    else:
        thresholds = np.unique(np.quantile(s, np.linspace(0, 1, int(bins) + 1)[1:-1]))
    total = len(y)
    total_bad = int(np.sum(y == 1))
    rows = []
    for t in thresholds:
        approved = s >= t if higher_is_better else s <= t
        rejected = ~approved
        app_n = int(np.sum(approved))
        rej_n = int(np.sum(rejected))
        app_bad = int(np.sum(y[approved] == 1))
        rej_bad = int(np.sum(y[rejected] == 1))
        rows.append({
            "cutoff": float(t),
            "rule": f">={t:.4g}" if higher_is_better else f"<={t:.4g}",
            "approved_count": app_n,
            "approval_rate": float(app_n / total),
            "rejected_count": rej_n,
            "rejection_rate": float(rej_n / total),
            "approved_bad_rate": float(app_bad / app_n) if app_n > 0 else None,
            "rejected_bad_rate": float(rej_bad / rej_n) if rej_n > 0 else None,
            "bad_capture_rate": float(rej_bad / total_bad) if total_bad > 0 else None,
        })
    return rows


def swap_set_matrix(labels, old_decision, new_decision) -> dict:
    """Compare old vs new binary approval decisions (1=approved, 0=rejected) with actual bad rate."""
    y = np.asarray(labels, dtype=np.int32)
    old_d = np.asarray(old_decision, dtype=np.int32)
    new_d = np.asarray(new_decision, dtype=np.int32)
    if len(y) == 0 or len(old_d) != len(y) or len(new_d) != len(y):
        raise ValueError("swap_set_matrix 输入须非空且长度一致")
    if not np.isin(old_d, [0, 1]).all() or not np.isin(new_d, [0, 1]).all():
        raise ValueError("old_decision 与 new_decision 须为 0(拒) / 1(过)")
    cells = {}
    for name, mask in (
        ("keep_in", (old_d == 1) & (new_d == 1)),
        ("swap_out", (old_d == 1) & (new_d == 0)),
        ("swap_in", (old_d == 0) & (new_d == 1)),
        ("keep_out", (old_d == 0) & (new_d == 0)),
    ):
        cnt = int(np.sum(mask))
        bad = int(np.sum(y[mask] == 1))
        cells[name] = {
            "count": cnt,
            "share": float(cnt / len(y)),
            "bad_count": bad,
            "bad_rate": float(bad / cnt) if cnt > 0 else None,
        }
    return {"total": int(len(y)), "overall_bad_rate": float(np.mean(y)), **cells}
