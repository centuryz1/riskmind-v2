"""Persistent per-case Python exploration kernel for RiskMind v2.

Design:
- Communicates with the Pi Extension via newline-delimited JSON over stdin/stdout.
- Keeps DataFrames and variables resident in memory across exploratory turns.
- Enforces defense-in-depth OOT / RAW-alias / vault write isolation using BOTH
  CPython sys.addaudithook and wrapped pandas/pyarrow readers.
- Auto-captures matplotlib figures (both save_chart() and plt.show()) as PNGs
  under scratch/charts/ with Chinese font support.
- Records every executed cell into scratch/notebook_cells.jsonl for .ipynb export.
"""
from __future__ import annotations

import argparse
import ast
import builtins
import io
import json
import math
import os
import re
import sys
import tempfile
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Configure matplotlib non-interactive backend BEFORE importing pyplot
os.environ.setdefault("MPLBACKEND", "Agg")

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from chart_style import apply_academic_style

apply_academic_style()

# Bound pandas repr so exploratory outputs stay concise and never dump hundreds of rows
pd.set_option("display.max_rows", 20)
pd.set_option("display.max_columns", 25)
pd.set_option("display.width", 140)
pd.set_option("display.max_colwidth", 60)

# Save real protocol streams before redirecting stdout/stderr during user execution
PROTO_OUT = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", line_buffering=True)
PROTO_IN = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8")
PROTO_ERR = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", line_buffering=True)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _safe_slug(name: str) -> str:
    slug = re.sub(r"[^\w\u4e00-\u9fff-]+", "_", str(name or "chart")).strip("_")
    return slug[:60] or "chart"


class KernelGuard:
    """Enforces OOT isolation, post-split RAW dataset blocking, and vault read-only rules."""

    FORBIDDEN_WRITE_DIRS = (
        "inputs",
        "manifests",
        "decisions",
        "work",
        "experiments",
        "models",
        "validation",
        "delivery",
        "scoring",
        "reports",
        "logs",
        "requests",
    )

    FORBIDDEN_READ_DIRS = (
        "validation",
        "models",
        "delivery",
        "scoring",
    )

    def __init__(self, case_root: Path):
        self.case_root = case_root.resolve()
        self.scratch_dir = (self.case_root / "scratch").resolve()
        self.temp_dir = Path(tempfile.gettempdir()).resolve()
        self.in_user_exec = False

    def is_split_locked(self) -> bool:
        return (
            (self.case_root / "work" / "data" / "evaluation.parquet").exists()
            or (self.case_root / "manifests" / "split-manifest.json").exists()
        )

    def _resolve(self, raw_path: Any) -> Path | None:
        if raw_path is None or isinstance(raw_path, int):
            return None
        try:
            if isinstance(raw_path, bytes):
                text = os.fsdecode(raw_path)
            else:
                text = os.fspath(raw_path)
            if not text:
                return None
            p = Path(text)
            if not p.is_absolute():
                p = Path.cwd() / p
            return p.resolve(strict=False)
        except Exception:
            return None

    def _is_under(self, path: Path, root: Path) -> bool:
        try:
            path.relative_to(root)
            return True
        except ValueError:
            return False

    def assert_read_allowed(self, raw_path: Any) -> None:
        resolved = self._resolve(raw_path)
        if resolved is None:
            return
        low_name = resolved.name.lower()
        low_posix = resolved.as_posix().lower()

        # 1. Hard block evaluation / OOT holdout anywhere
        if low_name == "evaluation.parquet" or "/work/data/evaluation" in low_posix:
            raise PermissionError(
                "RISK_GUARDRAIL_BLOCKED: 严禁在探索内核中读取留出验证集 evaluation.parquet（OOT 硬隔离）。"
            )

        # 2. If inside case_root, apply case-level read rules
        if self._is_under(resolved, self.case_root):
            rel = resolved.relative_to(self.case_root).as_posix().lower()
            parts = rel.split("/")
            top = parts[0] if parts else ""

            if top in self.FORBIDDEN_READ_DIRS:
                raise PermissionError(
                    f"RISK_GUARDRAIL_BLOCKED: 探索内核禁止读取受控保险箱目录 `{top}/`。"
                )

            # Post-split RAW dataset & inputs/raw/* protection (top-level inputs/dictionary* remains readable)
            if top == "inputs" and self.is_split_locked():
                is_top_dictionary = len(parts) == 2 and parts[1].startswith("dictionary")
                if not is_top_dictionary:
                    raise PermissionError(
                        "RISK_GUARDRAIL_BLOCKED: 数据切分已完成，为防止通过原始全量表或原始多表旁路读取留出样本，"
                        "已锁定 inputs/ 原始数据，请使用 load_dev_df() 读取开发集 work/data/development.parquet。"
                    )

    def assert_write_allowed(self, raw_path: Any) -> None:
        resolved = self._resolve(raw_path)
        if resolved is None:
            return
        # Always enforce case_root boundary FIRST (even when case_root itself sits under tempdir in tests)
        if self._is_under(resolved, self.case_root):
            if self._is_under(resolved, self.scratch_dir):
                return
            rel = resolved.relative_to(self.case_root).as_posix()
            raise PermissionError(
                f"RISK_GUARDRAIL_BLOCKED: 探索内核只允许写入 `scratch/` 目录，禁止修改 `{rel}`。"
            )
        if self._is_under(resolved, self.temp_dir):
            return
        # Allow matplotlib cache / fontconfig in user home cache dirs
        low_posix = resolved.as_posix().lower()
        if "/.matplotlib/" in low_posix or "/matplotlib/" in low_posix or "/.cache/" in low_posix:
            return
        raise PermissionError(
            f"RISK_GUARDRAIL_BLOCKED: 探索内核禁止向工作区外路径写入文件: {resolved}"
        )

    def audit_hook(self, event: str, args: tuple[Any, ...]) -> None:
        if not self.in_user_exec:
            return

        # Block process spawning escapes completely inside exploratory Python
        if event in (
            "subprocess.Popen",
            "os.system",
            "os.spawn",
            "os.exec",
            "os.posix_spawn",
            "os.startfile",
        ):
            raise PermissionError(
                f"RISK_GUARDRAIL_BLOCKED: 探索内核禁止启动外部子进程 ({event})，请直接使用 Python 库或调用 riskmind_cli 工具。"
            )

        if event == "open":
            path_arg = args[0] if len(args) > 0 else None
            mode_arg = args[1] if len(args) > 1 else None
            flags_arg = args[2] if len(args) > 2 else 0
            is_write = False
            if isinstance(mode_arg, str) and any(ch in mode_arg for ch in ("w", "a", "x", "+")):
                is_write = True
            if isinstance(flags_arg, int) and (
                flags_arg & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
            ):
                is_write = True
            if is_write:
                self.assert_write_allowed(path_arg)
            else:
                self.assert_read_allowed(path_arg)
            return

        if event in ("os.remove", "os.unlink", "os.mkdir", "os.rmdir", "shutil.rmtree"):
            if args:
                self.assert_write_allowed(args[0])
            return

        if event in ("os.rename", "os.replace", "shutil.move", "shutil.copyfile"):
            for arg in args[:2]:
                self.assert_write_allowed(arg)
            return

        if event in ("os.listdir", "os.scandir"):
            if args:
                resolved = self._resolve(args[0])
                if resolved and self._is_under(resolved, self.case_root):
                    rel = resolved.relative_to(self.case_root).as_posix().lower()
                    if rel.startswith("validation") or rel.startswith("models"):
                        raise PermissionError(
                            f"RISK_GUARDRAIL_BLOCKED: 禁止列举受控保险箱目录 `{rel}`。"
                        )
                    if self.is_split_locked() and (rel == "inputs/raw" or rel.startswith("inputs/raw/")):
                        raise PermissionError(
                            "RISK_GUARDRAIL_BLOCKED: 数据切分已完成，禁止列举 inputs/raw/ 原始数据目录。"
                        )


class ModelingKernel:
    """Stateful Python execution runtime bound to a single RiskMind case."""

    def __init__(self, case_root: Path):
        self.case_root = case_root.resolve()
        self.scratch_dir = self.case_root / "scratch"
        self.charts_dir = self.scratch_dir / "charts"
        self.scratch_dir.mkdir(parents=True, exist_ok=True)
        self.charts_dir.mkdir(parents=True, exist_ok=True)

        self.cells_log_path = self.scratch_dir / "notebook_cells.jsonl"
        self.charts_index_path = self.charts_dir / "index.json"
        self.exploratory_exp_path = self.scratch_dir / "exploratory_experiments.json"

        self.guard = KernelGuard(self.case_root)
        self._install_wrappers()

        self._dev_df_cache: pd.DataFrame | None = None
        self._dev_df_source: str | None = None
        self._turn_charts: list[dict[str, Any]] = []
        self._chart_seq = self._load_initial_chart_seq()
        self._cell_seq = self._load_initial_cell_seq()
        self.ns: dict[str, Any] = {}
        self._init_namespace()

        # Register process-wide CPython audit hook (enforces only when guard.in_user_exec is True)
        sys.addaudithook(self.guard.audit_hook)

    def _install_wrappers(self) -> None:
        """Wrap C-extension readers (pandas/pyarrow) so C++ IO cannot bypass audit_hook."""
        guard = self.guard

        def wrap_reader(orig_fn):
            def wrapped(filepath_or_buffer, *args, **kwargs):
                if guard.in_user_exec:
                    guard.assert_read_allowed(filepath_or_buffer)
                return orig_fn(filepath_or_buffer, *args, **kwargs)
            return wrapped

        for fn_name in ("read_parquet", "read_csv", "read_excel", "read_json", "read_feather", "read_pickle"):
            if hasattr(pd, fn_name):
                setattr(pd, fn_name, wrap_reader(getattr(pd, fn_name)))

        try:
            import pyarrow.parquet as pq  # type: ignore

            orig_read_table = pq.read_table

            def guarded_read_table(source, *args, **kwargs):
                if guard.in_user_exec:
                    guard.assert_read_allowed(source)
                return orig_read_table(source, *args, **kwargs)

            pq.read_table = guarded_read_table
        except Exception:
            pass

    def _load_initial_chart_seq(self) -> int:
        if self.charts_index_path.exists():
            try:
                items = json.loads(self.charts_index_path.read_text(encoding="utf-8"))
                return len(items)
            except Exception:
                return 0
        return 0

    def _load_initial_cell_seq(self) -> int:
        if self.cells_log_path.exists():
            try:
                return sum(1 for _ in self.cells_log_path.open("r", encoding="utf-8"))
            except Exception:
                return 0
        return 0

    def _append_chart_index(self, entry: dict[str, Any]) -> None:
        items: list[dict[str, Any]] = []
        if self.charts_index_path.exists():
            try:
                items = json.loads(self.charts_index_path.read_text(encoding="utf-8"))
            except Exception:
                items = []
        items.append(entry)
        self.charts_index_path.write_text(
            json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    def _save_chart(self, name: str = "chart", title: str = "", fig: Any = None, dpi: int = 240, caption: str = "", category: str = "") -> str:
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            target_fig = fig if fig is not None else plt.gcf()
            self._chart_seq += 1
            slug = _safe_slug(name)
            filename = f"{self._chart_seq:03d}_{slug}.png"
            out_path = self.charts_dir / filename
            fc = target_fig.get_facecolor()
            facecolor = "white" if (isinstance(fc, tuple) and len(fc) == 4 and fc[3] == 0) else fc
            target_fig.savefig(out_path, dpi=dpi, bbox_inches="tight", pad_inches=0.14, facecolor=facecolor)
            if fig is None:
                plt.close(target_fig)
            entry = {
                "id": f"chart-{self._chart_seq:03d}",
                "filename": filename,
                "path": str(out_path),
                "rel_path": f"scratch/charts/{filename}",
                "title": title or name,
                "created_at": _now_iso(),
                "size": out_path.stat().st_size,
            }
            caption_text = str(caption or "").strip()
            if caption_text:
                entry["caption"] = caption_text
            category_text = str(category or "").strip()
            if category_text:
                entry["category"] = category_text
            self._append_chart_index(entry)
            self._turn_charts.append(entry)
            return str(out_path)
        finally:
            self.guard.in_user_exec = was_user

    def _load_frame_file(self, path: Path) -> pd.DataFrame:
        suffix = path.suffix.lower()
        name_low = path.name.lower()
        if suffix == ".parquet":
            return pd.read_parquet(path)
        if suffix in (".xlsx", ".xlsm", ".xls"):
            return pd.read_excel(path)
        if suffix == ".json":
            return pd.read_json(path)
        if name_low.endswith(".csv.gz") or suffix == ".csv":
            for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
                try:
                    return pd.read_csv(path, encoding=enc, low_memory=False)
                except UnicodeDecodeError:
                    continue
            return pd.read_csv(path, low_memory=False)
        if name_low.endswith(".tsv.gz") or suffix == ".tsv":
            for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
                try:
                    return pd.read_csv(path, sep="\t", encoding=enc, low_memory=False)
                except UnicodeDecodeError:
                    continue
            return pd.read_csv(path, sep="\t", low_memory=False)
        if suffix == ".txt":
            for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
                try:
                    return pd.read_csv(path, sep=None, engine="python", encoding=enc)
                except UnicodeDecodeError:
                    continue
            return pd.read_csv(path, sep=None, engine="python")
        raise ValueError(f"Unsupported dataset format: {path.name}")

    def _load_dev_df(self, reload: bool = False) -> pd.DataFrame:
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            dev_path = self.case_root / "work" / "data" / "development.parquet"
            if dev_path.exists():
                source = str(dev_path)
                if not reload and self._dev_df_cache is not None and self._dev_df_source == source:
                    return self._dev_df_cache.copy()
                df = pd.read_parquet(dev_path)
                self._dev_df_cache = df
                self._dev_df_source = source
                return df.copy()

            if self.guard.is_split_locked():
                raise FileNotFoundError("development.parquet 缺失，但切分已锁定，禁止回退读取原始全量表。")

            # Pre-split EDA: locate dataset in inputs/
            candidates = sorted(
                p for p in (self.case_root / "inputs").glob("dataset*") if p.is_file()
            )
            if not candidates:
                raise FileNotFoundError(
                    "当前项目尚未挂载正式建模宽表。请先在工作台「数据管理」上传宽表/选择示例数据，"
                    "或先使用 list_raw_files() / load_raw_df() 探索原始多表并保存拼接结果到 scratch/ 后再锁定。"
                )
            raw_path = candidates[0]
            source = str(raw_path)
            if not reload and self._dev_df_cache is not None and self._dev_df_source == source:
                return self._dev_df_cache.copy()
            df = self._load_frame_file(raw_path)
            self._dev_df_cache = df
            self._dev_df_source = source
            return df.copy()
        finally:
            self.guard.in_user_exec = was_user

    def _load_dictionary(self) -> pd.DataFrame | None:
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            candidates = sorted(
                p for p in (self.case_root / "inputs").glob("dictionary*") if p.is_file()
            )
            if not candidates:
                return None
            return self._load_frame_file(candidates[0])
        finally:
            self.guard.in_user_exec = was_user

    def _list_raw_files(self) -> list[str]:
        if self.guard.is_split_locked():
            raise PermissionError(
                "RISK_GUARDRAIL_BLOCKED: 数据切分已完成，已锁定 inputs/raw/ 原始多表目录，请使用 load_dev_df() 读取开发集。"
            )
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            raw_dir = self.case_root / "inputs" / "raw"
            if not raw_dir.exists():
                return []
            return sorted(p.name for p in raw_dir.iterdir() if p.is_file())
        finally:
            self.guard.in_user_exec = was_user

    def _load_raw_df(self, filename: str) -> pd.DataFrame:
        if self.guard.is_split_locked():
            raise PermissionError(
                "RISK_GUARDRAIL_BLOCKED: 数据切分已完成，已锁定 inputs/raw/ 原始多表目录，请使用 load_dev_df() 读取开发集。"
            )
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            raw_dir = (self.case_root / "inputs" / "raw").resolve()
            target = (raw_dir / Path(str(filename)).name).resolve()
            if not self.guard._is_under(target, raw_dir) or not target.is_file():
                available = sorted(p.name for p in raw_dir.iterdir() if p.is_file()) if raw_dir.exists() else []
                raise FileNotFoundError(
                    f"未在 inputs/raw/ 找到原始表 `{filename}`。可用文件: {available}"
                )
            return self._load_frame_file(target)
        finally:
            self.guard.in_user_exec = was_user

    def _load_json_safe(self, rel_path: str) -> Any:
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            target = self.case_root / rel_path
            if not target.exists():
                return None
            return json.loads(target.read_text(encoding="utf-8"))
        finally:
            self.guard.in_user_exec = was_user

    def _log_experiment(
        self,
        name: str,
        algorithm: str,
        oof_ks: float | None = None,
        oof_auc: float | None = None,
        dev_ks: float | None = None,
        dev_auc: float | None = None,
        features: list[str] | None = None,
        params: dict[str, Any] | None = None,
        notes: str = "",
    ) -> dict[str, Any]:
        was_user = self.guard.in_user_exec
        self.guard.in_user_exec = False
        try:
            items: list[dict[str, Any]] = []
            if self.exploratory_exp_path.exists():
                try:
                    items = json.loads(self.exploratory_exp_path.read_text(encoding="utf-8"))
                except Exception:
                    items = []
            entry = {
                "experiment_id": f"explore-{len(items) + 1:03d}-{_safe_slug(name)[:24]}",
                "name": str(name),
                "kind": "EXPLORATORY",
                "algorithm": str(algorithm),
                "oof": {
                    "ks": None if oof_ks is None else round(float(oof_ks), 6),
                    "auc": None if oof_auc is None else round(float(oof_auc), 6),
                },
                "development": {
                    "ks": None if dev_ks is None else round(float(dev_ks), 6),
                    "auc": None if dev_auc is None else round(float(dev_auc), 6),
                },
                "feature_count": len(features) if features else None,
                "features": list(features) if features else [],
                "params": params or {},
                "notes": str(notes or ""),
                "created_at": _now_iso(),
            }
            items.append(entry)
            self.exploratory_exp_path.write_text(
                json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            return entry
        finally:
            self.guard.in_user_exec = was_user

    def _init_namespace(self) -> None:
        kernel = self

        def _auto_show(*_args, **_kwargs) -> None:
            for fignum in list(plt.get_fignums()):
                fig = plt.figure(fignum)
                title = ""
                if fig._suptitle is not None:
                    title = fig._suptitle.get_text()
                elif fig.axes:
                    title = fig.axes[0].get_title()
                kernel._save_chart(name=title or f"figure_{fignum}", title=title, fig=fig)
                plt.close(fig)

        plt.show = _auto_show  # type: ignore[assignment]

        self.ns = {
            "__builtins__": builtins,
            "pd": pd,
            "np": np,
            "plt": plt,
            "json": json,
            "math": math,
            "Path": Path,
            "SCRATCH_DIR": self.scratch_dir,
            "CHARTS_DIR": self.charts_dir,
            "load_dev_df": self._load_dev_df,
            "load_dictionary": self._load_dictionary,
            "list_raw_files": self._list_raw_files,
            "load_raw_df": self._load_raw_df,
            "load_folds": lambda: self._load_json_safe("manifests/fold-members.json"),
            "load_audit": lambda: self._load_json_safe("work/data-audit/report.json"),
            "load_feature_analysis": lambda: self._load_json_safe("work/features/analysis.json"),
            "save_chart": self._save_chart,
            "log_experiment": self._log_experiment,
        }

    def _check_static_code(self, code: str) -> None:
        lowered = code.lower()
        if "evaluation.parquet" in lowered:
            raise PermissionError(
                "RISK_GUARDRAIL_BLOCKED: 代码中包含对留出验证集 evaluation.parquet 的引用，已拦截。"
            )

    def execute(self, code: str, label: str = "") -> dict[str, Any]:
        started = time.perf_counter()
        self._turn_charts = []
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        result_repr: str | None = None
        ok = True
        error_msg: str | None = None

        os.chdir(self.scratch_dir)
        old_stdout, old_stderr = sys.stdout, sys.stderr
        try:
            self._check_static_code(code)
            tree = ast.parse(code, filename="<python_exec>", mode="exec")
            last_expr = None
            if tree.body and isinstance(tree.body[-1], ast.Expr):
                last_expr = ast.Expression(body=tree.body.pop().value)
                ast.fix_missing_locations(last_expr)

            compiled_body = compile(tree, "<python_exec>", "exec")
            compiled_expr = compile(last_expr, "<python_exec>", "eval") if last_expr else None

            sys.stdout = stdout_buf
            sys.stderr = stderr_buf
            self.guard.in_user_exec = True
            try:
                exec(compiled_body, self.ns, self.ns)
                if compiled_expr is not None:
                    val = eval(compiled_expr, self.ns, self.ns)
                    if val is not None:
                        result_repr = repr(val)
                # Flush any open matplotlib figures that user forgot to call plt.show()/save_chart() on
                if plt.get_fignums():
                    self.guard.in_user_exec = False
                    for fignum in list(plt.get_fignums()):
                        fig = plt.figure(fignum)
                        title = ""
                        if fig._suptitle is not None:
                            title = fig._suptitle.get_text()
                        elif fig.axes:
                            title = fig.axes[0].get_title()
                        self._save_chart(name=title or f"figure_{fignum}", title=title, fig=fig)
                        plt.close(fig)
            finally:
                self.guard.in_user_exec = False
        except Exception as exc:
            ok = False
            error_msg = f"{type(exc).__name__}: {exc}"
            tb_lines = traceback.format_exc().splitlines()
            stderr_buf.write("\n".join(tb_lines[-12:]) + "\n")
        finally:
            sys.stdout = old_stdout
            sys.stderr = old_stderr
            plt.close("all")

        duration_ms = round((time.perf_counter() - started) * 1000, 1)
        stdout_text = stdout_buf.getvalue()
        stderr_text = stderr_buf.getvalue()

        self._cell_seq += 1
        cell_record = {
            "cell_index": self._cell_seq,
            "label": label,
            "code": code,
            "stdout": stdout_text[:20000],
            "stderr": stderr_text[:10000],
            "result_repr": result_repr[:10000] if result_repr else None,
            "charts": self._turn_charts,
            "ok": ok,
            "error": error_msg,
            "duration_ms": duration_ms,
            "executed_at": _now_iso(),
        }
        with self.cells_log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(cell_record, ensure_ascii=False) + "\n")

        return {
            "ok": ok,
            "stdout": stdout_text,
            "stderr": stderr_text,
            "result": result_repr,
            "error": error_msg,
            "charts": self._turn_charts,
            "duration_ms": duration_ms,
            "cell_index": self._cell_seq,
            "split_locked": self.guard.is_split_locked(),
        }

    def state(self) -> dict[str, Any]:
        builtin_keys = {
            "__builtins__", "pd", "np", "plt", "json", "math", "Path",
            "SCRATCH_DIR", "CHARTS_DIR", "load_dev_df", "load_dictionary",
            "list_raw_files", "load_raw_df",
            "load_folds", "load_audit", "load_feature_analysis",
            "save_chart", "log_experiment",
        }
        variables = {}
        for key, val in self.ns.items():
            if key.startswith("_") or key in builtin_keys:
                continue
            if isinstance(val, pd.DataFrame):
                variables[key] = f"DataFrame({val.shape[0]}x{val.shape[1]})"
            elif isinstance(val, pd.Series):
                variables[key] = f"Series({len(val)})"
            elif isinstance(val, np.ndarray):
                variables[key] = f"ndarray{tuple(val.shape)}"
            else:
                variables[key] = type(val).__name__
        return {
            "case_root": str(self.case_root),
            "split_locked": self.guard.is_split_locked(),
            "cell_count": self._cell_seq,
            "chart_count": self._chart_seq,
            "variables": variables,
        }

    def invalidate_cache(self) -> dict[str, Any]:
        self._dev_df_cache = None
        self._dev_df_source = None
        return {"invalidated": True}

    def reset(self) -> dict[str, Any]:
        self._dev_df_cache = None
        self._dev_df_source = None
        self._init_namespace()
        return {"reset": True}


def _send(obj: dict[str, Any]) -> None:
    PROTO_OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    PROTO_OUT.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description="RiskMind v2 persistent Python kernel")
    parser.add_argument("--case-root", required=True, help="Case directory root")
    args = parser.parse_args()

    kernel = ModelingKernel(Path(args.case_root))
    _send({"type": "ready", "state": kernel.state()})

    for raw_line in PROTO_IN:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            op = req.get("op")
            if op == "ping":
                _send({"id": req_id, "ok": True, "data": {"pong": True}})
            elif op == "state":
                _send({"id": req_id, "ok": True, "data": kernel.state()})
            elif op == "reset":
                _send({"id": req_id, "ok": True, "data": kernel.reset()})
            elif op == "invalidate_cache":
                _send({"id": req_id, "ok": True, "data": kernel.invalidate_cache()})
            elif op == "exec":
                res = kernel.execute(req.get("code", ""), label=req.get("label", ""))
                _send({"id": req_id, "ok": res["ok"], "data": res})
            elif op == "shutdown":
                _send({"id": req_id, "ok": True, "data": {"bye": True}})
                break
            else:
                _send({"id": req_id, "ok": False, "error": f"Unknown op: {op}"})
        except Exception as exc:
            _send({"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
