"""Export recorded scratch/notebook_cells.jsonl into a clean, reproducible Jupyter .ipynb."""
from __future__ import annotations

import argparse
import base64
import json
from pathlib import Path
from typing import Any


def build_notebook(case_root: Path, include_failed: bool = False) -> dict[str, Any]:
    case_root = Path(case_root).resolve()
    case_meta: dict[str, Any] = {}
    case_json = case_root / "case.json"
    if case_json.exists():
        case_meta = json.loads(case_json.read_text(encoding="utf-8"))

    case_id = case_meta.get("case_id", case_root.name)
    goal = case_meta.get("goal", "")
    phase = case_meta.get("phase", "")

    cells: list[dict[str, Any]] = [
        {
            "cell_type": "markdown",
            "metadata": {},
            "source": [
                f"# RiskMind v2 建模探索记录 — {case_id}\n",
                "\n",
                f"- **目标**：{goal}\n",
                f"- **当前阶段**：`{phase}`\n",
                f"- **数据版本 SHA-256**：`{case_meta.get('active_dataset_sha256') or '(尚未挂载建模宽表)'}`\n",
                "\n",
                "> 本 Notebook 由 RiskMind v2 探索内核自动记录生成；仅包含开发集（DEV）内的探索代码与图表，正式评分卡与 OOT 验证由确定性 `riskmind_modeling` 引擎执行。\n",
            ],
        },
        {
            "cell_type": "code",
            "execution_count": 1,
            "metadata": {},
            "outputs": [],
            "source": [
                "from pathlib import Path\n",
                "import json, math\n",
                "import numpy as np\n",
                "import pandas as pd\n",
                "import matplotlib.pyplot as plt\n",
                "plt.rcParams.update({\n",
                "    'font.sans-serif': ['Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'SimHei', 'DejaVu Sans'],\n",
                "    'axes.unicode_minus': False,\n",
                "    'figure.facecolor': '#FFFFFF', 'axes.facecolor': '#FFFFFF', 'savefig.facecolor': '#FFFFFF',\n",
                "    'savefig.dpi': 240, 'axes.spines.top': False, 'axes.spines.right': False,\n",
                "    'axes.edgecolor': '#A7B6C0', 'axes.linewidth': 0.8,\n",
                "    'axes.grid': True, 'axes.grid.axis': 'y', 'grid.color': '#E6ECEF', 'grid.linestyle': '--',\n",
                "})\n",
                f"CASE_ROOT = Path(r'{case_root}')\n",
                "def _read_table(p: Path):\n",
                "    s = p.suffix.lower()\n",
                "    if s == '.parquet': return pd.read_parquet(p)\n",
                "    if s in ('.xlsx', '.xlsm', '.xls'): return pd.read_excel(p)\n",
                "    if s == '.tsv' or p.name.lower().endswith('.tsv.gz'): return pd.read_csv(p, sep='\\t', low_memory=False)\n",
                "    return pd.read_csv(p, low_memory=False)\n",
                "def load_dev_df():\n",
                "    p = CASE_ROOT / 'work' / 'data' / 'development.parquet'\n",
                "    if p.exists(): return pd.read_parquet(p)\n",
                "    ds = sorted(q for q in (CASE_ROOT / 'inputs').glob('dataset*') if q.is_file())\n",
                "    if not ds: raise FileNotFoundError('尚未挂载正式建模宽表')\n",
                "    return _read_table(ds[0])\n",
                "def load_dictionary():\n",
                "    ds = sorted(q for q in (CASE_ROOT / 'inputs').glob('dictionary*') if q.is_file())\n",
                "    return _read_table(ds[0]) if ds else None\n",
                "def list_raw_files():\n",
                "    raw = CASE_ROOT / 'inputs' / 'raw'\n",
                "    return sorted(q.name for q in raw.iterdir() if q.is_file()) if raw.exists() else []\n",
                "def load_raw_df(name: str):\n",
                "    return _read_table(CASE_ROOT / 'inputs' / 'raw' / Path(name).name)\n",
            ],
        },
    ]

    log_path = case_root / "scratch" / "notebook_cells.jsonl"
    exec_count = 2
    if log_path.exists():
        for raw in log_path.read_text(encoding="utf-8").splitlines():
            if not raw.strip():
                continue
            rec = json.loads(raw)
            if not rec.get("ok") and not include_failed:
                continue
            label = rec.get("label") or f"Step {rec.get('cell_index', exec_count)}"
            cells.append({
                "cell_type": "markdown",
                "metadata": {},
                "source": [f"### [{rec.get('cell_index')}] {label} ({rec.get('duration_ms', 0)} ms)\n"],
            })
            outputs: list[dict[str, Any]] = []
            if rec.get("stdout"):
                outputs.append({
                    "output_type": "stream",
                    "name": "stdout",
                    "text": rec["stdout"].splitlines(keepends=True),
                })
            if rec.get("result_repr"):
                outputs.append({
                    "output_type": "execute_result",
                    "execution_count": exec_count,
                    "metadata": {},
                    "data": {"text/plain": rec["result_repr"].splitlines(keepends=True)},
                })
            for chart in rec.get("charts") or []:
                chart_path = Path(chart.get("path", ""))
                if not chart_path.exists() and chart.get("rel_path"):
                    chart_path = case_root / chart["rel_path"]
                if chart_path.exists():
                    b64 = base64.b64encode(chart_path.read_bytes()).decode("ascii")
                    outputs.append({
                        "output_type": "display_data",
                        "metadata": {},
                        "data": {
                            "image/png": b64,
                            "text/plain": [f"<Chart: {chart.get('title', chart_path.name)}>"],
                        },
                    })
            code_lines = (rec.get("code") or "").splitlines(keepends=True)
            cells.append({
                "cell_type": "code",
                "execution_count": exec_count,
                "metadata": {},
                "outputs": outputs,
                "source": code_lines,
            })
            exec_count += 1

    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {
                "display_name": "Python 3 (RiskMind)",
                "language": "python",
                "name": "python3",
            },
            "language_info": {"name": "python", "version": "3.13"},
        },
        "cells": cells,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Export RiskMind v2 scratch log to .ipynb")
    parser.add_argument("--case-root", required=True)
    parser.add_argument("--output", help="Output .ipynb path (defaults to scratch/exploration.ipynb)")
    parser.add_argument("--include-failed", action="store_true")
    args = parser.parse_args()

    case_root = Path(args.case_root).resolve()
    nb = build_notebook(case_root, include_failed=args.include_failed)
    out = Path(args.output).resolve() if args.output else (case_root / "scratch" / "exploration.ipynb")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(nb, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"ok": True, "path": str(out), "cell_count": len(nb["cells"])}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
