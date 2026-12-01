"""Disk-backed project XGBoost workflow and scorecard comparison."""
from pathlib import Path
import shutil

import numpy as np
import pandas as pd

import project_base
import scorecard_project
import shared
import train_xgboost


def _validate_xgb_params(params):
    settings = {**train_xgboost.DEFAULT_PARAMS, **(params or {})}
    unknown = set(settings) - (set(train_xgboost.DEFAULT_PARAMS) | {"scale_pos_weight", "early_stopping_rounds"})
    if unknown:
        raise ValueError(f"未知 XGBoost 参数: {sorted(unknown)}")
    for k in train_xgboost.DEFAULT_PARAMS:
        if type(settings[k]) not in (int, float) or not np.isfinite(settings[k]):
            raise ValueError("XGBoost 参数须为有限数值")
    if "scale_pos_weight" in settings:
        spw = settings["scale_pos_weight"]
        if type(spw) not in (int, float) or not np.isfinite(spw) or spw <= 0:
            raise ValueError("scale_pos_weight 须为正数")
    if "early_stopping_rounds" in settings:
        es = settings["early_stopping_rounds"]
        if type(es) is not int or es < 1:
            raise ValueError("early_stopping_rounds 须为正整数")
    return settings


def _spec():
    return project_base.ProjectSpec(
        kind="xgboost",
        label="XGBoost",
        model_type="xgboost",
        delivery_tool="deliver_xgboost_baseline",
        default_params=train_xgboost.DEFAULT_PARAMS,
        validate_params=_validate_xgb_params,
        train_fn=lambda *a, **kw: train_xgboost.train(*a, **kw),
        include_score=False,
        deliver_title="首版 XGBoost 模型已完成开发验证核验。",
        details_filename="xgboost_details.json",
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
    return project_base.verify_baseline(case_root, revision, _spec())


def evaluate_oot(case_root, revision, oot_path):
    return project_base.evaluate_oot(case_root, revision, oot_path, _spec())


def compare_with_scorecard(case_root):
    root = Path(case_root).resolve()
    sc = scorecard_project.resume(root)
    xg = resume(root)
    if not sc.get("verification") or not xg.get("verification"):
        raise ValueError("请先分别完成并核验评分卡和 XGBoost 基线")
    if sc["verification"]["validation_sha256"] != xg["verification"]["validation_sha256"]:
        raise ValueError("评分卡与 XGBoost 使用了不同的开发验证集，无法直接对照")
    sc_preds = pd.read_csv(project_base.within(root, sc["verification"]["predictions"]))
    xg_preds = pd.read_csv(project_base.within(root, xg["verification"]["predictions"]))
    if not np.array_equal(sc_preds[["row_index", "actual_label"]], xg_preds[["row_index", "actual_label"]]):
        raise ValueError("评分卡与 XGBoost 的逐笔预测行号或实际标签不一致，无法直接对照")
    risk_deciles = {
        "scorecard": shared.prediction_risk_deciles(sc_preds),
        "xgboost": shared.prediction_risk_deciles(xg_preds),
    }
    corr = float(np.corrcoef(sc_preds["bad_probability"], xg_preds["bad_probability"])[0, 1]) if len(sc_preds) > 1 else 1.0
    sc_m = sc["verification"]["metrics"]
    xg_m = xg["verification"]["metrics"]
    comparison = {
        "validation_sha256": sc["verification"]["validation_sha256"],
        "rows": sc_m["rows"],
        "scorecard": {"model_sha256": sc["baseline"]["model_sha256"], **sc_m},
        "xgboost": {"model_sha256": xg["baseline"]["model_sha256"], **xg_m},
        "delta_xgboost_minus_scorecard": {
            "auc": float(xg_m["auc"] - sc_m["auc"]),
            "ks": float(xg_m["ks"] - sc_m["ks"]),
        },
        "probability_correlation": corr if np.isfinite(corr) else None,
        "development_risk_deciles": risk_deciles,
    }
    out_json = project_base.within(root, "workspace/xgboost/scorecard-comparison.json")
    out_md = project_base.within(root, "workspace/xgboost/scorecard-comparison.md")
    project_base.write_atomic(out_json, comparison)
    md = "\n".join([
        "# 评分卡 vs XGBoost 同样本开发验证对照", "",
        f"- **开发验证样本**：{sc_m['rows']} 笔（SHA256 `{comparison['validation_sha256'][:12]}`）",
        f"- **预测概率相关性**：{comparison['probability_correlation']:.4f}" if comparison["probability_correlation"] is not None else "- **预测概率相关性**：-",
        "", "| 模型 | AUC | KS | 模型 SHA256 |", "| --- | ---: | ---: | --- |",
        f"| 评分卡 (WOE-LR) | {sc_m['auc']:.4f} | {sc_m['ks']:.4f} | `{sc['baseline']['model_sha256'][:12]}` |",
        f"| XGBoost | {xg_m['auc']:.4f} | {xg_m['ks']:.4f} | `{xg['baseline']['model_sha256'][:12]}` |",
        f"| 差值 (XGB - SC) | {comparison['delta_xgboost_minus_scorecard']['auc']:+.4f} | {comparison['delta_xgboost_minus_scorecard']['ks']:+.4f} | - |",
        "", "## 开发验证风险分档", "",
        "第 1 档预测风险最高。两个模型分别按自身预测风险排序。", "",
        "| 档位 | 评分卡样本数 | 评分卡坏率 | XGBoost 样本数 | XGBoost 坏率 |",
        "| ---: | ---: | ---: | ---: | ---: |",
        *[
            f"| {s['decile']} | {s['sample_count']} | {s['bad_rate']:.2%} | {x['sample_count']} | {x['bad_rate']:.2%} |"
            for s, x in zip(risk_deciles["scorecard"], risk_deciles["xgboost"])
        ],
    ]) + "\n"
    out_md.write_text(md, encoding="utf8")
    return {**comparison, "json_path": out_json.relative_to(root).as_posix(), "markdown_path": out_md.relative_to(root).as_posix()}


def _top_features(model_dir: Path) -> list[dict]:
    details_file = model_dir / "xgboost_details.json"
    details = shared.read_json(details_file) if details_file.is_file() else None
    if not details or not isinstance(details.get("feature_importance"), list):
        return []
    return [
        {"name": item["feature"], "importance": item["gain"]}
        for item in details["feature_importance"][:5]
    ]


def deliver_baseline(case_root, *, include_experience=False, fit=None):
    """Render a first delivery from the current verified XGBoost baseline."""
    return project_base.deliver_baseline(case_root, _spec(), include_experience=include_experience, fit=fit, extract_top_features=_top_features)
