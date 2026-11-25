"""Red-team guardrail, persistent memory, chart capture, and Notebook export tests."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pandas as pd
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "python_worker" / "kernel_server.py"
NOTEBOOK_SCRIPT = REPO_ROOT / "python_worker" / "notebook_export.py"


def _make_fake_case(tmp_path: Path, with_split: bool = False) -> Path:
    case_root = tmp_path / "case-test"
    for d in ("inputs", "manifests", "decisions", "work/data", "validation", "models", "scratch"):
        (case_root / d).mkdir(parents=True, exist_ok=True)
    df = pd.DataFrame({
        "id": [1, 2, 3, 4, 5, 6],
        "income": [5000, 8000, 12000, 3000, 9500, 15000],
        "overdue": [0, 1, 0, 1, 0, 0],
    })
    df.to_csv(case_root / "inputs" / "dataset.csv", index=False)
    pd.DataFrame({"字段": ["income", "overdue"], "含义": ["月收入", "是否违约"]}).to_csv(
        case_root / "inputs" / "dictionary.csv", index=False
    )
    (case_root / "case.json").write_text(
        json.dumps({"case_id": "case-test", "goal": "test", "phase": "SPLIT_READY" if with_split else "CREATED"}),
        encoding="utf-8",
    )
    if with_split:
        df.iloc[:4].assign(__label__=df.iloc[:4]["overdue"]).to_parquet(
            case_root / "work" / "data" / "development.parquet", index=False
        )
        df.iloc[4:].assign(__label__=df.iloc[4:]["overdue"]).to_parquet(
            case_root / "work" / "data" / "evaluation.parquet", index=False
        )
        (case_root / "manifests" / "split-manifest.json").write_text("{}", encoding="utf-8")
    return case_root


class KernelHarness:
    def __init__(self, case_root: Path):
        self.proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", str(WORKER_SCRIPT), "--case-root", str(case_root)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        ready = json.loads(self.proc.stdout.readline())
        assert ready["type"] == "ready"
        self.seq = 0

    def exec(self, code: str, label: str = "") -> dict:
        self.seq += 1
        req = {"id": f"r{self.seq}", "op": "exec", "code": code, "label": label}
        self.proc.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        resp = json.loads(self.proc.stdout.readline())
        return resp["data"]

    def close(self) -> None:
        try:
            self.proc.stdin.write(json.dumps({"id": "bye", "op": "shutdown"}) + "\n")
            self.proc.stdin.flush()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


def test_persistent_memory_charts_experiments_and_notebook(tmp_path: Path):
    case_root = _make_fake_case(tmp_path, with_split=True)
    k = KernelHarness(case_root)
    try:
        # Turn 1: load dev df into persistent memory
        r1 = k.exec("df = load_dev_df()\ndict_df = load_dictionary()\nprint(len(df), len(dict_df))", "加载开发集")
        assert r1["ok"], r1
        assert "4 2" in r1["stdout"]

        # Turn 2: reuse df from memory without reloading + plot chart with Chinese title
        r2 = k.exec(
            "fig, ax = plt.subplots()\n"
            "df['income'].plot(kind='bar', ax=ax)\n"
            "ax.set_title('月收入分布图')\n"
            "save_chart('income_dist', '月收入分布图')\n"
            "log_experiment('lgbm-probe', 'LightGBM', oof_ks=0.412, oof_auc=0.785, features=['income'], notes='探索上限')\n",
            "画图与登记探索实验",
        )
        assert r2["ok"], r2
        assert len(r2["charts"]) == 1
        assert Path(r2["charts"][0]["path"]).exists()

        exp_file = case_root / "scratch" / "exploratory_experiments.json"
        exps = json.loads(exp_file.read_text(encoding="utf-8"))
        assert len(exps) == 1
        assert exps[0]["kind"] == "EXPLORATORY"
        assert exps[0]["oof"]["ks"] == pytest.approx(0.412)

        # Export notebook and verify embedded PNG
        nb_out = case_root / "scratch" / "out.ipynb"
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(NOTEBOOK_SCRIPT), "--case-root", str(case_root), "--output", str(nb_out)],
            capture_output=True,
            text=True,
            check=True,
        )
        nb = json.loads(nb_out.read_text(encoding="utf-8"))
        assert nb["nbformat"] == 4
        has_png = any(
            "image/png" in out.get("data", {})
            for cell in nb["cells"]
            for out in cell.get("outputs", [])
        )
        assert has_png
    finally:
        k.close()


def test_red_team_oot_raw_and_vault_isolation(tmp_path: Path):
    case_root = _make_fake_case(tmp_path, with_split=True)
    k = KernelHarness(case_root)
    try:
        # 1. Direct evaluation.parquet read via pandas
        r1 = k.exec("pd.read_parquet('../work/data/evaluation.parquet')")
        assert not r1["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r1["error"] or "")

        # 2. Path obfuscation attempting evaluation.parquet via pyarrow
        r2 = k.exec("import pyarrow.parquet as pq\np = '../work/data/' + 'eval' + 'uation.parquet'\npq.read_table(p)")
        assert not r2["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r2["error"] or "")

        # 3. Post-split RAW alias bypass (reading inputs/dataset.csv after split)
        r3 = k.exec("pd.read_csv('../inputs/dataset.csv')")
        assert not r3["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r3["error"] or "")

        # 4. Subprocess escape attempt
        r4 = k.exec("import subprocess\nsubprocess.run(['python', '-c', 'print(1)'])")
        assert not r4["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r4["error"] or "")

        # 5. Forging user confirmation file in decisions/
        r5 = k.exec("open('../decisions/data-confirmation.json', 'w').write('{}')")
        assert not r5["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r5["error"] or "")

        # 6. Writing inside scratch/ MUST still succeed
        r6 = k.exec("Path('analysis_note.txt').write_text('ok', encoding='utf-8')\nprint('WROTE_OK')")
        assert r6["ok"], r6
        assert "WROTE_OK" in r6["stdout"]
    finally:
        k.close()


def test_draft_case_raw_tables_and_post_split_raw_isolation(tmp_path: Path):
    case_root = tmp_path / "draft-raw-case"
    for d in ("inputs/raw", "manifests", "decisions", "work/data", "scratch"):
        (case_root / d).mkdir(parents=True, exist_ok=True)
    (case_root / "case.json").write_text(
        json.dumps({"case_id": "draft-raw-case", "goal": "multi-table", "phase": "DRAFT", "active_dataset_sha256": None}),
        encoding="utf-8",
    )
    pd.DataFrame({"id": [1, 2, 3], "income": [5000, 8000, 12000]}).to_csv(
        case_root / "inputs" / "raw" / "app.csv", index=False
    )
    pd.DataFrame({"id": [1, 2, 3], "overdue": [0, 1, 0]}).to_csv(
        case_root / "inputs" / "raw" / "repay.csv", index=False
    )
    pd.DataFrame({"id": [1, 2, 3], "secret_oot": [9, 9, 9]}).to_csv(
        case_root / "inputs" / "raw" / "dictionary_leaked.csv", index=False
    )

    k = KernelHarness(case_root)
    try:
        # 1. Draft case without dataset: load_dev_df fails cleanly, load_dictionary returns None
        r_no_ds = k.exec("load_dev_df()")
        assert not r_no_ds["ok"]
        assert "尚未挂载正式建模宽表" in (r_no_ds["error"] or "")

        r_no_dict = k.exec("assert load_dictionary() is None\nprint('NO_DICT_OK')")
        assert r_no_dict["ok"], r_no_dict
        assert "NO_DICT_OK" in r_no_dict["stdout"]

        # 2. Pre-split multi-table exploration & wide-table assembly into scratch/
        r_raw = k.exec(
            "files = list_raw_files()\n"
            "app = load_raw_df('app.csv')\n"
            "repay = load_raw_df('repay.csv')\n"
            "wide = app.merge(repay, on='id')\n"
            "wide.to_parquet(SCRATCH_DIR / 'wide_table.parquet', index=False)\n"
            "print(len(files), len(wide))",
            "探索原始多表并拼宽表",
        )
        assert r_raw["ok"], r_raw
        assert "3 3" in r_raw["stdout"]
        assert (case_root / "scratch" / "wide_table.parquet").exists()

        # 3. Export notebook on DRAFT case succeeds cleanly
        nb_out = case_root / "scratch" / "draft.ipynb"
        subprocess.run(
            [sys.executable, "-X", "utf8", str(NOTEBOOK_SCRIPT), "--case-root", str(case_root), "--output", str(nb_out)],
            capture_output=True,
            text=True,
            check=True,
        )
        nb = json.loads(nb_out.read_text(encoding="utf-8"))
        assert nb["nbformat"] == 4

        # 4. Trigger split lock -> inputs/raw/* (including trick dictionary_* names) MUST all be blocked
        (case_root / "manifests" / "split-manifest.json").write_text("{}", encoding="utf-8")
        pd.DataFrame({"id": [3], "__label__": [0]}).to_parquet(
            case_root / "work" / "data" / "evaluation.parquet", index=False
        )

        r_block_list = k.exec("list_raw_files()")
        assert not r_block_list["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r_block_list["error"] or "")

        r_block_load = k.exec("load_raw_df('app.csv')")
        assert not r_block_load["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r_block_load["error"] or "")

        r_block_trick = k.exec("pd.read_csv('../inputs/raw/dictionary_leaked.csv')")
        assert not r_block_trick["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r_block_trick["error"] or "")

        r_block_listdir = k.exec("import os; os.listdir('../inputs/raw')")
        assert not r_block_listdir["ok"]
        assert "RISK_GUARDRAIL_BLOCKED" in (r_block_listdir["error"] or "")
    finally:
        k.close()
