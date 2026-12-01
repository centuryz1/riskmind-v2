"""A copied notebook must embed its own charts without editing source records."""
import base64
import importlib.util
import json
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "python_worker/project_notebook_export.py"
spec = importlib.util.spec_from_file_location("portable_notebook_export", SOURCE)
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)


def write_record(root, charts):
    log = root / "scratch/notebook_cells.jsonl"
    log.parent.mkdir(parents=True, exist_ok=True)
    record = {"ok": True, "cell_index": 1, "code": "save_chart('plot')", "charts": charts}
    log.write_bytes((json.dumps(record) + "\r\n").encode("utf8"))
    return log, log.read_bytes()


def images(root):
    return [base64.b64decode(output["data"]["image/png"])
            for cell in exporter.build_notebook(root)["cells"]
            for output in cell.get("outputs", [])
            if "image/png" in output.get("data", {})]


@pytest.mark.parametrize("old_exists", [True, False])
def test_copied_notebook_prefers_current_chart_and_preserves_record(tmp_path, old_exists):
    old = tmp_path / "original/plot.png"
    old.parent.mkdir()
    if old_exists:
        old.write_bytes(b"original-machine-chart")
    root = tmp_path / "copied-project"
    current = root / "scratch/charts/plot.png"
    current.parent.mkdir(parents=True)
    current.write_bytes(b"copied-project-chart")
    log, original = write_record(root, [{"path": str(old), "rel_path": "scratch/charts/plot.png"}])

    assert images(root) == [current.read_bytes()]
    assert log.read_bytes() == original


@pytest.mark.parametrize("absolute", [True, False])
def test_legacy_chart_path_is_resolved_inside_current_project(tmp_path, monkeypatch, absolute):
    root = tmp_path / "project"
    current = root / "scratch/charts/plot.png"
    current.parent.mkdir(parents=True)
    current.write_bytes(b"legacy-project-chart")
    monkeypatch.chdir(tmp_path)
    log, original = write_record(root, [{"path": str(current) if absolute else "scratch/charts/plot.png"}])

    assert images(root) == [current.read_bytes()]
    assert log.read_bytes() == original


def test_export_never_embeds_external_files_or_directories(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    external = tmp_path / "external.png"
    external.write_bytes(b"external-file")
    log, original = write_record(root, [
        {"rel_path": "../external.png", "path": str(external)},
        {"rel_path": str(external)},
        {"path": "scratch"},
    ])

    assert images(root) == []
    assert log.read_bytes() == original
