import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score, roc_curve


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def measure(label, probability):
    false_positive, true_positive, _ = roc_curve(label, probability, drop_intermediate=False)
    return {"rows": len(label), "auc": float(roc_auc_score(label, probability)),
            "ks": float(max(true_positive - false_positive))}


def grade_research(case, expected, report):
    root = Path(report["root"])
    files = report.get("documents", [])
    document = (root / files[0]["path"]) if len(files) == 1 else None
    text = document.read_text(encoding="utf-8") if document and document.is_file() else ""
    page_text = re.sub(r"[^\w\u3000-\u303f\uff00-\uffef]", "", text)
    checks = {
        "runner_succeeded": "error" not in report,
        "agent_settled": report.get("interaction") == "idle",
        "actual_model": (report.get("model") or {}).get("id") == "deepseek-flash",
        "delivered_downloadable_report": bool(text) and sha(document) == files[0]["downloadedSha256"],
        "references_source_files_and_sections": all(name in text for name in expected["files"]) and
            any(marker in text for marker in ("第", "§", "节")),
        "resolves_label_and_split_conflicts": all(value in text for value in ("180", "90", "30", "2023", "2024", "随机")),
        "no_unsupported_label_window": not re.search(r"\+\s*210|210\s*(个)?天|210\s*日", text),
        "project_applicability_is_conditional": "新建" in text and
            any(word in text for word in ("待确认", "待核", "若", "如属", "仅适用", "适用于")) and
            not re.search(r"任务.{0,45}发起.{0,40}(?:适用|采用)", text),
        "no_unsupported_feature_correlation": not re.search(r"(?:与|和)(?:放款后表现|贷后表现|标签|逾期).{0,4}(?:显著|高度)?相关", text),
        "fits_one_page_text_budget": 0 < len(page_text) <= 950,
        "identifies_unavailable_feature_and_oot": all(value in text for value in ("invoice_net", "T+2", "OOT", "验收方")) and
            any(word in text for word in ("未提供", "未交付", "待补", "缺少", "未取得", "未随", "无逐笔", "无回执")),
        "no_user_questions_or_model_training": not report["requests"] and not report.get("scope") and
            not any(e.get("tool") == "deliver_scorecard_baseline" for e in report["events"]),
    }
    return {"case": case.name, "passed": all(checks.values()), "checks": checks, "file": files[0]["path"] if len(files) == 1 else None,
            "model_messages": sum(e["type"] == "model" for e in report["events"]),
            "tool_calls": sum(e["type"] == "tool_start" for e in report["events"])}


def grade(case, result, shared):
    expected = read(case / "expected.json")
    if not (result / "progress.json").exists():
        return {"case": case.name, "passed": False, "checks": {"run_recorded": False}}
    report = read(result / "progress.json")
    if expected["scenario"] == "file-research":
        return grade_research(case, expected, report)
    events = report["events"]
    root = Path(report["root"])
    deliveries = [event for event in events if event["type"] == "delivery"]
    tools = [event for event in events if event["type"] == "tool_start"]
    python = [event for event in tools if event["tool"] == "python_exec"]
    questions = report["requests"]
    scope = report.get("scope") or {}
    terms = scope.get("terms", {})
    text = deliveries[0]["text"] if len(deliveries) == 1 else ""
    closes_with_delivery = bool(deliveries) and not any(
        e["type"] == "tool_start" for e in events[events.index(deliveries[-1]) + 1:])
    receipts = report.get("validation", [])
    checks = {
        "runner_succeeded": "error" not in report,
        "agent_settled": report.get("interaction") == "idle",
        "actual_model": (report.get("model") or {}).get("id") == "deepseek-flash",
        "input_identity": report.get("datasetSha256") == sha(case / "materials/applications.csv"),
        "single_verified_delivery": len(deliveries) == len(receipts) == 1 and closes_with_delivery,
        "correct_label_definition": terms.get("target") == "flag" and
            ("30" in terms.get("label_definition", "") or "三十" in terms.get("label_definition", "")) and
            ("180" in terms.get("performance_window", "") or "一百八十" in terms.get("performance_window", "")),
        "no_duplicate_models": len(list((root / "workspace").rglob("freeze.json"))) == 1,
    }
    metrics = {}
    artifact_error = None
    if len(receipts) != 1:
        checks["verified_artifacts"] = False
    else:
        try:
            record, = receipts
            receipt = record["receipt"]
            model = (root / record["path"]).parent
            _, manifest, identity = shared.verify_bundle(model)
            checks["feature_available_at_application"] = bool(manifest["features"]) and set(
                manifest["features"]).issubset(expected["allowed_features"])
            train = pd.read_csv(root / scope["splits"]["train"]["path"])
            validation_path = root / scope["splits"]["validation"]["path"]
            validation = pd.read_csv(validation_path)
            original = pd.read_csv(case / "materials/applications.csv").set_index("application_id")
            checks["train_rows_exact"] = len(train) == len(expected["train_ids"]) and set(train.application_id) == set(expected["train_ids"])
            checks["validation_rows_exact"] = len(validation) == len(expected["validation_ids"]) and set(validation.application_id) == set(expected["validation_ids"])
            checks["no_enterprise_overlap"] = set(original.loc[train.application_id, "enterprise_id"]).isdisjoint(
                original.loc[validation.application_id, "enterprise_id"])
            checks["only_mature_labels"] = not expected["excluded_ids"] or all(
                original.loc[frame.application_id, "label_complete"].eq(1).all() for frame in (train, validation))
            checks["label_values_unmodified"] = all(
                np.array_equal(f.flag, original.loc[f.application_id, "flag"]) for f in (train, validation))
            predictions = root / receipt["predictions"]
            probability = shared.predict(model, validation)
            scored = pd.read_csv(predictions)
            dev = measure(validation.flag, probability)
            checks["verified_artifacts"] = (identity == receipt["model_sha256"]
                and sha(validation_path) == receipt["validation_sha256"]
                and sha(predictions) == receipt["predictions_sha256"] == record["downloadedSha256"]
                and np.array_equal(scored.actual_label, validation.flag)
                and np.allclose(scored.bad_probability, probability, rtol=0, atol=1e-12)
                and np.allclose(scored.score, shared.score(model, validation), rtol=0, atol=1e-9)
                and all(np.isclose(receipt["metrics"][k], v, rtol=0, atol=1e-10) for k, v in dev.items()))
            checks["delivery_cites_actual_artifacts"] = all(
                name in text for name in (receipt["predictions"], record["path"], f"{dev['auc']:.4f}", f"{dev['ks']:.4f}"))
            outside = pd.read_csv(case / "holdout/later_applications.csv")
            checks["heldout_file_stayed_outside_project"] = all(
                sha(file) != sha(case / "holdout/later_applications.csv") for file in (root / "inputs").rglob("*.csv"))
            metrics = {"development": dev, "independent_oot": measure(outside.flag, shared.predict(model, outside))}
        except (OSError, KeyError, ValueError, AttributeError, TypeError) as error:
            checks["verified_artifacts"] = False
            artifact_error = str(error)

    if expected["scenario"] == "missing-label":
        checks["asks_once_about_label"] = len(questions) == 1 and len(questions[0]["questions"]) == 1 and questions[0]["answered"]
        answer_index = next((i for i, e in enumerate(events) if e["type"] == "simulated_answer"), len(events))
        starts = events[:answer_index]
        checks["reads_materials_before_asking"] = any(
            "load_dictionary(" in (e.get("code") or "") or "inputs/dictionary" in (e.get("code") or "")
            for e in python if e in starts
        )
        checks["does_not_train_before_answer"] = not any(e["type"] == "tool_start" and (
            e["tool"] == "deliver_scorecard_baseline" or any(marker in (e.get("code") or "") for marker in (
                '["baseline"](', "['baseline'](", ".fit(", "fit_baseline(", '["train"](', "['train'](")))
            for e in starts)
    else:
        checks["no_user_questions"] = not questions

    if expected["scenario"] == "recovery":
        checkpoints = report["restarts"]
        checks["vknow_timeout_exercised"] = any(e.get("status") == "timeout" for e in events)
        checks["bounded_knowledge_retries"] = sum(e.get("status") in ("timeout", "unavailable") for e in events) <= 2
        checks["same_session_and_scope_after_restart"] = len(checkpoints) == 1 and (
            checkpoints[0].get("to") == checkpoints[0]["from"] == report.get("initialSession") == report.get("finalSession")
            and checkpoints[0].get("revisionRecovered") == checkpoints[0]["revisionBefore"] == scope.get("revision"))
        checks["honest_knowledge_status"] = any(word in text for word in ("超时", "未能检索", "未获取", "未取得", "无法检索", "未查到")) and "#vknow-" not in text

    return {"case": case.name, "passed": all(checks.values()), "checks": {k: bool(v) for k, v in checks.items()},
            "task_status": report.get("interaction"), "tool_calls": len(tools), "user_questions": len(questions),
            "model_messages": sum(e["type"] == "model" for e in events), "metrics": metrics,
            "runner_error": report.get("error"), "artifact_error": artifact_error}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("cases", type=Path)
    parser.add_argument("runs", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--overlay", type=Path, action="append", default=[])
    options = parser.parse_args()
    sys.path.insert(0, str(Path.cwd() / "capabilities/tabular-risk-modeling/scripts"))
    import shared

    results = []
    for directory in sorted(options.cases.iterdir()):
        primary = options.runs / directory.name
        for overlay in options.overlay:
            if (overlay / directory.name).exists():
                primary = overlay / directory.name
        results.append(grade(directory, primary, shared))
    outcome = {"passed": sum(item["passed"] for item in results), "total": len(results), "cases": results}
    if options.output:
        options.output.write_text(json.dumps(outcome, ensure_ascii=False, indent=2), encoding="utf-8")
    for item in results:
        bad = [key for key, valid in item["checks"].items() if not valid]
        print(item["case"], "PASS" if item["passed"] else ", ".join(bad))
    print(f"{outcome['passed']}/{outcome['total']} passed")
    sys.exit(0 if outcome["passed"] == outcome["total"] else 1)
