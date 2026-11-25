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
