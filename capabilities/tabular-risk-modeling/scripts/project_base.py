"""Shared disk-backed project workflow for tabular risk modeling baselines."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import errno
import hashlib
import os
from pathlib import Path
import shutil
import time
from typing import Any, Callable
from uuid import uuid4

import numpy as np
import pandas as pd

import shared


@dataclass(frozen=True)
class ProjectSpec:
    kind: str                 # "scorecard" or "xgboost"
    label: str                # "评分卡" or "XGBoost"
    model_type: str           # "woe_lr" or "xgboost"
    delivery_tool: str        # "deliver_scorecard_baseline" or "deliver_xgboost_baseline"
    default_params: dict
    validate_params: Callable[[dict | None], dict]
    train_fn: Callable[..., dict]
    include_score: bool
    deliver_title: str
    details_filename: str
    copy_fn: Callable[[Any, Any], Any] = shutil.copyfile


def digest(data: Any) -> str:
    return hashlib.sha256(shared.canonical(data)).hexdigest()


def _retry_windows_conflict(operation: Callable[[], Any]) -> Any:
    for attempt in range(6):
        try:
            return operation()
        except PermissionError as error:
            # Windows readers/virus scanners can briefly block an atomic move.
            if getattr(error, "winerror", None) not in (5, 32, 33) or attempt == 5:
                raise
            time.sleep(min(0.025 * 2 ** attempt, 0.2))


def _rename_staged_directory(stage: Path, destination: Path) -> None:
    def publish():
        if os.path.lexists(destination):
            raise FileExistsError(errno.EEXIST, "模型发布目标已存在", str(destination))
        stage.rename(destination)

    _retry_windows_conflict(publish)


def write_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        shared.write_json(temp, value)
        _retry_windows_conflict(lambda: temp.replace(path))
    finally:
        temp.unlink(missing_ok=True)


def within(root: Path, name: str | Path) -> Path:
    path = (root / name).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"文件不属于此项目: {name}")
    return path


@contextmanager
def project_lock(case_root: str | Path, spec: ProjectSpec):
    root = Path(case_root).resolve()
    folder = within(root, f"workspace/{spec.kind}")
    folder.mkdir(parents=True, exist_ok=True)
    lock = within(root, f"scratch/{spec.kind}-project.lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        path = folder / "project.json"
        state = shared.read_json(path) if path.exists() else {"schema": 1, "active": None, "versions": {}}
        if state.get("schema") != 1:
            raise ValueError(f"不支持的{spec.label}项目记录版本")
        yield root, path, state


def inputs_map(root: Path) -> dict[str, str]:
    files = shared.read_json(within(root, "manifests/input-files.json"))["files"]
    return {item["path"]: shared.sha256_file(within(root, item["path"])) for item in files}


def splits_map(root: Path, train: str | Path, validation: str | Path) -> dict[str, dict[str, str]]:
    result = {}
    for name, file in (("train", train), ("validation", validation)):
        src = within(root, file)
        result[name] = {"path": src.relative_to(root).as_posix(), "sha256": shared.sha256_file(src)}
    return result


def review_state(root: Path, version: dict) -> str | None:
    try:
        if inputs_map(root) != version["inputs"]:
            return "review_inputs"
    except FileNotFoundError:
        return "review_inputs"
    for split in version["splits"].values():
        path = within(root, split["path"])
        if not path.is_file() or shared.sha256_file(path) != split["sha256"]:
            return "review_splits"
    return None


def active_version(state: dict, revision: str) -> dict:
    if not revision or state["active"] != revision:
        raise ValueError("口径版本已变化，请读取当前项目记录")
    return state["versions"][revision]


def bundle_result(root: Path, entry: dict | None) -> dict | None:
    if not entry:
        return None
    path = within(root, entry["path"])
    if not path.exists():
        if entry.get("model_sha256"):
            raise ValueError("已登记的冻结模型缺失，请从原版本恢复后复核")
        return None
    _, manifest, sha = shared.verify_bundle(path)
    receipt = shared.read_json(path / "experiment.json")
    if (sha != receipt["model_sha256"] or sha != entry.get("model_sha256", sha)
            or manifest["features"] != entry["features"] or manifest["params"] != entry["params"]
            or receipt["baseline_sha256"] != entry["baseline_sha256"]):
        raise ValueError("模型与实验记录校验不一致")
    return {"path": entry["path"], "model_sha256": sha, "features": manifest["features"],
            "validation_metrics": manifest["validation_metrics"], "question": entry["question"],
            "baseline_sha256": entry["baseline_sha256"]}


def is_verified(root: Path, baseline: dict | None, receipt: dict | None) -> bool:
    if not baseline or not receipt or receipt["model_sha256"] != baseline["model_sha256"]:
        return False
    predictions = within(root, receipt["predictions"])
    report = predictions.parent / "development-verification.json"
    if not predictions.is_file() or shared.sha256_file(predictions) != receipt["predictions_sha256"]:
        return False
    try:
        return report.is_file() and shared.read_json(report) == receipt
    except (ValueError, UnicodeError):
        return False


def build_view(root: Path, state: dict, spec: ProjectSpec) -> dict:
    revision = state["active"]
    if revision is None:
        workspace = root / "workspace"
        paths = [p.parent.relative_to(root).as_posix() for p in workspace.rglob("freeze.json")
                 if p.resolve().is_relative_to(workspace) and not p.is_relative_to(workspace / spec.kind)]
        return {"next": "record_scope", "existing_model_paths": sorted(paths)}
    version = state["versions"][revision]
    review = review_state(root, version)
    base = None if review else bundle_result(root, version["baseline"])
    comparisons = []
    if not review:
        for item in version["comparisons"]:
            completed = bundle_result(root, item)
            comparisons.append(completed or {**item, "status": "failed" if item.get("error") else "interrupted"})
    verified = is_verified(root, base, version["verification"])
    next_action = review
    if not next_action:
        if not base:
            next_action = "review_baseline" if (version["baseline"] or {}).get("error") else "fit_baseline"
        elif not verified:
            next_action = "verify_baseline"
        elif any(item.get("status") == "interrupted" for item in comparisons):
            next_action = "resume_comparison"
        elif any(item.get("status") == "failed" for item in comparisons):
            next_action = "review_comparison"
        else:
            next_action = "deliver"
    return {"revision": revision, "previous_revision": version["previous_revision"], "changed_fields": version["changed_fields"],
            "terms": version["terms"], "baseline": base,
            "baseline_plan": version["baseline"], "splits": version["splits"],
            "split_reuse_reason": version.get("split_reuse_reason"), "comparisons": comparisons,
            "remaining_comparisons": version["budget"] - len(version["comparisons"]),
            "verification": version["verification"] if verified else None,
            "oot_evaluation": version.get("oot_evaluation"),
            "next": next_action}


def resume(case_root: str | Path, spec: ProjectSpec) -> dict:
    with project_lock(case_root, spec) as (root, _, state):
        return build_view(root, state, spec)


def check_sources(root: Path, sources: Any) -> None:
    if not isinstance(sources, dict) or not sources:
        raise ValueError("请记录字典位置、对话原话或已提交的问答引用")
    for source in sources.values():
        if isinstance(source, str) and source.strip():
            continue
        if not isinstance(source, dict) or not all(isinstance(source.get(k), str) and source[k].strip()
                for k in ("session_id", "request_id", "question_id", "quote")):
            raise ValueError("缺少完整的用户回答引用")
        file = within(root, "runtime/agent-interactions.json")
        sessions = shared.read_json(file)["sessions"] if file.exists() else {}
        requests = sessions.get(source["session_id"], {}).get("requests", {})
        request = requests.get(source["request_id"], {})
        actual = request.get("answers", {}).get(source["question_id"], "")
        if request.get("status") != "answered" or source["quote"] not in actual:
            raise ValueError("建模口径引用与项目中已提交的真实回答不符")


def record_scope(case_root: str | Path, terms: dict, spec: ProjectSpec, *, previous: str | None = None, comparison_budget: int | None = None) -> dict:
    for key in ("sample_unit", "prediction_time", "target", "label_definition", "performance_window", "split_rule"):
        if not isinstance(terms.get(key), str) or not terms[key].strip():
            raise ValueError(f"缺少已核实的建模口径: {key}")
    excluded = terms.get("excluded_features", [])
    if not isinstance(excluded, list) or not all(isinstance(f, str) for f in excluded):
        raise ValueError("排除字段须为列表")
    if comparison_budget is not None and (type(comparison_budget) is not int or comparison_budget < 0):
        raise ValueError("追加实验预算须为非负整数")
    with project_lock(case_root, spec) as (root, path, state):
        check_sources(root, terms.get("sources"))
        inputs = inputs_map(root)
        active = state["active"]
        old = state["versions"].get(active)
        if previous is not None and previous != active:
            raise ValueError("口径版本已变化")
        same = old and old["terms"] == terms and old["inputs"] == inputs
        if same and review_state(root, old) != "review_splits":
            if comparison_budget is not None and comparison_budget != old["budget"]:
                if previous != active or comparison_budget < len(old["comparisons"]):
                    raise ValueError("调整预算须引用当前版本，且需覆盖已有实验")
                old["budget"] = comparison_budget
                write_atomic(path, state)
            return build_view(root, state, spec)
        if active and previous != active:
            raise ValueError("更新建模口径或数据划分须引用上一版本")
        revision = uuid4().hex
        state["active"] = revision
        changed = sorted(k for k in set(old["terms"]) | set(terms) if old["terms"].get(k) != terms.get(k)) if old else []
        if old and old["inputs"] != inputs:
            changed.append("inputs")
        if old and review_state(root, old) == "review_splits":
            changed.append("splits")
        default_budget = old["budget"] if old else 1
        state["versions"][revision] = {"terms": terms, "inputs": inputs, "splits": {}, "baseline": None,
                                      "previous_revision": active, "changed_fields": changed,
                                      "comparisons": [], "budget": (default_budget if comparison_budget is None else comparison_budget),
                                      "verification": None}
        write_atomic(path, state)
        return build_view(root, state, spec)


def _check_recipe(manifest: dict, version: dict, entry: dict, spec: ProjectSpec) -> None:
    terms = version["terms"]
    expected = {"model_type": spec.model_type, "target": terms["target"], "features": entry["features"], "params": entry["params"],
                "id_column": terms.get("id_column"), "time_column": terms.get("time_column")}
    if (any(manifest.get(k) != v for k, v in expected.items()) or
            any(manifest["inputs"][k]["sha256"] != v["sha256"] for k, v in version["splits"].items())):
        raise ValueError("已有模型与当前配置或开发输入不一致")


def _check_inputs(root: Path, version: dict) -> None:
    if review_state(root, version):
        raise ValueError("数据划分或项目输入已变化，请重新核对口径和受影响的实验")


def _publish_model(root: Path, revision: str, version: dict, entry: dict, spec: ProjectSpec) -> tuple[str, bool]:
    dest = within(root, entry["path"])
    stage = within(root, Path(f"scratch/{spec.kind}-staging") / revision / dest.name)
    frozen = (stage / "freeze.json").is_file()
    adopted = entry.get("adopted_from")
    if not frozen:
        stage.mkdir(parents=True, exist_ok=True)
        for name in ("preprocess.json", "model.json", "manifest.json", "freeze.pending", spec.details_filename):
            (stage / name).unlink(missing_ok=True)
        if adopted:
            source = within(root, adopted)
            for name in ("model.json", "manifest.json", "preprocess.json"):
                spec.copy_fn(source / name, stage / name)
            if (source / spec.details_filename).is_file():
                spec.copy_fn(source / spec.details_filename, stage / spec.details_filename)
            spec.copy_fn(source / "freeze.json", stage / "freeze.pending")
            _retry_windows_conflict(lambda: (stage / "freeze.pending").replace(stage / "freeze.json"))
        else:
            terms, splits = version["terms"], version["splits"]
            spec.train_fn(root / splits["train"]["path"], root / splits["validation"]["path"],
                          terms["target"], entry["features"], stage, params=entry["params"],
                          id_column=terms.get("id_column"), time_column=terms.get("time_column"))
    _, manifest, sha = shared.verify_bundle(stage)
    _check_recipe(manifest, version, entry, spec)
    if adopted and sha != entry["adopted_sha256"]:
        raise ValueError("原有模型的校验和发生变化，请复核来源")
    _check_inputs(root, version)
    shared.write_json(stage / "experiment.json", {**entry, "revision": revision, "model_sha256": sha})
    dest.parent.mkdir(parents=True, exist_ok=True)
    _rename_staged_directory(stage, dest)
    return sha, frozen or adopted is not None


def fit_entry(root: Path, path: Path, state: dict, version: dict, features: list[str], params: dict | None, question: str | None, baseline_sha: str | None, spec: ProjectSpec, existing_model: str | Path | None = None) -> dict:
    terms = version["terms"]
    if not isinstance(features, list) or not features or any(not isinstance(f, str) or not f for f in features) or len(features) != len(set(features)):
        raise ValueError("请提供唯一且非空的特征列表")
    if set(features) & set(terms.get("excluded_features", [])):
        raise ValueError("候选特征包含口径已排除的字段")
    if set(features) & {terms["target"], terms.get("time_column"), terms.get("id_column")}:
        raise ValueError("标签、已声明的主体或时间不能入模")
    settings = spec.validate_params(params)
    key = digest({"features": features, "params": {k: (v if isinstance(v, (bool, str)) else float(v)) for k, v in settings.items()}})
    rel = f"workspace/{spec.kind}/models/{state['active']}/{key}"
    entry = {"path": rel, "features": features, "params": settings, "question": question, "baseline_sha256": baseline_sha}
    base = version["baseline"]
    if base and base["path"] == rel:
        entry = base
    elif baseline_sha is None:
        if base and not base.get("error"):
            raise ValueError("此版本已有基线，更改实验配置请使用 compare 并说明问题")
        version["baseline"] = entry
    else:
        prior = next((trial for trial in version["comparisons"] if trial["path"] == rel), None)
        if prior:
            entry = prior
        else:
            if len(version["comparisons"]) >= version["budget"]:
                raise ValueError("追加实验预算已用完，请交付基线及已有对照")
            version["comparisons"].append(entry)
    existing = bundle_result(root, entry)
    if existing:
        return {**existing, "reused": True}
    if existing_model is not None:
        source = within(root, existing_model)
        if not source.is_relative_to(root / "workspace"):
            raise ValueError("请选择本项目工作区中已有的冻结模型")
        _, manifest, sha = shared.verify_bundle(source)
        _check_recipe(manifest, version, entry, spec)
        if entry.get("adopted_sha256", sha) != sha:
            raise ValueError("此前已登记不同的原有模型，请复核来源")
        entry["adopted_from"] = source.relative_to(root).as_posix()
        entry["adopted_sha256"] = sha
    entry["attempts"] = entry.get("attempts", 0) + 1
    entry.pop("error", None)
    write_atomic(path, state)
    try:
        sha, reused = _publish_model(root, state["active"], version, entry, spec)
    except Exception as error:
        entry["error"] = str(error)
        write_atomic(path, state)
        raise
    entry["model_sha256"] = sha
    write_atomic(path, state)
    return {**bundle_result(root, entry), "reused": reused}


def bind_splits(state: dict, version: dict, splits: dict, reuse_reason: str | None) -> None:
    if version["splits"]:
        if version["splits"] != splits:
            raise ValueError("此版本已绑定不同的数据划分")
        return
    changed = set()
    prior = version
    while prior["previous_revision"]:
        changed.update(prior["changed_fields"])
        prior = state["versions"][prior["previous_revision"]]
        if prior["splits"]:
            break
    defining_fields = {"target", "label_definition", "performance_window", "sample_unit", "prediction_time",
                       "split_rule", "id_column", "time_column", "inputs"}
    if prior["splits"] and changed & defining_fields:
        identical = all(prior["splits"][k]["sha256"] == item["sha256"] for k, item in splits.items())
        if identical:
            if not isinstance(reuse_reason, str) or not reuse_reason.strip():
                raise ValueError("口径或输入已变化，但两份切分仍与旧版完全一致。请重新生成，或提供核查后一致的依据 split_reuse_reason")
            version["split_reuse_reason"] = reuse_reason.strip()
    version["splits"] = splits


def baseline(case_root: str | Path, revision: str, train: str | Path, validation: str | Path, features: list[str], spec: ProjectSpec, *, params: dict | None = None, existing_model: str | Path | None = None, split_reuse_reason: str | None = None) -> dict:
    with project_lock(case_root, spec) as (root, path, state):
        version = active_version(state, revision)
        _check_inputs(root, version)
        splits = splits_map(root, train, validation)
        bind_splits(state, version, splits, split_reuse_reason)
        model = fit_entry(root, path, state, version, features, params, None, None, spec, existing_model)
        return {**model, "delivery_tool": spec.delivery_tool}


def compare(case_root: str | Path, revision: str, question: str, features: list[str], spec: ProjectSpec, *, params: dict | None = None) -> dict:
    if not isinstance(question, str) or not question.strip():
        raise ValueError("追加实验需要明确要验证的问题")
    with project_lock(case_root, spec) as (root, path, state):
        version = active_version(state, revision)
        _check_inputs(root, version)
        base = bundle_result(root, version["baseline"])
        if not base:
            raise ValueError("请先完成基线")
        if not is_verified(root, base, version["verification"]):
            raise ValueError("请先核验并交付基线，再追加对照")
        return fit_entry(root, path, state, version, features, params, question.strip(), base["model_sha256"], spec)


def verify_baseline(case_root: str | Path, revision: str, spec: ProjectSpec) -> dict:
    with project_lock(case_root, spec) as (root, path, state):
        version = active_version(state, revision)
        _check_inputs(root, version)
        base = bundle_result(root, version["baseline"])
        if not base:
            raise ValueError("请先完成基线")
        model = root / base["path"]
        terms = version["terms"]
        split = version["splits"]["validation"]
        frame, sha = shared.read_table(root / split["path"], terms.get("id_column"), terms.get("time_column"))
        if sha != split["sha256"]:
            raise ValueError("验证划分已变化")
        labels = shared.validate_columns(frame, terms["target"], base["features"], terms.get("id_column"), terms.get("time_column"))
        probabilities = shared.predict(model, frame)
        metrics = shared.metrics(labels, probabilities)
        if any(not np.isclose(value, base["validation_metrics"][key], rtol=0, atol=1e-10) for key, value in metrics.items()):
            raise ValueError("重新载入模型后开发验证指标与冻结记录不一致")
        row_data: dict[str, Any] = {"row_index": np.arange(len(frame)), "actual_label": labels, "bad_probability": probabilities}
        if spec.include_score:
            row_data["score"] = shared.score(model, frame)
        rows = pd.DataFrame(row_data)
        if terms.get("id_column"):
            rows["subject_id"] = frame[terms["id_column"]].to_numpy()
        if terms.get("time_column"):
            rows["observation_time"] = frame[terms["time_column"]].to_numpy()
        data = rows.to_csv(index=False).encode("utf8")
        csv = model / "development-predictions.csv"
        receipt = {"revision": revision, "model_sha256": base["model_sha256"], "validation_sha256": sha, "metrics": metrics,
                   "predictions": csv.relative_to(root).as_posix(), "predictions_sha256": hashlib.sha256(data).hexdigest()}
        if version["verification"] == receipt and is_verified(root, base, receipt):
            return {**receipt, "reused": True}
        temp = csv.with_name(f".predictions.{uuid4().hex}.tmp")
        try:
            temp.write_bytes(data)
            temp.replace(csv)
        finally:
            temp.unlink(missing_ok=True)
        write_atomic(model / "development-verification.json", receipt)
        version["verification"] = receipt
        write_atomic(path, state)
        return {**receipt, "reused": False}


def evaluate_oot(case_root: str | Path, revision: str, oot_path: str | Path, spec: ProjectSpec) -> dict:
    with project_lock(case_root, spec) as (root, path, state):
        version = active_version(state, revision)
        _check_inputs(root, version)
        base = bundle_result(root, version["baseline"])
        if not base or not is_verified(root, base, version["verification"]):
            raise ValueError("请先核验并交付基线，再评估独立 OOT")
        oot_file = within(root, oot_path)
        terms = version["terms"]
        model_dir = root / base["path"]
        ev = shared.evaluate(model_dir, oot_file, terms["target"])
        val_preds = pd.read_csv(within(root, version["verification"]["predictions"]))
        oot_preds = pd.read_csv(ev["prediction_path"])
        psi = shared.compute_psi(val_preds["bad_probability"].to_numpy(), oot_preds["bad_probability"].to_numpy())
        bands = shared.score_bands(
            oot_preds["actual_label"].to_numpy(),
            oot_preds["bad_probability"].to_numpy(),
            oot_preds["score"].to_numpy() if "score" in oot_preds.columns else None,
        )
        window = ""
        if terms.get("time_column"):
            frame, input_sha = shared.read_table(oot_file, terms.get("id_column"), terms.get("time_column"))
            desc = shared.describe_split(frame, input_sha, terms["target"], base["features"], terms.get("id_column"), terms.get("time_column"))
            period = desc.get("time")
            if period:
                window = " 至 ".join(period[k].removesuffix("T00:00:00+00:00") for k in ("min", "max"))
        report = {**ev, "oot_path": oot_file.relative_to(root).as_posix(), "window": window, "psi": psi, "score_bands": bands}
        portable_report = {**report, **{field: within(root, report[field]).relative_to(root).as_posix()
                                       for field in ("receipt_path", "prediction_path")}}
        write_atomic(model_dir / "oot-report.json", portable_report)
        version["oot_evaluation"] = portable_report
        write_atomic(path, state)
        return report


def _label_dictionary_quote(root: Path, target: str) -> str | None:
    inputs = shared.read_json(within(root, "manifests/input-files.json"))["files"]
    dictionary = next((item for item in inputs if item.get("role") == "dictionary"), None)
    if dictionary is None:
        return None
    try:
        rows, _ = shared.read_table(within(root, dictionary["path"]))
    except (ValueError, UnicodeError, OSError, ImportError):
        return None
    if not {"field", "definition"} <= set(rows.columns):
        return None
    matches = rows.loc[rows["field"].astype("string").str.strip().eq(target), "definition"].dropna().unique()
    if len(matches) == 1:
        return " ".join(str(matches[0]).split())[:500]
    return None


def deliver_baseline(case_root: str | Path, spec: ProjectSpec, *, include_experience: bool = False, fit: dict | None = None, extract_top_features: Callable[[Path], list[dict]] | None = None):
    fitted = None
    if fit is not None:
        fitted = baseline(case_root, fit["revision"], fit["trainPath"], fit["validationPath"], fit["features"], spec)
    state = resume(case_root, spec)
    if state["next"] not in {"verify_baseline", "deliver"}:
        raise ValueError(f"{spec.label}尚未就绪，请先处理 {state['next']}")
    model = state["baseline"]
    if fitted and (fit["revision"] != state["revision"] or fitted["model_sha256"] != model["model_sha256"]):
        raise ValueError("基线训练后项目版本发生变化，请核对要交付的版本")
    receipt = state["verification"] or verify_baseline(case_root, state["revision"], spec)
    terms = state["terms"]
    metrics = receipt["metrics"]
    root = Path(case_root).resolve()
    _, manifest, model_sha = shared.verify_bundle(within(root, model["path"]))
    if model_sha != receipt["model_sha256"] or manifest["inputs"]["validation"]["sha256"] != receipt["validation_sha256"]:
        raise ValueError("交付模型或开发验证数据与回执不一致")
    dictionary_quote = _label_dictionary_quote(root, terms["target"])
    sample_lines = []
    samples = {}
    for name, label in (("train", "开发训练样本"), ("validation", "开发验证样本")):
        split = manifest["inputs"][name]
        period = split.get("time")
        window = " 至 ".join(period[key].removesuffix("T00:00:00+00:00") for key in ("min", "max")) if period else ""
        samples[name] = {"rows": split["rows"], "window": window}
        sample_lines.append(f"- **{label}** {split['rows']} 笔{f'，{window}' if window else ''}。")
    score_note = ["- 分数越高，模型预测的坏样本概率越低。"] if spec.include_score else []
    pred_label = "逐笔概率和分数" if spec.include_score else "逐笔预测概率"
    text = "\n".join([
        spec.deliver_title, "",
        f"- **标签口径** {terms['label_definition'].strip().rstrip('。')}。",
        f"- **表现期** {terms['performance_window'].strip().rstrip('。')}。",
        *([f"- **标签字典原文** {dictionary_quote}"] if dictionary_quote else []),
        *sample_lines,
        f"- **入模字段** {', '.join(model['features'])}。",
        f"- **开发验证** {metrics['rows']} 笔，AUC {metrics['auc']:.4f}，KS {metrics['ks']:.4f}。",
        *score_note, "",
        f"- **{pred_label}** `{receipt['predictions']}`",
        f"- **冻结模型目录** `{model['path']}`",
        f"- **开发验证回执** `{model['path']}/development-verification.json`",
        "", "可在项目成果面板下载文件。",
    ])
    if not include_experience:
        return text
    model_dir = within(root, model["path"])
    top_features = extract_top_features(model_dir) if extract_top_features else []
    oot_eval = state.get("oot_evaluation")
    oot_summary = None
    if oot_eval:
        oot_summary = {
            "rows": oot_eval["metrics"]["rows"],
            "window": oot_eval.get("window", ""),
            "auc": oot_eval["metrics"]["auc"],
            "ks": oot_eval["metrics"]["ks"],
            "psi": oot_eval.get("psi", {}).get("psi"),
        }
    comp_summaries = [
        {"question": c["question"], "aucDelta": c["validation_metrics"]["auc"] - metrics["auc"], "ksDelta": c["validation_metrics"]["ks"] - metrics["ks"]}
        for c in state.get("comparisons", []) if c.get("validation_metrics")
    ]
    experience = {
        "modelSha256": model_sha,
        "modelType": spec.model_type,
        "featureCount": len(model["features"]),
        "features": list(model["features"]),
        "topFeatures": top_features,
        "train": samples["train"],
        "validation": {**samples["validation"], "auc": metrics["auc"], "ks": metrics["ks"]},
        **({"oot": oot_summary} if oot_summary else {}),
        **({"comparisons": comp_summaries} if comp_summaries else {}),
    }
    return {"text": text, "experience": experience}
