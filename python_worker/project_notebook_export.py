"""Export recorded scratch/notebook_cells.jsonl into a clean, reproducible Jupyter .ipynb."""
from __future__ import annotations

import argparse
import base64
import json
from pathlib import Path
from typing import Any


def _recorded_chart_path(case_root: Path, chart: dict[str, Any]) -> Path | None:
    # The record keeps its original machine path for provenance. Resolve the
    # project-relative copy first, even if that old absolute path still exists.
    for key in ("rel_path", "path"):
        value = chart.get(key)
        if not isinstance(value, str) or not value:
            continue
        try:
            candidate = Path(value)
            if not candidate.is_absolute():
                candidate = case_root / candidate
            candidate = candidate.resolve()
            if case_root in candidate.parents and candidate.is_file():
                return candidate
        except (OSError, ValueError):
            continue
    return None


def build_notebook(case_root: Path, include_failed: bool = False) -> dict[str, Any]:
    case_root = Path(case_root).resolve()
    case_meta: dict[str, Any] = {}
    case_json = case_root / "case.json"
    if case_json.exists():
        case_meta = json.loads(case_json.read_text(encoding="utf-8"))

    case_id = case_meta.get("case_id", case_root.name)
    goal = case_meta.get("goal", "")

    cells: list[dict[str, Any]] = [
        {
            "cell_type": "markdown",
            "metadata": {},
            "source": [
                f"# RiskMind v2 项目执行记录 — {case_id}\n",
                "\n",
                f"- **目标**：{goal}\n",
                "\n",
                "> 本 Notebook 记录项目中实际执行的代码、输出与图表。重运行需要原始输入与相同依赖；能力资源路径仍需可访问。\n",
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
                *Path(__file__).with_name("project_tables.py").read_text(encoding="utf8").splitlines(keepends=True),
                "SCRATCH_DIR = CASE_ROOT / 'scratch'\n",
                "CHARTS_DIR = SCRATCH_DIR / 'charts'\n",
                "def load_table(path):\n",
                "    p = Path(path)\n",
                "    return read_project_table(p if p.is_absolute() else CASE_ROOT / p)\n",
                "def load_resource_script(path):\n",
                "    import runpy, sys\n",
                "    p = Path(path).resolve()\n",
                "    previous = list(sys.path)\n",
                "    try:\n",
                "        sys.path.insert(0, str(p.parent))\n",
                "        return runpy.run_path(str(p), init_globals={'save_chart': save_chart}, run_name='_capability_resource')\n",
                "    finally: sys.path[:] = previous\n",
                "def save_chart(name='chart', title='', fig=None, dpi=240, *, key=None, caption='', category=''):\n",
                "    CHARTS_DIR.mkdir(parents=True, exist_ok=True)\n",
                "    p = CHARTS_DIR / (Path(name).name + '.png')\n",
                "    figure = fig if fig is not None else plt.gcf()\n",
                "    figure.savefig(p, dpi=dpi, bbox_inches='tight', pad_inches=0.14, facecolor='#FFFFFF')\n",
                "    plt.close(figure)\n",
                "    return str(p)\n",
                "def load_dictionary():\n",
                "    ds = sorted(q for q in (CASE_ROOT / 'inputs').glob('dictionary*') if q.is_file())\n",
                "    return read_project_table(ds[0]) if ds else None\n",
                "def list_raw_files():\n",
                "    raw = CASE_ROOT / 'inputs' / 'raw'\n",
                "    return sorted(q.name for q in raw.iterdir() if q.is_file()) if raw.exists() else []\n",
                "def load_raw_df(name: str):\n",
                "    return read_project_table(CASE_ROOT / 'inputs' / 'raw' / Path(name).name)\n",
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
                chart_path = _recorded_chart_path(case_root, chart)
                if chart_path is not None:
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
            "language_info": {"name": "python", "version": __import__("platform").python_version()},
        },
        "cells": cells,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Export RiskMind v2 scratch log to .ipynb")
    parser.add_argument("--case-root", required=True)
    parser.add_argument("--output", help="Output .ipynb path (defaults to scratch/exploration.ipynb)")
    parser.add_argument("--include-failed", action="store_true")
    parser.add_argument("--stdout", action="store_true", help="Return the notebook without writing project files")
    args = parser.parse_args()

    case_root = Path(args.case_root).resolve()
    nb = build_notebook(case_root, include_failed=args.include_failed)
    if args.stdout:
        print(json.dumps(nb, ensure_ascii=False))
        return 0
    out = Path(args.output).resolve() if args.output else (case_root / "scratch" / "exploration.ipynb")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(nb, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"ok": True, "path": str(out), "cell_count": len(nb["cells"])}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
