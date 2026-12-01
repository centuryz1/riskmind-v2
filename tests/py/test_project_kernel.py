"""Generic execution must retain host boundaries without modeling assumptions."""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[2]
WORKER = ROOT / "python_worker/project_kernel.py"


def run(project, codes, resources=()):
    assert WORKER.is_file(), "generic project worker must be available"
    requests = [{"id": str(i), "op": "exec", "code": code} for i, code in enumerate(codes)]
    requests.append({"id": "shutdown", "op": "shutdown"})
    proc = subprocess.run(
        [sys.executable, "-B", "-X", "utf8", str(WORKER), "--case-root", str(project), "--resource-roots", json.dumps([str(p) for p in resources])],
        input="\n".join(json.dumps(r) for r in requests) + "\n", text=True, encoding="utf8", capture_output=True, timeout=40,
    )
    assert proc.returncode == 0, proc.stderr
    records = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    assert records[0]["type"] == "ready"
    return [r["data"] for r in records if r.get("id") not in (None, "shutdown")]


def project(tmp_path):
    root = tmp_path / "project"
    for name in ("inputs/raw", "workspace", "scratch", "runtime", "manifests"):
        (root / name).mkdir(parents=True, exist_ok=True)
    pd.DataFrame({"value": [1, 2, 3], "label": [0, 1, 0]}).to_csv(root / "inputs/dataset.csv", index=False)
    return root


def test_executes_project_code_and_keeps_variables(tmp_path):
    root = project(tmp_path)
    results = run(root, ["x = 21\n(CASE_ROOT / 'workspace/result.py').write_text('value = 42', encoding='utf8')", "x * 2"])
    assert all(r["ok"] for r in results)
    assert results[1]["result"] == "42"
    assert (root / "workspace/result.py").read_text() == "value = 42"


def test_table_reading_has_no_implicit_development_or_holdout_selection(tmp_path):
    root = project(tmp_path)
    pd.DataFrame({"value": [9]}).to_parquet(root / "workspace/evaluation.parquet", index=False)
    (root / "manifests/split-manifest.json").write_text("{}")
    results = run(root, ["int(load_table('inputs/dataset.csv')['value'].sum())", "int(load_table('workspace/evaluation.parquet')['value'].sum())", "'load_dev_df' in globals() or 'load_folds' in globals()"])
    assert [r["result"] for r in results] == ["6", "9", "False"]


def test_cannot_overwrite_inputs_host_state_or_execution_records(tmp_path):
    root = project(tmp_path)
    paths = ["inputs/dataset.csv", "runtime/agent-interactions.json", "scratch/notebook_cells.jsonl", "scratch/charts/index.json", "scratch/sessions/forged.jsonl"]
    results = run(root, [f"(CASE_ROOT / {p!r}).write_text('forged')" for p in paths])
    assert all(not r["ok"] and "PermissionError" in r["error"] for r in results)
    assert not (root / "runtime/agent-interactions.json").exists()
    assert pd.read_csv(root / "inputs/dataset.csv")["value"].tolist() == [1, 2, 3]


def test_resource_script_is_available_only_when_enabled_and_read_only(tmp_path):
    root = project(tmp_path)
    resources = tmp_path / "skill-resources"
    resources.mkdir()
    script = resources / "helper.py"
    script.write_text("def add(a, b):\n    return a + b\n")
    code = f"module = load_resource_script({str(script)!r})\nmodule['add'](2, 3)"
    assert run(root, [code])[0]["ok"] is False
    enabled = run(root, [code, f"Path({str(script)!r}).write_text('forged')"], [resources])
    assert enabled[0]["result"] == "5"
    assert enabled[1]["ok"] is False
    assert "def add" in script.read_text()


def test_failed_manual_capability_import_does_not_poison_later_resource_load(tmp_path):
    root = project(tmp_path)
    resources = tmp_path / "skill-resources"
    resources.mkdir()
    script = resources / "model_from_demo.py"
    script.write_text("import sibling_from_demo\ndef resume():\n    return sibling_from_demo.value\n", encoding="utf8")
    (resources / "sibling_from_demo.py").write_text("value = 7\n", encoding="utf8")
    consumer = resources / "consumer.py"
    consumer.write_text("import model_from_demo\n", encoding="utf8")
    failed, resumed = run(root, [
        "import sys, importlib.util\n"
        f"spec = importlib.util.spec_from_file_location('model_from_demo', {str(script)!r})\n"
        "model = importlib.util.module_from_spec(spec)\n"
        "sys.modules[spec.name] = model\nspec.loader.exec_module(model)",
        f"load_resource_script({str(consumer)!r})['model_from_demo'].resume()",
    ], [resources])
    assert "No module named 'sibling_from_demo'" in failed["error"]
    assert resumed["ok"], resumed["error"]
    assert resumed["result"] == "7"


def test_chart_helper_source_is_inspectable_without_granting_host_file_reads(tmp_path):
    root = project(tmp_path)
    inspected, denied = run(root, [
        "import inspect\n"
        "source = inspect.getsource(save_chart)\n"
        "assert source.strip().startswith('def save_chart(')\n"
        "assert 'caption' in inspect.signature(save_chart).parameters\n"
        "assert 'category' in inspect.signature(save_chart).parameters",
        f"Path({str(WORKER)!r}).read_text(encoding='utf8')",
    ])
    assert inspected["ok"], inspected["error"]
    assert "WORKSPACE_ACCESS_DENIED" in denied["error"]


def test_cannot_read_other_projects_or_start_processes_or_call_host_api(tmp_path):
    root = project(tmp_path)
    secret = tmp_path / "other-project/secret.csv"
    secret.parent.mkdir()
    secret.write_text("secret")
    results = run(root, [f"Path({str(secret)!r}).read_text()", "import subprocess\nsubprocess.run(['echo', 'escape'])", "import socket\nsocket.create_connection(('127.0.0.1', 8820))"])
    assert all(not r["ok"] and "PermissionError" in r["error"] for r in results)


def test_captures_chart_and_exports_actual_generic_notebook(tmp_path):
    root = project(tmp_path)
    result = run(root, [
        "assert plt.rcParams['axes.spines.top'] is False\n"
        "assert plt.rcParams['savefig.dpi'] == 240\n"
        "plt.figure()\nplt.plot([1, 2], [3, 4])\n"
        "save_chart('trend', '趋势', caption='样例趋势图注', category='diagnostic')"
    ])[0]
    assert result["ok"], result["error"]
    assert len(result["charts"]) == 1
    assert result["charts"][0]["caption"] == "样例趋势图注"
    assert result["charts"][0]["category"] == "diagnostic"
    assert Path(result["charts"][0]["path"]).is_file()
    index = json.loads((root / "scratch/charts/index.json").read_text(encoding="utf8"))
    assert index[0]["caption"] == "样例趋势图注"
    assert index[0]["category"] == "diagnostic"
    source = ROOT / "python_worker/project_notebook_export.py"
    assert source.is_file()
    spec = importlib.util.spec_from_file_location("generic_notebook", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    notebook = module.build_notebook(root)
    assert any("plt.plot" in "".join(cell["source"]) for cell in notebook["cells"])
    assert any(output.get("data", {}).get("image/png") for cell in notebook["cells"] for output in cell.get("outputs", []))


@pytest.mark.parametrize("filename", ["data.json", "chinese.csv"])
def test_exported_notebook_reexecutes_supported_tables_like_the_worker(tmp_path, filename):
    root = project(tmp_path)
    if filename.endswith(".json"):
        (root / "inputs" / filename).write_text('[{"x":1,"name":"甲"},{"x":2,"name":"乙"}]', encoding="utf8")
    else:
        (root / "inputs" / filename).write_bytes("x,name\n1,甲\n2,乙\n".encode("gb18030"))
    code = f"int(load_table('inputs/{filename}')['x'].sum())"
    result = run(root, [code])[0]
    assert result["ok"], result["error"]
    assert result["result"] == "3"
    source = ROOT / "python_worker/project_notebook_export.py"
    spec = importlib.util.spec_from_file_location("generic_notebook_replay", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    notebook = module.build_notebook(root)
    codes = ["".join(cell["source"]) for cell in notebook["cells"] if cell["cell_type"] == "code"]
    assert codes[1] == code
    namespace = {}
    exec(codes[0], namespace)
    assert eval(codes[1], namespace) == 3


def test_absolute_project_alias_writes_preserve_host_and_input_protection(tmp_path):
    root = project(tmp_path)
    alias = tmp_path / "alias"
    def junction(target, link):
        if sys.platform == "win32":
            import _winapi
            _winapi.CreateJunction(str(target), str(link))
        else:
            link.symlink_to(target, target_is_directory=True)
    junction(root, alias)
    junction(root / "workspace", root / "inputs/writable-link")
    junction(root, root / "inputs/project-link")
    junction(root / "runtime", root / "workspace/host-link")
    targets = ["workspace/result.txt", "inputs/writable-link/forged.txt", "inputs/project-link/workspace/forged.txt", "workspace/host-link/forged.json", "scratch/sessions/forged.jsonl"]
    results = run(alias, [f"Path({str(alias / name)!r}).write_text('42')" for name in targets])
    assert results[0]["ok"], results[0]["error"]
    assert (root / "workspace/result.txt").read_text() == "42"
    assert all(not r["ok"] and "PermissionError" in r["error"] for r in results[1:])
    assert not (root / "workspace/forged.txt").exists()
    assert not (root / "runtime/forged.json").exists()
