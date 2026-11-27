"""Read-only migration contracts against small, real SQLite asset stores."""
from __future__ import annotations

import json
import hashlib
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest


BRIDGE = Path(__file__).resolve().parents[2] / "python_worker" / "assets_bridge.py"


def make_store(root: Path, name: str, project_id: str, title: str) -> Path:
    store = root / "data" / name
    store.mkdir(parents=True)
    conn = sqlite3.connect(store / "project_catalog.db")
    conn.executescript("""
        CREATE TABLE projects (project_id TEXT, name TEXT, status TEXT,
            current_snapshot_id TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE project_snapshots (project_id TEXT, snapshot_id TEXT, payload_json TEXT);
        CREATE TABLE project_indicators (project_id TEXT, snapshot_id TEXT, seq INTEGER,
            field_name TEXT, indicator_id TEXT, payload_json TEXT);
        CREATE TABLE project_data_versions (version_id TEXT, project_id TEXT,
            snapshot_id TEXT, created_at TEXT, payload_json TEXT);
        CREATE TABLE experience_cards (card_id TEXT, project_id TEXT, run_id TEXT,
            revision TEXT, payload_json TEXT, status TEXT, created_at TEXT,
            reviewed_at TEXT, error TEXT);
    """)
    conn.execute("INSERT INTO projects VALUES (?, ?, 'READY', 'd-current', '2026-11-01', '2026-11-25')",
                 (project_id, title))
    for snapshot, field in (("d-old", "old_income"), ("d-current", "income")):
        payload = {"snapshot_id": snapshot, "column_names": [field],
                   "dataset_path": f"projects/{project_id}/snapshots/{snapshot}/data.csv",
                   "dictionary_path": f"projects/{project_id}/snapshots/{snapshot}/dictionary.csv"}
        conn.execute("INSERT INTO project_snapshots VALUES (?, ?, ?)",
                     (project_id, snapshot, json.dumps(payload)))
        indicator = {"field_name": field, "indicator_name": "营业收入", "data_type": "float",
                     "dictionary_status": "MATCHED", "description": "企业营业收入", "role": "FEATURE",
                     "latest_metrics": {"iv": 0.24, "auc": 0.7, "missing_rate": 0.1}}
        conn.execute("INSERT INTO project_indicators VALUES (?, ?, 0, ?, 'f-income', ?)",
                     (project_id, snapshot, field, json.dumps(indicator)))
    version = {"version_id": "v-current", "snapshot_id": "d-current",
               "summary": {"sample_count": 100, "development_count": 80, "final_count": 20},
               "split": {"design": "TIME_OOT"},
               "artifacts": {"evaluation_data": {"path": "never-read/evaluation.parquet", "row_level": True}}}
    conn.execute("INSERT INTO project_data_versions VALUES ('v-current', ?, 'd-current', '2026-11-25', ?)",
                 (project_id, json.dumps(version)))
    conn.execute("INSERT INTO experience_cards VALUES (?, ?, 'r-test', 'r1', ?, 'PENDING', '2026-11-25', '', '')",
                 (f"card-{project_id}", project_id, json.dumps({"text": "开发实验复盘"})))
    conn.commit()
    conn.close()
    return store


@pytest.fixture
def asset_root(tmp_path: Path) -> Path:
    (tmp_path / "riskmind").mkdir()
    make_store(tmp_path, "modeling_projects_ghmain", "p-main", "税票贷")
    make_store(tmp_path, "modeling_projects_qa_regression", "p-extra", "补充历史项目")
    return tmp_path


def request(root: Path, op: str, params: dict | None = None) -> dict:
    payload = json.dumps({"id": "test", "op": op, "params": params or {}}) + "\n"
    payload += json.dumps({"id": "stop", "op": "shutdown"}) + "\n"
    result = subprocess.run([sys.executable, "-X", "utf8", str(BRIDGE), "--v1-root", str(root)],
                            input=payload, capture_output=True, encoding="utf-8", timeout=15, check=True)
    messages = [json.loads(line) for line in result.stdout.splitlines()]
    return next(message for message in messages if message.get("id") == "test")


def test_discovers_additional_database_backed_asset_stores(asset_root: Path):
    result = request(asset_root, "experience_cards")
    assert result["ok"], result
    assert {card["project_id"] for card in result["data"]["items"]} == {"p-main", "p-extra"}


def test_lists_original_projects_without_counting_obsolete_snapshot_fields(asset_root: Path):
    result = request(asset_root, "projects_list")
    assert result["ok"], result
    items = result["data"]["items"]
    assert {item["project_id"] for item in items} == {"p-main", "p-extra"}
    main = next(item for item in items if item["project_id"] == "p-main")
    assert main["indicator_count"] == 1
    assert main["snapshot_count"] == 2
    assert main["sample_count"] == 100


def test_project_details_keep_the_requested_snapshot_and_data_versions(asset_root: Path):
    before = (asset_root / "data" / "modeling_projects_ghmain" / "project_catalog.db").read_bytes()
    result = request(asset_root, "project_detail", {"store": "modeling_projects_ghmain", "projectId": "p-main"})
    assert result["ok"], result
    detail = result["data"]
    assert [field["field_name"] for field in detail["fields"]] == ["income"]
    assert detail["versions"][0]["summary"]["development_count"] == 80
    assert detail["versions"][0]["summary"]["final_count"] == 20
    older = request(asset_root, "project_detail", {"store": "modeling_projects_ghmain", "projectId": "p-main", "snapshotId": "d-old"})
    assert older["ok"], older
    assert [field["field_name"] for field in older["data"]["fields"]] == ["old_income"]
    assert before == (asset_root / "data" / "modeling_projects_ghmain" / "project_catalog.db").read_bytes()


def test_resolves_the_registered_report_for_the_requested_revision(asset_root: Path):
    store = asset_root / "data" / "modeling_projects_ghmain"
    conn = sqlite3.connect(store / "rm_exp_results.db")
    conn.execute("CREATE TABLE rm_exp_artifact (run_id TEXT, revision TEXT, artifact_role TEXT, artifact_kind TEXT, artifact_path TEXT, created_at TEXT)")
    for revision, text in (("r1", "第一版验证报告"), ("r2", "第二版验证报告")):
        relative = f"artifacts/package/attempt-{revision}/model_report.md"
        report = store / "runs" / "r-test" / relative
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(text, encoding="utf-8")
        conn.execute("INSERT INTO rm_exp_artifact VALUES ('r-test', ?, 'model_report', 'model_report', ?, ?)",
                     (revision, relative, revision))
    conn.commit()
    conn.close()
    result = request(asset_root, "v1_result_report", {"store": store.name, "runId": "r-test", "revision": "r1"})
    assert result["ok"], result
    assert result["data"]["markdown"] == "第一版验证报告"


def test_rejects_an_unregistered_store_and_foreign_project(asset_root: Path):
    unknown = request(asset_root, "project_detail", {"store": "../outside", "projectId": "p-main"})
    foreign = request(asset_root, "project_detail", {"store": "modeling_projects_ghmain", "projectId": "p-extra"})
    assert unknown["ok"] is False and unknown["status"] == 404
    assert foreign["ok"] is False and foreign["status"] == 404


def test_an_unknown_revision_cannot_fall_back_to_a_different_report(asset_root: Path):
    store = asset_root / "data" / "modeling_projects_ghmain"
    report = store / "runs" / "r-test" / "model_report.md"
    report.parent.mkdir(parents=True)
    report.write_text("未登记版本的旧报告", encoding="utf-8")
    result = request(asset_root, "v1_result_report", {
        "store": store.name, "runId": "r-test", "revision": "r-missing",
    })
    assert result["ok"] is False and result["status"] == 404


def test_registered_report_must_match_its_saved_digest(asset_root: Path):
    store = asset_root / "data" / "modeling_projects_ghmain"
    report = store / "runs" / "r-test" / "artifacts" / "report.md"
    report.parent.mkdir(parents=True)
    report.write_text("已验证的正式报告", encoding="utf-8")
    conn = sqlite3.connect(store / "rm_exp_results.db")
    conn.execute("CREATE TABLE rm_exp_artifact (run_id TEXT, revision TEXT, artifact_role TEXT, artifact_path TEXT, created_at TEXT, file_sha256 TEXT)")
    conn.execute("INSERT INTO rm_exp_artifact VALUES ('r-test', 'r1', 'model_report', 'artifacts/report.md', '', ?)",
                 (hashlib.sha256(report.read_bytes()).hexdigest(),))
    conn.commit()
    conn.close()
    params = {"store": store.name, "runId": "r-test", "revision": "r1"}
    assert request(asset_root, "v1_result_report", params)["ok"] is True
    report.write_text("被替换的内容", encoding="utf-8")
    changed = request(asset_root, "v1_result_report", params)
    assert changed["ok"] is False and changed["status"] == 404


def make_result_detail_store(root: Path) -> Path:
    store = root / "data" / "modeling_projects_ghmain"
    conn = sqlite3.connect(store / "rm_exp_results.db")
    conn.executescript("""
        CREATE TABLE rm_exp_run (run_id TEXT, revision TEXT, project_id TEXT,
            project_name TEXT, primary_experiment_id TEXT, primary_algorithm TEXT);
        CREATE TABLE rm_exp_artifact (run_id TEXT, revision TEXT, artifact_id TEXT,
            artifact_role TEXT, artifact_path TEXT, file_sha256 TEXT,
            is_row_level INTEGER, created_at TEXT);
    """)
    for revision, feature, auc in (("r1", "revenue", 0.72), ("r2", "income", 0.91)):
        conn.execute("INSERT INTO rm_exp_run VALUES ('r-model', ?, 'p-main', '税票贷', 'e-lr', 'WOE_LR')", (revision,))
        manifest = store / "runs" / "r-model" / revision / "model" / "model.json"
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_text(json.dumps({"profile": {"features": {feature: {"kind": "numeric", "inner_edges": [1000],
            "iv": 0.12, "bin_statistics": [{"bin_id": "R000", "sample_count": 25, "bad_rate": 0.2, "woe": 0.7}]}}},
            "scorecard": {"coefficients": {feature: 0.35, "unused": 9.9}}}), encoding="utf-8")
        payloads = {
            "experiment_bundle": {"experiment_id": "e-lr", "algorithm": "WOE_LR",
                "selected_features": [feature], "cv_metrics": {"auc": auc, "ks": 0.3}},
            "final_validation": {"experiment_id": "e-lr", "algorithm": "WOE_LR",
                "metrics": {"auc": auc - 0.01, "calibration": [{"mean_pd": 0.1, "event_rate": 0.12}]},
                "stability": {"pd_psi": {"psi": 0.02, "bins": [{"bin_id": "B0", "expected_rate": 0.2, "actual_rate": 0.21}]}}},
            "feature_diagnostics": {"features": [{"feature_id": feature, "indicator_name": "营业收入", "iv": 0.24},
                {"feature_id": "unused", "iv": 0.7}]},
            "model_bundle": {"algorithm": "WOE_LR", "model_manifest": "model/model.json",
                "model_sha": hashlib.sha256(manifest.read_bytes()).hexdigest(),
                "experiment": {"experiment_id": "e-lr", "algorithm": "WOE_LR", "selected_features": [feature]}},
        }
        for role, value in payloads.items():
            path = store / "runs" / "r-model" / revision / f"{role}.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value), encoding="utf-8")
            conn.execute("INSERT INTO rm_exp_artifact VALUES ('r-model', ?, ?, ?, ?, ?, 0, '2026-11-25')",
                (revision, f"{role}-{revision}", role, f"{revision}/{role}.json", hashlib.sha256(path.read_bytes()).hexdigest()))
        conn.execute("INSERT INTO rm_exp_artifact VALUES ('r-model', ?, 'private-rows', 'feature_diagnostics', 'never-read/private.json', '', 1, '2026-11-25')", (revision,))
    conn.commit()
    conn.close()
    return store


def test_model_dashboard_reads_only_the_selected_revision_and_aggregate_artifacts(asset_root: Path):
    store = make_result_detail_store(asset_root)
    before = (store / "rm_exp_results.db").read_bytes()
    response = request(asset_root, "v1_result_detail", {"store": store.name, "runId": "r-model", "revision": "r1"})
    assert response["ok"], response
    detail = response["data"]
    assert detail["revision"] == "r1"
    assert detail["experiments"][0]["cv_metrics"]["auc"] == 0.72
    assert detail["validations"][0]["metrics"]["calibration"][0]["mean_pd"] == 0.1
    assert detail["validations"][0]["stability"]["pd_psi"]["bins"][0]["bin_id"] == "B0"
    assert [f["feature_id"] for f in detail["features"]] == ["revenue"]
    assert (store / "rm_exp_results.db").read_bytes() == before


def test_model_dashboard_rejects_foreign_runs_versions_and_replaced_artifacts(asset_root: Path):
    store = make_result_detail_store(asset_root)
    params = {"store": store.name, "runId": "r-model", "revision": "r1"}
    for invalid in ({**params, "revision": "r9"}, {**params, "runId": "../r-model"},
                    {**params, "store": "../modeling_projects_ghmain"}):
        response = request(asset_root, "v1_result_detail", invalid)
        assert response["ok"] is False
        assert response["status"] == 404
    (store / "runs" / "r-model" / "r1" / "final_validation.json").write_text('{"metrics":{"auc":1}}', encoding="utf-8")
    response = request(asset_root, "v1_result_detail", params)
    assert response["ok"] is False
    assert "校验" in response["error"]


def test_model_dashboard_retains_selected_frozen_bin_statistics(asset_root: Path):
    store = make_result_detail_store(asset_root)
    response = request(asset_root, "v1_result_detail", {"store": store.name, "runId": "r-model", "revision": "r1"})
    assert response["ok"], response
    features = response["data"]["frozen_models"][0]["features"]
    assert [f["feature_id"] for f in features] == ["revenue"]
    assert features[0]["coefficient"] == 0.35
    assert features[0]["bins"][0] == {"bin_id": "R000", "label": "x ≤ 1000", "sample_count": 25,
        "bad_rate": 0.2, "woe": 0.7}


def test_model_dashboard_rejects_a_replaced_frozen_manifest(asset_root: Path):
    store = make_result_detail_store(asset_root)
    manifest = store / "runs" / "r-model" / "r1" / "model" / "model.json"
    manifest.write_text('{"scorecard":{"coefficients":{"revenue":9.9}}}', encoding="utf-8")
    response = request(asset_root, "v1_result_detail", {"store": store.name, "runId": "r-model", "revision": "r1"})
    assert response["ok"] is False
    assert "校验" in response["error"]
