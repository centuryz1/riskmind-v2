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

    def _supports_caption(saver):
        try:
            sig = inspect.signature(saver)
            return "caption" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
        except (TypeError, ValueError):
            return False

    supports_caption = _supports_caption(_chart_saver)

    def save(stage, tag, title, digest, render, caption=""):
        identity = f"scorecard:{state['revision']}:{model['model_sha256']}:{stage}:{tag}:{digest}"
        current = saved.get(identity)
        if current is not None and current.is_file():
            path = str(current)
        else:
            kwargs = {"fig": render(), "key": identity}
            if supports_caption and caption:
                kwargs["caption"] = caption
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

    oot = state.get("oot_evaluation") if include_oot else None
    if oot:
        evaluation_dir = project_base.within(root, model_dir / "evaluations" / oot["input_sha256"])
        oot_receipt = shared.read_json(evaluation_dir / "receipt.json")
        if any(oot_receipt[field] != oot[field] for field in ("model_sha256", "input_sha256", "prediction_sha256", "metrics")) or oot["model_sha256"] != model["model_sha256"]:
            raise ValueError("独立 OOT 回执与当前冻结模型或项目评估记录不一致")
        oot_digest = oot_receipt["prediction_sha256"]
        oot_frame = scorecard_charts.read_predictions(evaluation_dir / "predictions.csv", oot_digest)
        oot_labels = ("Out-of-time validation", "独立 OOT")
        save("oot", "roc-ks", "独立 OOT · ROC 与 KS", oot_digest,
             lambda: scorecard_charts.discrimination(oot_labels, oot_frame, oot["metrics"], oot.get("window", "")),
             scorecard_charts.caption_discrimination("独立 OOT", oot_frame, oot["metrics"], oot.get("window", "")))
        save("oot", "score-profile", "独立 OOT · 分档坏率与分数分布", oot_digest,
             lambda: scorecard_charts.score_profile(oot_labels, oot_frame, oot["score_bands"]),
             scorecard_charts.caption_score_profile("独立 OOT", oot_frame, oot["score_bands"]))
        save("oot", "stability", "跨期稳定性 · 分布与 PSI", f"{dev_digest}:{oot_digest}",
             lambda: scorecard_charts.stability(development, oot_frame, oot["psi"]),
             scorecard_charts.caption_stability(development, oot_frame, oot["psi"]))
    return registered


def _auto_charts(case_root, revision=None, *, include_oot=True):
    if _chart_saver is not None:
        try:
            publish_charts(case_root, revision, include_oot=include_oot)
        except Exception as error:
            message = f"评分卡图表生成遇到问题：{error}"
            warnings.warn(message, stacklevel=2)
            return message


def export_report(case_root, revision):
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
        lines = [
            f"# 评分卡建模报告（口径版本 {revision[:8]}）", "",
            "## 1. 业务口径",
            f"- **样本单位**：{terms['sample_unit']}",
            f"- **预测时点**：{terms['prediction_time']}",
            f"- **标签字段**：`{terms['target']}`（{terms['label_definition']}）",
            f"- **表现期**：{terms['performance_window']}",
            f"- **划分规则**：{terms['split_rule']}",
            f"- **冻结模型 SHA256**：`{base['model_sha256']}`", "",
            "## 2. 开发验证指标与分档",
            f"- 样本数 {receipt['metrics']['rows']}，坏率 {receipt['metrics']['bad_rate']:.4f}，AUC {receipt['metrics']['auc']:.4f}，KS {receipt['metrics']['ks']:.4f}", "",
            "| 分数区间 | 样本数 | 坏样本数 | 坏率 | 累计坏率 | Lift |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
        ]
        for b in val_bands:
            lines.append(f"| {b['band']} | {b['count']} | {b['bad_count']} | {b['bad_rate']:.4f} | {b['cumulative_bad_rate']:.4f} | {b['lift']:.2f} |")
        if details:
            lines += ["", f"## 3. 入模特征与评分卡刻度（基础分 {details['base_points']:.2f}）", "", "| 特征 | IV | 系数 | VIF |", "| --- | ---: | ---: | ---: |"]
            for feat in details["features"]:
                vif = f"{feat['vif']:.2f}" if feat.get("vif") is not None else "-"
                lines.append(f"| {feat['feature']} | {feat['iv']:.4f} | {feat['coef']:.4f} | {vif} |")
        oot = version.get("oot_evaluation")
        if oot:
            oot_window = f"（{oot['window']}）" if oot.get("window") else ""
            lines += [
                "", "## 4. 独立 OOT 验证与稳定性",
                f"- 样本数 {oot['metrics']['rows']}{oot_window}，AUC {oot['metrics']['auc']:.4f}，KS {oot['metrics']['ks']:.4f}，PSI {oot['psi']['psi']:.4f}",
            ]
        comparisons = [c for c in (project_base.bundle_result(root, item) for item in version["comparisons"]) if c]
        if comparisons:
            lines += ["", "## 5. 对照实验", "", "| 问题 | 开发 AUC | 开发 KS | 模型 SHA256 |", "| --- | ---: | ---: | --- |"]
            for c in comparisons:
                lines.append(f"| {c['question']} | {c['validation_metrics']['auc']:.4f} | {c['validation_metrics']['ks']:.4f} | `{c['model_sha256'][:12]}` |")
        dest = project_base.within(root, f"workspace/scorecard/report_{revision[:8]}.md")
        dest.parent.mkdir(parents=True, exist_ok=True)
        text = "\n".join(lines) + "\n"
        dest.write_text(text, encoding="utf8")
        result = {"report_path": dest.relative_to(root).as_posix(), "text": text}
    _auto_charts(case_root, revision)
    return result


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
