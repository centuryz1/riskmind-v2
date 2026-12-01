"""Disk-backed project scorecard workflow. The existing train() API remains available for standalone fits."""
import inspect
from pathlib import Path
import shutil
import warnings

import numpy as np
import pandas as pd

import project_base
import scorecard_charts
import shared
import train_scorecard

_chart_saver = globals().get("save_chart")


def _validate_scorecard_params(params):
    settings = {**train_scorecard.DEFAULT_PARAMS, **(params or {})}
    unknown = set(settings) - (set(train_scorecard.DEFAULT_PARAMS) | {"binning", "monotonic"})
    if unknown:
        raise ValueError(f"未知评分卡参数: {sorted(unknown)}")
    if settings.get("binning", "quantile") not in ("quantile", "tree") or not isinstance(settings.get("monotonic", False), bool):
        raise ValueError("评分卡分箱或单调约束参数无效")
    if not all(type(settings[k]) in (int, float) and np.isfinite(settings[k]) for k in train_scorecard.DEFAULT_PARAMS):
        raise ValueError("评分卡参数须为有限数值")
    return settings


def _spec():
    return project_base.ProjectSpec(
        kind="scorecard",
        label="评分卡",
        model_type="woe_lr",
        delivery_tool="deliver_scorecard_baseline",
        default_params=train_scorecard.DEFAULT_PARAMS,
        validate_params=_validate_scorecard_params,
        train_fn=lambda *a, **kw: train_scorecard.train(*a, **kw),
        include_score=True,
        deliver_title="首版 WOE-LR 评分卡已完成开发验证核验。",
        details_filename="scorecard_details.json",
        copy_fn=lambda src, dst: shutil.copyfile(src, dst),
    )


def resume(case_root):
    return project_base.resume(case_root, _spec())


def record_scope(case_root, terms, *, previous=None, comparison_budget=None):
    return project_base.record_scope(case_root, terms, _spec(), previous=previous, comparison_budget=comparison_budget)


def baseline(case_root, revision, train, validation, features, *, params=None, existing_model=None, split_reuse_reason=None):
    return project_base.baseline(case_root, revision, train, validation, features, _spec(),
                                 params=params, existing_model=existing_model, split_reuse_reason=split_reuse_reason)


def compare(case_root, revision, question, features, *, params=None):
    return project_base.compare(case_root, revision, question, features, _spec(), params=params)


def verify_baseline(case_root, revision):
    receipt = project_base.verify_baseline(case_root, revision, _spec())
    _auto_charts(case_root, revision, include_oot=False)
    return receipt


def evaluate_oot(case_root, revision, oot_path):
    report = project_base.evaluate_oot(case_root, revision, oot_path, _spec())
    _auto_charts(case_root, revision)
    return report


def _compute_feature_csi(root: Path, state: dict, oot: dict | None, features: list[str]) -> list[dict]:
    """Best-effort Feature CSI between dev validation and OOT splits; returns [] on unavailable inputs."""
    try:
        if not oot or not features:
            return []
        val_rel = (state.get("splits") or {}).get("validation", {}).get("path")
        oot_rel = oot.get("oot_path")
        if not val_rel or not oot_rel:
            return []
        val_file = project_base.within(root, val_rel)
        oot_file = project_base.within(root, oot_rel)
        if not val_file.is_file() or not oot_file.is_file():
            return []
        base_df, _ = shared.read_table(val_file)
        curr_df, _ = shared.read_table(oot_file)
        rows = []
        eps = 1e-6
        for feat in features:
            if feat not in base_df.columns or feat not in curr_df.columns:
                continue
            s_base, s_curr = base_df[feat], curr_df[feat]
            if pd.api.types.is_numeric_dtype(s_base) and pd.api.types.is_numeric_dtype(s_curr):
                b_vals = pd.to_numeric(s_base, errors="coerce").replace([np.inf, -np.inf], np.nan).dropna().to_numpy(dtype=np.float64)
                c_vals = pd.to_numeric(s_curr, errors="coerce").replace([np.inf, -np.inf], np.nan).dropna().to_numpy(dtype=np.float64)
                if len(b_vals) == 0 or len(c_vals) == 0:
                    continue
                edges = np.unique(np.quantile(b_vals, np.linspace(0, 1, 11)))
                inner = edges[1:-1]
                b_idx = np.searchsorted(inner, b_vals, side="right")
                c_idx = np.searchsorted(inner, c_vals, side="right")
                csi = 0.0
                for idx in range(len(inner) + 1):
                    bp = max(float(np.sum(b_idx == idx) / len(b_vals)), eps)
                    cp = max(float(np.sum(c_idx == idx) / len(c_vals)), eps)
                    csi += float((cp - bp) * np.log(cp / bp))
            else:
                b_keys = [shared.category_key(v) for v in s_base]
                c_keys = [shared.category_key(v) for v in s_curr]
                cats = sorted(set(b_keys) | set(c_keys))
                b_counts = pd.Series(b_keys).value_counts()
                c_counts = pd.Series(c_keys).value_counts()
                csi = 0.0
                for cat in cats:
                    bp = max(float(b_counts.get(cat, 0) / max(1, len(b_keys))), eps)
                    cp = max(float(c_counts.get(cat, 0) / max(1, len(c_keys))), eps)
                    csi += float((cp - bp) * np.log(cp / bp))
            rows.append({"feature": feat, "csi": float(csi)})
        rows.sort(key=lambda r: r["csi"], reverse=True)
        return rows
    except Exception:
        return []


def publish_charts(case_root, revision=None, *, include_oot=True):
    """Register scorecard charts using the active model and its verified predictions."""
    if _chart_saver is None:
        raise RuntimeError("请在项目 Python 内核中生成画布图表")

    root = Path(case_root).resolve()
    state = resume(root)
    if (revision is not None and revision != state["revision"]) or not state.get("verification"):
        raise ValueError("当前版本没有可用于绘图的评分卡开发验证回执")

    model = state["baseline"]
    receipt = state["verification"]
    model_dir = project_base.within(root, model["path"])
    chart_dir = project_base.within(root, "scratch/charts")
    index_file = chart_dir / "index.json"
    index = shared.read_json(index_file) if index_file.is_file() else []
    saved = {item["key"]: chart_dir / item["filename"] for item in index if "key" in item}
    registered = []

    def _supported_params(saver):
        try:
            sig = inspect.signature(saver)
            has_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
            return ("caption" in sig.parameters or has_kw), ("category" in sig.parameters or has_kw)
        except (TypeError, ValueError):
            return False, False

    supports_caption, supports_category = _supported_params(_chart_saver)

    def save(stage, tag, title, digest, render, caption="", category="review"):
        identity = f"scorecard:{state['revision']}:{model['model_sha256']}:{stage}:{tag}:{digest}"
        current = saved.get(identity)
        if current is not None and current.is_file():
            path = str(current)
        else:
            kwargs = {"fig": render(), "key": identity}
            if supports_caption and caption:
                kwargs["caption"] = caption
            if supports_category and category:
                kwargs["category"] = category
            path = _chart_saver(f"scorecard-{stage}-{tag}", title, **kwargs)
        registered.append(path)

    dev_digest = receipt["predictions_sha256"]
    development = scorecard_charts.read_predictions(project_base.within(root, receipt["predictions"]), dev_digest)
    dev_labels = ("Development validation", "开发验证")
    save("dev", "roc-ks", "开发验证 · ROC 与 KS", dev_digest,
         lambda: scorecard_charts.discrimination(dev_labels, development, receipt["metrics"]),
         scorecard_charts.caption_discrimination("开发验证", development, receipt["metrics"]))
    save("dev", "score-profile", "开发验证 · 分档坏率与分数分布", dev_digest,
         lambda: scorecard_charts.score_profile(dev_labels, development),
         scorecard_charts.caption_score_profile("开发验证", development))

    details_file = model_dir / "scorecard_details.json"
    if details_file.is_file():
        details = shared.read_json(details_file)
        if details and details.get("features"):
            save("dev", "feature-diagnostics", "模型解释 · 特征贡献与 WOE 分箱", dev_digest,
                 lambda: scorecard_charts.feature_diagnostics(details),
                 scorecard_charts.caption_feature_diagnostics(details))

    oot = state.get("oot_evaluation") if include_oot else None
    if oot:
        oot_receipt_path, oot_prediction_path = shared.evaluation_paths(model_dir, oot, case_root=root)
        oot_receipt = shared.read_json(oot_receipt_path)
        if any(oot_receipt[field] != oot[field] for field in ("model_sha256", "input_sha256", "prediction_sha256", "metrics")) or oot["model_sha256"] != model["model_sha256"]:
            raise ValueError("独立 OOT 回执与当前冻结模型或项目评估记录不一致")
        oot_digest = oot_receipt["prediction_sha256"]
        oot_frame = scorecard_charts.read_predictions(oot_prediction_path, oot_digest)
        oot_labels = ("Out-of-time validation", "独立 OOT")
        save("oot", "roc-ks", "独立 OOT · ROC 与 KS", oot_digest,
             lambda: scorecard_charts.discrimination(
                 oot_labels,
                 oot_frame,
                 oot["metrics"],
                 oot.get("window", ""),
                 reference_frame=development,
                 reference_metrics=receipt["metrics"],
             ),
             scorecard_charts.caption_discrimination(
                 "独立 OOT",
                 oot_frame,
                 oot["metrics"],
                 oot.get("window", ""),
                 reference_metrics=receipt["metrics"],
             ))
        save("oot", "score-profile", "独立 OOT · 分档坏率与分数分布", oot_digest,
             lambda: scorecard_charts.score_profile(oot_labels, oot_frame, oot["score_bands"]),
             scorecard_charts.caption_score_profile("独立 OOT", oot_frame, oot["score_bands"]))
        csi_rows = _compute_feature_csi(root, state, oot, model.get("features") or [])
        save("oot", "stability", "跨期稳定性 · 分布与 PSI", f"{dev_digest}:{oot_digest}",
             lambda: scorecard_charts.stability(development, oot_frame, oot["psi"], csi_rows=csi_rows),
             scorecard_charts.caption_stability(development, oot_frame, oot["psi"], csi_rows=csi_rows))
    return registered


def _auto_charts(case_root, revision=None, *, include_oot=True):
    if _chart_saver is not None:
        try:
            publish_charts(case_root, revision, include_oot=include_oot)
        except Exception as error:
            message = f"评分卡图表生成遇到问题：{error}"
            warnings.warn(message, stacklevel=2)
            return message


def _export_scale_csv(dest: Path, details: dict) -> str:
    rows = [{
        "feature": "BASE_POINTS",
        "bin": "-",
        "total": "",
        "bad": "",
        "bad_rate": "",
        "woe": "",
        "iv": "",
        "coef": details.get("intercept", 0.0),
        "vif": "",
        "points": round(float(details.get("base_points", 600.0)), 2),
    }]
    for feat in details.get("features") or []:
        for b in feat.get("bins") or []:
            rows.append({
                "feature": feat["feature"],
                "bin": b.get("bin", ""),
                "total": b.get("total", ""),
                "bad": b.get("bad", ""),
                "bad_rate": round(float(b.get("bad_rate", 0.0)), 4),
                "woe": round(float(b.get("woe", 0.0)), 4),
                "iv": round(float(feat.get("iv", 0.0)), 4),
                "coef": round(float(feat.get("coef", 0.0)), 4),
                "vif": round(float(feat["vif"]), 2) if feat.get("vif") is not None else "",
                "points": round(float(b.get("points", 0.0)), 2),
            })
    pd.DataFrame(rows).to_csv(dest, index=False, encoding="utf-8-sig")
    return dest.as_posix()


def _export_cutoff_csv(dest: Path, dev_preds: pd.DataFrame, oot_preds: pd.DataFrame | None = None) -> None:
    all_rows = []
    for split_name, frame in [("dev", dev_preds), ("oot", oot_preds)]:
        if frame is None or len(frame) == 0:
            continue
        for row in scorecard_charts.compute_cutoff_table(frame):
            all_rows.append({
                "split": split_name,
                "approval_rate": round(row["approval_rate"], 4),
                "reject_rate": round(row["reject_rate"], 4),
                "cutoff_score": round(row["cutoff_score"], 2),
                "approved_count": row["approved_count"],
                "approved_bad_count": row["approved_bad_count"],
                "approved_bad_rate": round(row["approved_bad_rate"], 4),
                "rejected_count": row["rejected_count"],
                "rejected_bad_rate": round(row["rejected_bad_rate"], 4),
                "bad_capture_rate": round(row["bad_capture_rate"], 4),
                "bad_rate_reduction": round(row["bad_rate_reduction"], 4),
            })
    pd.DataFrame(all_rows).to_csv(dest, index=False, encoding="utf-8-sig")


def _chart_embed_lines(index_items: list[dict], revision: str, model_sha: str, stage: str, tag: str) -> list[str]:
    prefix = f"scorecard:{revision}:{model_sha}:{stage}:{tag}:"
    entry = next((item for item in reversed(index_items) if str(item.get("key", "")).startswith(prefix)), None)
    if not entry or not entry.get("filename"):
        return []
    title = entry.get("title") or entry["filename"]
    lines = ["", f"![{title}](../../scratch/charts/{entry['filename']})"]
    if entry.get("caption"):
        lines.append(f"> {entry['caption']}")
    return lines


def export_report(case_root, revision):
    _auto_charts(case_root, revision)
    spec = _spec()
    with project_base.project_lock(case_root, spec) as (root, _, state):
        version = project_base.active_version(state, revision)
        base = project_base.bundle_result(root, version["baseline"])
        if not base or not project_base.is_verified(root, base, version["verification"]):
            raise ValueError("请先完成并核验评分卡基线")
        terms = version["terms"]
        receipt = version["verification"]
        model_dir = root / base["path"]
        details_path = model_dir / "scorecard_details.json"
        details = shared.read_json(details_path) if details_path.is_file() else None
        val_preds = pd.read_csv(project_base.within(root, receipt["predictions"]))
        val_bands = shared.score_bands(
            val_preds["actual_label"].to_numpy(),
            val_preds["bad_probability"].to_numpy(),
            val_preds["score"].to_numpy() if "score" in val_preds.columns else None,
        )
        index_file = project_base.within(root, "scratch/charts/index.json")
        chart_index = shared.read_json(index_file) if index_file.is_file() else []
        model_sha = base["model_sha256"]

        oot = version.get("oot_evaluation")
        oot_preds = None
        if oot:
            _, eval_pred_file = shared.evaluation_paths(model_dir, oot, case_root=root)
            oot_preds = scorecard_charts.read_predictions(eval_pred_file, oot["prediction_sha256"])

        cutoff_path = project_base.within(root, f"workspace/scorecard/strategy_cutoff_{revision[:8]}.csv")
        cutoff_path.parent.mkdir(parents=True, exist_ok=True)
        _export_cutoff_csv(cutoff_path, val_preds, oot_preds)

        scale_rel = None
        if details:
            scale_path = project_base.within(root, f"workspace/scorecard/scorecard_scale_{revision[:8]}.csv")
            _export_scale_csv(scale_path, details)
            scale_rel = scale_path.relative_to(root).as_posix()

        lines = [
            f"# 评分卡建模报告（口径版本 {revision[:8]}）", "",
            "## 1. 业务口径",
            f"- **样本单位**：{terms['sample_unit']}",
            f"- **预测时点**：{terms['prediction_time']}",
            f"- **标签字段**：`{terms['target']}`（{terms['label_definition']}）",
            f"- **表现期**：{terms['performance_window']}",
            f"- **划分规则**：{terms['split_rule']}",
            f"- **冻结模型 SHA256**：`{model_sha}`", "",
            "## 2. 开发验证指标与分档",
            f"- 样本数 {receipt['metrics']['rows']}，坏率 {receipt['metrics']['bad_rate']:.4f}，AUC {receipt['metrics']['auc']:.4f}，KS {receipt['metrics']['ks']:.4f}", "",
            "| 分数区间 | 样本数 | 坏样本数 | 坏率 | 累计坏率 | Lift |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
        ]
        for b in val_bands:
            lines.append(f"| {b['band']} | {b['count']} | {b['bad_count']} | {b['bad_rate']:.4f} | {b['cumulative_bad_rate']:.4f} | {b['lift']:.2f} |")
        lines += _chart_embed_lines(chart_index, revision, model_sha, "dev", "roc-ks")
        lines += _chart_embed_lines(chart_index, revision, model_sha, "dev", "score-profile")
        if details:
            lines += ["", f"## 3. 入模特征与评分卡刻度（基础分 {details['base_points']:.2f}）", "", "| 特征 | IV | 系数 | VIF |", "| --- | ---: | ---: | ---: |"]
            for feat in details["features"]:
                vif = f"{feat['vif']:.2f}" if feat.get("vif") is not None else "-"
                lines.append(f"| {feat['feature']} | {feat['iv']:.4f} | {feat['coef']:.4f} | {vif} |")
            lines += _chart_embed_lines(chart_index, revision, model_sha, "dev", "feature-diagnostics")
        if oot:
            oot_window = f"（{oot['window']}）" if oot.get("window") else ""
            lines += [
                "", "## 4. 独立 OOT 验证与稳定性",
                f"- 样本数 {oot['metrics']['rows']}{oot_window}，AUC {oot['metrics']['auc']:.4f}，KS {oot['metrics']['ks']:.4f}，PSI {oot['psi']['psi']:.4f}",
            ]
            lines += _chart_embed_lines(chart_index, revision, model_sha, "oot", "roc-ks")
            lines += _chart_embed_lines(chart_index, revision, model_sha, "oot", "score-profile")
            lines += _chart_embed_lines(chart_index, revision, model_sha, "oot", "stability")
        comparisons = [c for c in (project_base.bundle_result(root, item) for item in version["comparisons"]) if c]
        if comparisons:
            lines += ["", "## 5. 对照实验", "", "| 问题 | 开发 AUC | 开发 KS | 模型 SHA256 |", "| --- | ---: | ---: | --- |"]
            for c in comparisons:
                lines.append(f"| {c['question']} | {c['validation_metrics']['auc']:.4f} | {c['validation_metrics']['ks']:.4f} | `{c['model_sha256'][:12]}` |")
        dest = project_base.within(root, f"workspace/scorecard/report_{revision[:8]}.md")
        dest.parent.mkdir(parents=True, exist_ok=True)
        text = "\n".join(lines) + "\n"
        dest.write_text(text, encoding="utf8")
        return {
            "report_path": dest.relative_to(root).as_posix(),
            "scale_path": scale_rel,
            "cutoff_path": cutoff_path.relative_to(root).as_posix(),
            "text": text,
        }


def _top_features(model_dir: Path) -> list[dict]:
    details_file = model_dir / "scorecard_details.json"
    details = shared.read_json(details_file) if details_file.is_file() else None
    if not details or not isinstance(details.get("features"), list):
        return []
    return [
        {"name": item["feature"], "iv": item["iv"], "coef": item["coef"]}
        for item in sorted(details["features"], key=lambda x: x.get("iv", 0.0), reverse=True)[:5]
    ]


def deliver_baseline(case_root, *, include_experience=False, fit=None):
    """Render a first delivery from the current verified baseline."""
    result = project_base.deliver_baseline(case_root, _spec(), include_experience=include_experience, fit=fit, extract_top_features=_top_features)
    notice = _auto_charts(case_root, fit["revision"] if fit else None)
    if notice:
        if isinstance(result, dict):
            result["text"] += f"\n\n{notice}"
        else:
            result += f"\n\n{notice}"
    return result
