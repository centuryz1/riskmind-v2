"""Export recorded scratch/notebook_cells.jsonl into a clean, reproducible Jupyter .ipynb."""
from __future__ import annotations

import argparse
import ast
import base64
import io
import json
import tokenize
from pathlib import Path
from typing import Any


def _portable_code(code: str, case_id: str) -> str:
    """Adapt only literal project/resource paths; keep the source log untouched."""
    lines = code.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    edits = []
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(code).readline))
    except (tokenize.TokenError, IndentationError):
        return code
    for token in tokens:
        if token.type != tokenize.STRING:
            continue
        try:
            value = ast.literal_eval(token.string)
        except (ValueError, SyntaxError):
            continue
        if not isinstance(value, str):
            continue
        normalized = value.replace("\\", "/")
        while "//" in normalized:
            normalized = normalized.replace("//", "/")
        if not (normalized.startswith("/") or (len(normalized) > 2 and normalized[1:3] == ":/")):
            continue
        marker = f"/workbench/{case_id}"
        case_index = normalized.find(marker)
        resource_index = normalized.find("/capabilities/")
        if case_index >= 0 and (len(normalized) == case_index + len(marker) or normalized[case_index + len(marker)] == "/"):
            suffix = normalized[case_index + len(marker):].lstrip("/")
            replacement = f"str(CASE_ROOT / {suffix!r})" if suffix else "str(CASE_ROOT)"
        elif resource_index >= 0:
            suffix = normalized[resource_index + 1:]
            replacement = f"str(REPO_ROOT / {suffix!r})"
        else:
            continue
        start = offsets[token.start[0] - 1] + token.start[1]
        end = offsets[token.end[0] - 1] + token.end[1]
        edits.append((start, end, replacement))
    for start, end, replacement in reversed(edits):
        code = code[:start] + replacement + code[end:]
    return code


def _location_bootstrap(case_root: Path, case_id: str) -> list[str]:
    # A notebook opened in its project, scratch directory or repository resolves
    # the current copy before considering the export machine's fallback path.
    return f"""import os
_CASE_ID = {case_id!r}
def _notebook_case_root():
    override = os.environ.get('RISKMIND_CASE_ROOT')
    if override:
        target = Path(override).expanduser().resolve()
        if not (target / 'case.json').is_file():
            raise FileNotFoundError('RISKMIND_CASE_ROOT must contain case.json')
        return target
    for parent in (Path.cwd(), *Path.cwd().parents):
        for target in (parent, parent / 'workbench' / _CASE_ID):
            metadata = target / 'case.json'
            if metadata.is_file():
                try:
                    if json.loads(metadata.read_text(encoding='utf-8-sig')).get('case_id', target.name) == _CASE_ID:
                        return target.resolve()
                except (OSError, ValueError):
                    pass
    fallback = Path({str(case_root)!r})
    if fallback.is_dir():
        return fallback.resolve()
    raise FileNotFoundError('Open this Notebook from the project or repository directory, or set RISKMIND_CASE_ROOT')
CASE_ROOT = _notebook_case_root()
REPO_ROOT = next((p for p in (CASE_ROOT, *CASE_ROOT.parents) if (p / 'capabilities').is_dir()), CASE_ROOT)
""".splitlines(keepends=True)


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
                "> 本 Notebook 保留实际执行的输出与图表。导出代码中的项目及能力资源路径已适配当前克隆目录，原始代码保留在单元格 metadata 中。重运行需要原始输入与相同依赖，并会重新执行研究代码。\n",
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
                *_location_bootstrap(case_root, case_id),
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
            original_code = rec.get("code") or ""
            portable_code = _portable_code(original_code, case_id)
            cells.append({
                "cell_type": "code",
                "execution_count": exec_count,
                "metadata": {"riskmind": {"original_code": original_code, "paths_adapted": True}} if portable_code != original_code else {},
                "outputs": outputs,
                "source": portable_code.splitlines(keepends=True),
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
