"""Verify delivered models without training or changing project records.

Maintainers may explicitly migrate legacy evaluation references after a backup:
  python scripts/verify-demo-models.py --migrate --backup-dir <new external folder>
"""
import argparse
import json
import shutil
import sys
from pathlib import Path, PurePosixPath, PureWindowsPath

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "capabilities/tabular-risk-modeling/scripts"))
import numpy as np
import pandas as pd
import shared


def read_json(file):
    return json.loads(file.read_text(encoding="utf-8-sig"))


def case_file(root, relative):
    if (not isinstance(relative, str) or not relative or "\\" in relative
            or PurePosixPath(relative).is_absolute() or PureWindowsPath(relative).drive
            or any(part in ("", ".", "..") for part in relative.split("/"))):
        raise ValueError(f"Persistent paths must be canonical and relative: {relative}")
    file = (root / relative).resolve()
    if not file.is_relative_to(root):
        raise ValueError(f"Path escapes project: {relative}")
    return file


def write_atomic(file, value):
    temporary = file.with_suffix(".pending")
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


def migration_plan(repo):
    plans = []
    for state_file in sorted((repo / "workbench").glob("*/workspace/*/project.json")):
        state = read_json(state_file)
        if not isinstance(state.get("versions"), dict):
            continue
        root = state_file.parents[2].resolve()
        for revision, version in state["versions"].items():
            baseline = version.get("baseline")
            if not baseline:
                continue
            model = case_file(root, baseline["path"])
            report = version.get("oot_evaluation")
            if report:
                shared.evaluation_paths(model, report, case_root=root)
                oot_report = model / "oot-report.json"
                if oot_report.exists():
                    shared.evaluation_paths(model, read_json(oot_report), case_root=root)
                plans.append((state_file, root, model, revision))
    return plans


def migrate(repo, backup):
    if backup.exists() or backup.is_relative_to(repo):
        raise ValueError("Backup must be a new directory outside the repository")
    plans = migration_plan(repo)  # Check every source before changing any record.
    backup.mkdir(parents=True)
    for state_file, root, model, _ in plans:
        for file in [state_file, model / "oot-report.json", *model.glob("evaluations/*/receipt.json"),
                     *model.glob("evaluations/*/predictions.csv"), *model.glob("eval/*/receipt.json"),
                     *model.glob("eval/*/predictions.csv")]:
            if file.exists():
                destination = backup / file.relative_to(repo)
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(file, destination)
    for state_file, root, model, revision in plans:
        state = read_json(state_file)
        report = state["versions"][revision]["oot_evaluation"]
        receipt, predictions = shared.evaluation_paths(model, report, case_root=root, migrate=True)
        portable = {**report, "receipt_path": receipt.relative_to(root).as_posix(),
                    "prediction_path": predictions.relative_to(root).as_posix()}
        state["versions"][revision]["oot_evaluation"] = portable
        write_atomic(model / "oot-report.json", portable)
        write_atomic(state_file, state)
    print(f"Migrated {len(plans)} verified evaluations; originals saved in {backup}")


def verify_prediction(model, frame, saved):
    probability = shared.predict(model, frame)
    if probability.dtype == np.float32:
        # Original XGBoost CSVs serialize float32 in its shortest round-trip form.
        np.testing.assert_array_equal(probability, saved["bad_probability"].to_numpy(dtype=np.float32))
    else:
        np.testing.assert_allclose(probability, saved["bad_probability"].to_numpy(), rtol=1e-12, atol=1e-12)
    manifest = read_json(model / "manifest.json")
    np.testing.assert_array_equal(frame[manifest["target"]].to_numpy(), saved["actual_label"].to_numpy())
    if manifest["model_type"] == "woe_lr":
        np.testing.assert_allclose(shared.score(model, frame), saved["score"].to_numpy(), rtol=1e-12, atol=1e-10)


def verify(repo):
    snapshot = read_json(repo / "demo/manifest.json")
    demo_ids = ["供应链订单贷-演示", "微业贷-演示", "票税贷-演示", "科企贷-演示"]
    if sorted(entry["id"] for entry in snapshot["cases"]) != sorted(demo_ids):
        raise ValueError("All four demo cases are required")
    prefixes = [f"workbench/{name}" for name in demo_ids] + [relative for relative in snapshot["supplemental_paths"] if relative.startswith("workbench/")]
    expected_models = {file.parent.relative_to(repo).as_posix() for relative in prefixes
                       for file in case_file(repo, relative).glob("workspace/**/freeze.json")}
    declared_models = [item["path"] for item in snapshot["models"]]
    if not expected_models or set(declared_models) != expected_models or len(set(declared_models)) != len(declared_models):
        raise ValueError("Frozen model inventory is incomplete or duplicated")
    count, evaluations = 0, 0
    for record in snapshot["models"]:
        root = case_file(repo, record["case_path"])
        model = case_file(repo, record["path"])
        _, manifest, model_sha = shared.verify_bundle(model)
        if model_sha != record["model_sha256"]:
            raise ValueError(f"Frozen model identity mismatch: {record['path']}")
        state = read_json(case_file(repo, record["project_path"]))
        relative_model = model.relative_to(root).as_posix()
        versions = [version for version in state["versions"].values()
                    if (version.get("baseline") or {}).get("path") == relative_model]
        if len(versions) != 1:
            raise ValueError(f"Expected one project version for {record['path']}")
        version = versions[0]
        baseline = version["baseline"]
        if (baseline["model_sha256"] != model_sha or baseline["features"] != manifest["features"]
                or baseline["params"] != manifest["params"]):
            raise ValueError(f"Project baseline identity mismatch: {record['path']}")
        for phase in ("train", "validation"):
            split = version["splits"][phase]
            if (shared.sha256_file(case_file(root, split["path"])) != split["sha256"]
                    or split["sha256"] != manifest["inputs"][phase]["sha256"]):
                raise ValueError(f"Input split checksum mismatch: {split['path']}")
        validation = case_file(root, version["splits"]["validation"]["path"])
        if shared.sha256_file(validation) != manifest["inputs"]["validation"]["sha256"]:
            raise ValueError(f"Model input provenance mismatch: {record['path']}")
        development = read_json(model / "development-verification.json")
        predictions = model / "development-predictions.csv"
        if (version["verification"] != development or development["metrics"] != manifest["validation_metrics"]
                or case_file(root, development["predictions"]) != predictions
                or development["model_sha256"] != model_sha
                or shared.sha256_file(predictions) != development["predictions_sha256"]
                or shared.sha256_file(validation) != development["validation_sha256"]):
            raise ValueError(f"Development receipt mismatch: {record['path']}")
        saved = pd.read_csv(predictions, float_precision="round_trip")
        np.testing.assert_array_equal(saved["row_index"].to_numpy(), np.arange(len(saved)))
        if shared.metrics(saved["actual_label"].to_numpy(), saved["bad_probability"].to_numpy()) != development["metrics"]:
            raise ValueError(f"Development metric mismatch: {record['path']}")
        frame, _ = shared.read_table(validation, manifest["id_column"], manifest["time_column"])
        verify_prediction(model, frame, saved)
        if version.get("oot_evaluation"):
            report = version["oot_evaluation"]
            receipt, prediction = shared.evaluation_paths(model, report, case_root=root)
            saved_receipt = read_json(receipt)
            if (case_file(model, saved_receipt["receipt_path"]) != receipt
                    or case_file(model, saved_receipt["prediction_path"]) != prediction):
                raise ValueError(f"Unresolved model evaluation reference: {record['path']}")
            for field in ("receipt_path", "prediction_path"):
                if case_file(root, report[field]) != (receipt if field == "receipt_path" else prediction):
                    raise ValueError(f"Unresolved project evaluation reference: {record['path']}")
            if read_json(model / "oot-report.json") != report:
                raise ValueError(f"Project and model OOT reports differ: {record['path']}")
            frame, _ = shared.read_table(case_file(root, report["oot_path"]), manifest["id_column"], manifest["time_column"])
            verify_prediction(model, frame, pd.read_csv(prediction, float_precision="round_trip"))
            evaluations += 1
        count += 1
    print(f"Verified {count} frozen models: input SHA256, Dev predictions/scores/metrics and {evaluations} independent OOT evaluations.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=Path, default=REPO_ROOT)
    parser.add_argument("--migrate", action="store_true")
    parser.add_argument("--backup-dir", type=Path)
    options = parser.parse_args()
    if options.migrate:
        if not options.backup_dir:
            parser.error("--migrate requires --backup-dir")
        migrate(options.repo_root.resolve(), options.backup_dir.resolve())
    else:
        verify(options.repo_root.resolve())
