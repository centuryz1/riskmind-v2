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


def test_copied_notebook_replays_against_current_project_and_resources(tmp_path, monkeypatch):
    case_id = 'portable-case'
    old = tmp_path / 'original/workbench' / case_id
    current = tmp_path / 'copied/workbench' / case_id
    for root, value in ((old, 1), (current, 42)):
        (root / 'inputs').mkdir(parents=True)
        (root / 'case.json').write_text(json.dumps({'case_id': case_id}), encoding='utf8')
        (root / 'inputs/value.json').write_text(json.dumps([{'value': value}]), encoding='utf8')
        resource = root.parents[1] / 'capabilities/example/scripts/helper.py'
        resource.parent.mkdir(parents=True)
        resource.write_text(f'VALUE = {value}', encoding='utf8')
    resource = old.parents[1] / 'capabilities/example/scripts/helper.py'
    code = f"result = int(load_table({str(old / 'inputs/value.json')!r})['value'].sum())\nhelper = load_resource_script({str(resource)!r})\nassert result == helper['VALUE'] == 42"
    log = current / 'scratch/notebook_cells.jsonl'
    log.parent.mkdir()
    log.write_text(json.dumps({'ok': True, 'code': code}) + '\n', encoding='utf8')
    before = log.read_bytes()
    # Export while the old project still exists, then execute from the copy.
    notebook = exporter.build_notebook(old)
    (old / 'scratch').mkdir()
    (old / 'scratch/notebook_cells.jsonl').write_bytes(before)
    notebook = exporter.build_notebook(old)
    monkeypatch.chdir(current / 'scratch')
    namespace = {}
    codes = [cell for cell in notebook['cells'] if cell['cell_type'] == 'code']
    exec(''.join(codes[0]['source']), namespace)
    exec(''.join(codes[1]['source']), namespace)
    assert namespace['CASE_ROOT'] == current.resolve()
    assert namespace['REPO_ROOT'] == current.parents[1].resolve()
    assert codes[1]['metadata']['riskmind']['original_code'] == code
    assert log.read_bytes() == before


def test_path_adaptation_handles_windows_literals_and_preserves_other_strings():
    source = "resource = r'D:\\old\\capabilities\\pack\\scripts\\helper.py'\nroot = 'D:/old/workbench/demo'\nmessage = 'D:/unrelated/file.txt'"
    adapted = exporter._portable_code(source, 'demo')
    assert "str(REPO_ROOT / 'capabilities/pack/scripts/helper.py')" in adapted
    assert 'root = str(CASE_ROOT)' in adapted
    assert "message = 'D:/unrelated/file.txt'" in adapted
    compile(adapted, '<portable-notebook>', 'exec')
