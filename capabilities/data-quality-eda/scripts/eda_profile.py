"""Risk-focused dataset profiling, monthly trend, IV screening, and leakage checks."""
from __future__ import annotations

import re
import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score


_LEAKAGE_NAME_RE = re.compile(
    r"(?:post_loan|after_loan|repay|repaid|overdue|delinq|dpd|writeoff|charge_off|settle|collection|recovery|催收|还款|逾期|核销|结清|贷后)",
    re.IGNORECASE,
)


def _py(val):
    if val is None or (isinstance(val, float) and not np.isfinite(val)):
        return None
    if isinstance(val, (np.integer,)):
        return int(val)
    if isinstance(val, (np.floating,)):
        return float(val)
    return val


def profile_dataset(
    df: pd.DataFrame,
    *,
    target: str | None = None,
    id_column: str | None = None,
    time_column: str | None = None,
) -> dict:
    """Summarize row/column counts, ID duplicates, missing/zero/constant rates, and numeric quantiles."""
    if not isinstance(df, pd.DataFrame) or df.empty:
        raise ValueError("数据集不能为空")
    n_rows, n_cols = df.shape
    duplicate_id_rows = 0
    unique_ids = None
    if id_column:
        if id_column not in df.columns:
            raise ValueError(f"缺少主体字段: {id_column}")
        unique_ids = int(df[id_column].nunique(dropna=True))
        duplicate_id_rows = int(df[id_column].duplicated().sum())

    time_range = None
    if time_column:
        if time_column not in df.columns:
            raise ValueError(f"缺少时间字段: {time_column}")
        parsed = pd.to_datetime(df[time_column].astype("string"), errors="coerce", utc=True, format="mixed")
        valid = parsed.dropna()
        time_range = {
            "valid_rows": int(len(valid)),
            "invalid_or_missing_rows": int(parsed.isna().sum()),
            "min": valid.min().isoformat() if len(valid) else None,
            "max": valid.max().isoformat() if len(valid) else None,
        }

    target_summary = None
    if target:
        if target not in df.columns:
            raise ValueError(f"缺少标签字段: {target}")
        labels = pd.to_numeric(df[target], errors="coerce")
        valid_labels = labels.dropna()
        target_summary = {
            "column": target,
            "missing_rows": int(labels.isna().sum()),
            "positive_count": int((valid_labels == 1).sum()),
            "negative_count": int((valid_labels == 0).sum()),
            "positive_rate": float((valid_labels == 1).mean()) if len(valid_labels) else None,
        }

    columns = []
    constant_columns = []
    high_missing_columns = []
    for col in df.columns:
        s = df[col]
        missing_count = int(s.isna().sum())
        missing_rate = float(missing_count / n_rows)
        nunique = int(s.nunique(dropna=True))
        is_constant = nunique <= 1
        if is_constant:
            constant_columns.append(col)
        if missing_rate >= 0.5:
            high_missing_columns.append(col)
        info: dict = {
            "name": col,
            "dtype": str(s.dtype),
            "missing_count": missing_count,
            "missing_rate": missing_rate,
            "nunique": nunique,
            "is_constant": is_constant,
        }
        if pd.api.types.is_numeric_dtype(s):
            vals = pd.to_numeric(s, errors="coerce").replace([np.inf, -np.inf], np.nan).dropna().to_numpy(dtype=np.float64)
            info["zero_rate"] = float(np.mean(vals == 0)) if len(vals) else None
            if len(vals):
                q = np.quantile(vals, [0.0, 0.25, 0.5, 0.75, 1.0])
                info["quantiles"] = {"min": _py(q[0]), "p25": _py(q[1]), "p50": _py(q[2]), "p75": _py(q[3]), "max": _py(q[4])}
        columns.append(info)

    return {
        "rows": int(n_rows),
        "cols": int(n_cols),
        "duplicate_full_rows": int(df.duplicated().sum()),
        "id_summary": {"column": id_column, "unique_ids": unique_ids, "duplicate_rows": duplicate_id_rows} if id_column else None,
        "time_range": time_range,
        "target_summary": target_summary,
        "constant_columns": constant_columns,
        "high_missing_columns": high_missing_columns,
        "columns": columns,
    }


def monthly_trend(df: pd.DataFrame, time_column: str, target: str | None = None) -> list[dict]:
    """Aggregate monthly sample volume and optional binary bad rate."""
    if time_column not in df.columns:
        raise ValueError(f"缺少时间字段: {time_column}")
    parsed = pd.to_datetime(df[time_column].astype("string"), errors="coerce", utc=True, format="mixed")
    valid_mask = parsed.notna()
    if not valid_mask.any():
        raise ValueError("时间字段无有效可解析日期")
    work = pd.DataFrame({"month": parsed[valid_mask].dt.tz_localize(None).dt.to_period("M").astype(str)})
    if target is not None:
        if target not in df.columns:
            raise ValueError(f"缺少标签字段: {target}")
        work["_y"] = pd.to_numeric(df.loc[valid_mask, target], errors="coerce")
    rows = []
    for month, grp in work.groupby("month", sort=True):
        entry: dict = {"month": str(month), "rows": int(len(grp))}
        if target is not None:
            y = grp["_y"].dropna()
            entry["valid_label_rows"] = int(len(y))
            entry["bad_count"] = int((y == 1).sum())
            entry["bad_rate"] = float((y == 1).mean()) if len(y) else None
        rows.append(entry)
    return rows


def univariate_iv_screen(
    df: pd.DataFrame,
    target: str,
    features: list[str] | None = None,
    bins: int = 5,
    smoothing: float = 0.5,
) -> list[dict]:
    """Compute univariate IV (sorted descending) on non-missing binary 0/1 target rows."""
    if target not in df.columns:
        raise ValueError(f"缺少标签字段: {target}")
    y_all = pd.to_numeric(df[target], errors="coerce")
    mask = y_all.isin([0, 1])
    if not mask.any() or set(y_all[mask].unique()) != {0, 1}:
        raise ValueError("IV 计算需要包含 0 和 1 两类有效标签")
    sub = df.loc[mask]
    y = y_all.loc[mask].to_numpy(dtype=np.int32)
    candidates = features if features is not None else [c for c in df.columns if c != target]
    results = []
    for col in candidates:
        if col not in sub.columns or col == target:
            continue
        s = sub[col]
        if pd.api.types.is_numeric_dtype(s):
            vals = pd.to_numeric(s, errors="coerce").replace([np.inf, -np.inf], np.nan).to_numpy(dtype=np.float64)
            finite = vals[np.isfinite(vals)]
            cuts = np.unique(np.quantile(finite, np.linspace(0, 1, bins + 1)[1:-1])).tolist() if len(finite) else []
            groups = np.searchsorted(cuts, vals, side="right")
            groups[np.isnan(vals)] = len(cuts) + 1
            n_bins = len(cuts) + 2
        else:
            keys = ["missing:" if pd.isna(v) else str(v) for v in s]
            cats = sorted(set(keys))
            lookup = {k: i for i, k in enumerate(cats)}
            groups = np.array([lookup[k] for k in keys])
            n_bins = len(cats)
        good = np.array([int(np.sum(y[groups == i] == 0)) for i in range(n_bins)], dtype=np.float64)
        bad = np.array([int(np.sum(y[groups == i] == 1)) for i in range(n_bins)], dtype=np.float64)
        g_dist = (good + smoothing) / (good.sum() + smoothing * n_bins)
        b_dist = (bad + smoothing) / (bad.sum() + smoothing * n_bins)
        iv = float(np.sum((g_dist - b_dist) * np.log(g_dist / b_dist)))
        results.append({
            "feature": col,
            "iv": iv,
            "missing_rate": float(s.isna().mean()),
            "nunique": int(s.nunique(dropna=True)),
        })
    results.sort(key=lambda r: r["iv"], reverse=True)
    return results


def leakage_screen(
    df: pd.DataFrame,
    target: str,
    *,
    id_column: str | None = None,
    time_column: str | None = None,
    auc_threshold: float = 0.98,
) -> list[dict]:
    """Flag potential post-outcome leakage via column name heuristics and near-perfect separation."""
    if target not in df.columns:
        raise ValueError(f"缺少标签字段: {target}")
    y_all = pd.to_numeric(df[target], errors="coerce")
    mask = y_all.isin([0, 1])
    has_two_classes = bool(mask.any() and set(y_all[mask].unique()) == {0, 1})
    y = y_all.loc[mask].to_numpy(dtype=np.int32) if has_two_classes else None
    excluded = {c for c in (target, id_column, time_column) if c}
    flags = []
    for col in df.columns:
        if col in excluded:
            continue
        reasons = []
        if _LEAKAGE_NAME_RE.search(col):
            reasons.append("字段名称疑似包含贷后或结果期信息")
        auc_val = None
        if has_two_classes and pd.api.types.is_numeric_dtype(df[col]):
            vals = pd.to_numeric(df.loc[mask, col], errors="coerce").replace([np.inf, -np.inf], np.nan)
            valid = vals.notna().to_numpy()
            if valid.sum() >= 10 and len(np.unique(y[valid])) == 2 and len(np.unique(vals[valid])) > 1:
                raw_auc = float(roc_auc_score(y[valid], vals[valid]))
                auc_val = max(raw_auc, 1.0 - raw_auc)
                if auc_val >= auc_threshold:
                    reasons.append(f"单变量绝对 AUC={auc_val:.4f} 异常偏高，需核查时点泄漏")
        if reasons:
            flags.append({"feature": col, "reasons": reasons, "abs_auc": auc_val})
    return flags
