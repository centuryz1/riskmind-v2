"""Persistent project Python runner. Application guards, not an OS sandbox."""
from __future__ import annotations

import argparse
import ast
import builtins
import inspect
import io
import json
import linecache
import math
import os
import re
import runpy
import site
import sys
import sysconfig
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

sys.dont_write_bytecode = True
os.environ.setdefault("MPLBACKEND", "Agg")
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from chart_style import apply_academic_style
from project_tables import read_project_table

apply_academic_style()
pd.set_option("display.max_rows", 20)
pd.set_option("display.max_columns", 25)
PROTO_IN, PROTO_OUT = sys.stdin, sys.stdout


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def under(target: Path, root: Path) -> bool:
    return target == root or root in target.parents


class WorkspaceGuard:
    HOST_SCRATCH = {"sessions", "charts", "logs", "notebook_cells.jsonl"}

    def __init__(self, root: Path, resources: list[Path]):
        self.root = root.resolve()
        self.resources = [p.resolve() for p in resources]
        self.active = False
        # Narrow library and font paths; other projects and the general temp dir
        # are never implicit readable/writable roots.
        paths = sysconfig.get_paths()
        self.library_roots = [Path(paths[k]).resolve() for k in ("stdlib", "platstdlib", "purelib", "platlib")]
        self.library_roots += [Path(p).resolve() for p in site.getsitepackages()]
        self.library_roots.append(Path(site.getusersitepackages()).resolve())
        self.library_roots += [Path(matplotlib.get_data_path()).resolve(), Path(matplotlib.get_cachedir()).resolve()]
        self.library_roots += [Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts", Path("/usr/share/fonts"), Path("/usr/share/zoneinfo")]

    def resolve(self, raw: Any) -> Path | None:
        if raw is None or isinstance(raw, int) or hasattr(raw, "read") or hasattr(raw, "write"):
            return None
        return Path(os.fsdecode(os.fspath(raw))).resolve()

    def read(self, raw: Any) -> None:
        p = self.resolve(raw)
        if p is not None and not any(under(p, r) for r in [self.root, *self.resources, *self.library_roots]):
            raise PermissionError(f"WORKSPACE_ACCESS_DENIED: {p}")

    def write(self, raw: Any) -> None:
        p = self.resolve(raw)
        if p is None:
            return
        # Keep the outer project alias so links below inputs cannot grant writes.
        lexical = Path(os.path.abspath(os.fsdecode(os.fspath(raw))))
        lexical_root = self.root if under(lexical, self.root) else None
        if lexical_root is None:
            ancestor = lexical
            while True:
                if ancestor.resolve() == self.root:
                    lexical_root = ancestor
                if ancestor.parent == ancestor:
                    break
                ancestor = ancestor.parent
        if lexical_root is None:
            raise PermissionError(f"WORKSPACE_WRITE_DENIED: {p}")
        for candidate, root in ((p, self.root), (lexical, lexical_root)):
            if not under(candidate, root):
                raise PermissionError(f"WORKSPACE_WRITE_DENIED: {p}")
            parts = candidate.relative_to(root).parts
            top = parts[0].lower() if parts else ""
            second = parts[1].lower() if len(parts) > 1 else ""
            if top not in {"workspace", "scratch"} or (top == "scratch" and second in self.HOST_SCRATCH):
                raise PermissionError(f"WORKSPACE_WRITE_DENIED: 输入与宿主记录只读: {p}")

    def audit(self, event: str, args: tuple) -> None:
        if not self.active:
            return
        if event.startswith(("subprocess.", "os.exec", "os.spawn", "os.posix_spawn")) or event in {"os.system", "os.startfile", "os.fork", "os.forkpty"}:
            raise PermissionError("WORKSPACE_PROCESS_DENIED: 外部子进程尚未启用")
        if event in {"socket.connect", "socket.bind", "socket.getaddrinfo", "socket.sendto"}:
            raise PermissionError("WORKSPACE_NETWORK_DENIED: Python 不可调用宿主控制 API")
        if event == "open":
            mode = args[1] if len(args) > 1 else ""
            flags = args[2] if len(args) > 2 else 0
            writing = (isinstance(mode, str) and any(c in mode for c in "wax+")) or (isinstance(flags, int) and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
            (self.write if writing else self.read)(args[0])
        elif event in {"os.remove", "os.unlink", "os.mkdir", "os.rmdir", "os.chmod", "os.utime", "shutil.rmtree"}:
            self.write(args[0])
        elif event in {"os.rename", "os.replace", "os.link", "os.symlink"}:
            for arg in args[:2]:
                self.write(arg)
        elif event in {"os.listdir", "os.scandir", "os.chdir"}:
            self.read(args[0])
        elif event == "shutil.copyfile":
            self.read(args[0])
            self.write(args[1])


class ProjectKernel:
    def __init__(self, root: Path, resources: list[Path]):
        self.root = root.resolve()
        self.scratch = self.root / "scratch"
        self.charts_dir = self.scratch / "charts"
        self.charts_dir.mkdir(parents=True, exist_ok=True)
        (self.root / "workspace").mkdir(parents=True, exist_ok=True)
        self.cells_log = self.scratch / "notebook_cells.jsonl"
        self.charts_index = self.charts_dir / "index.json"
        self.guard = WorkspaceGuard(self.root, resources)
        self.cell_seq = len(self.cells_log.read_text(encoding="utf8").splitlines()) if self.cells_log.exists() else 0
        self.chart_seq = len(json.loads(self.charts_index.read_text(encoding="utf8"))) if self.charts_index.exists() else 0
        self.turn_charts: list[dict] = []
        self.on_chart = None
        self.install_wrappers()
        self.init_namespace()
        # Cache only the public chart helper for inspect; host files stay read-only
        # and outside the project's readable roots while project code runs.
        chart_source, first_line = inspect.getsourcelines(self.save_chart)
        source_name = self.save_chart.__func__.__code__.co_filename
        source_lines = ["\n"] * (first_line - 1) + chart_source
        linecache.cache[source_name] = (sum(map(len, source_lines)), None, source_lines, source_name)
        sys.addaudithook(self.guard.audit)

    def install_wrappers(self) -> None:
        guard = self.guard

        def reader(fn):
            def wrapped(source, *args, **kwargs):
                if guard.active:
                    guard.read(source)
                return fn(source, *args, **kwargs)
            return wrapped

        def writer(fn):
            def wrapped(frame, destination, *args, **kwargs):
                if guard.active:
                    guard.write(destination)
                return fn(frame, destination, *args, **kwargs)
            return wrapped

        for name in ("read_csv", "read_table", "read_excel", "read_json", "read_parquet", "read_feather", "read_pickle", "read_hdf"):
            if hasattr(pd, name):
                setattr(pd, name, reader(getattr(pd, name)))
        for name in ("to_parquet", "to_feather", "to_pickle", "to_hdf"):
            setattr(pd.DataFrame, name, writer(getattr(pd.DataFrame, name)))
        try:
            import pyarrow as pa
            import pyarrow.parquet as pq
            import pyarrow.feather as feather
            for module, names in ((pq, ("read_table", "read_pandas", "ParquetFile")), (feather, ("read_table", "read_feather")), (pa, ("memory_map", "OSFile"))):
                for name in names:
                    if hasattr(module, name):
                        setattr(module, name, reader(getattr(module, name)))
            pq.write_table = writer(pq.write_table)
            feather.write_feather = writer(feather.write_feather)
        except ImportError:
            pass

    def load_table(self, raw: str | Path) -> pd.DataFrame:
        p = Path(raw)
        if not p.is_absolute():
            p = self.root / p
        self.guard.read(p)
        return read_project_table(p)

    def load_dictionary(self):
        files = sorted(p for p in (self.root / "inputs").glob("dictionary*") if p.is_file())
        return self.load_table(files[0]) if files else None

    def list_raw_files(self):
        directory = self.root / "inputs/raw"
        return sorted(p.name for p in directory.iterdir() if p.is_file()) if directory.exists() else []

    def load_resource_script(self, raw: str | Path) -> dict:
        p = Path(raw).resolve()
        if not p.is_file() or p.suffix != ".py" or not any(under(p, r) for r in self.guard.resources):
            raise PermissionError("RESOURCE_ACCESS_DENIED: 只可加载已启用能力的 Python 脚本")
        # The guard remains active while imports and module code run.
        previous = list(sys.path)
        try:
            sys.path.insert(0, str(p.parent))
            return runpy.run_path(str(p), init_globals={"save_chart": self.save_chart}, run_name="_capability_resource")
        finally:
            sys.path[:] = previous

    def save_chart(self, name="chart", title="", fig=None, dpi=240, *, key=None, caption="", category="") -> str:
        previous = self.guard.active
        self.guard.active = False
        figure = fig
        try:
            if figure is None:
                figure = plt.gcf()
            items = json.loads(self.charts_index.read_text(encoding="utf8")) if self.charts_index.exists() else []
            existing = next((item for item in items if item.get("key") == key), None) if key is not None else None
            if existing is not None:
                file = self.charts_dir / existing["filename"]
                if file.is_file():
                    return str(file)
                chart_id = existing["id"]
            else:
                self.chart_seq = max(self.chart_seq, len(items)) + 1
                slug = re.sub(r"[^\w-]", "_", str(name))[:60] or "chart"
                file = self.charts_dir / f"{self.chart_seq:03d}_{slug}.png"
                chart_id = f"chart-{self.chart_seq:03d}"
            fc = figure.get_facecolor()
            facecolor = "#FFFFFF" if (isinstance(fc, tuple) and len(fc) == 4 and fc[3] == 0) else fc
            figure.savefig(file, dpi=dpi, bbox_inches="tight", pad_inches=0.14, facecolor=facecolor)
            entry = {"id": chart_id, "filename": file.name, "path": str(file), "rel_path": file.relative_to(self.root).as_posix(), "title": title or name, "created_at": now(), "size": file.stat().st_size}
            caption_text = str(caption or "").strip()
            if caption_text:
                entry["caption"] = caption_text
            category_text = str(category or "").strip()
            if category_text:
                entry["category"] = category_text
            if key is not None:
                entry["key"] = key
            if existing is None:
                items.append(entry)
            else:
                items[items.index(existing)] = entry
            temp = self.charts_dir / f".index-{uuid4().hex}.tmp"
            try:
                temp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf8")
                temp.replace(self.charts_index)
            finally:
                temp.unlink(missing_ok=True)
            self.turn_charts.append(entry)
            if self.on_chart:
                self.on_chart(entry)
            return str(file)
        finally:
            if figure is not None:
                plt.close(figure)
            self.guard.active = previous

    def flush_charts(self, *args, **kwargs):
        for number in list(plt.get_fignums()):
            figure = plt.figure(number)
            title = figure.axes[0].get_title() if figure.axes else ""
            self.save_chart(title or f"figure_{number}", title, figure)

    def init_namespace(self):
        def show(*args, **kwargs):
            self.flush_charts()
        plt.show = show
        self.ns = {"__builtins__": builtins, "pd": pd, "np": np, "plt": plt, "json": json, "math": math, "Path": Path, "CASE_ROOT": self.root, "SCRATCH_DIR": self.scratch, "CHARTS_DIR": self.charts_dir, "load_table": self.load_table, "load_dictionary": self.load_dictionary, "list_raw_files": self.list_raw_files, "load_raw_df": lambda name: self.load_table(self.root / "inputs/raw" / Path(name).name), "save_chart": self.save_chart, "load_resource_script": self.load_resource_script}
        self.builtin_keys = set(self.ns)

    def discard_failed_imports(self, error, previous_modules):
        for frame, _ in traceback.walk_tb(error.__traceback__):
            if frame.f_code.co_name != "<module>":
                continue
            name = frame.f_globals.get("__name__")
            module = sys.modules.get(name)
            if module is None or module is previous_modules.get(name) or getattr(module, "__dict__", None) is not frame.f_globals:
                continue
            source = Path(frame.f_code.co_filename).resolve()
            if any(under(source, root) for root in [self.root, *self.guard.resources]):
                if name in previous_modules:
                    sys.modules[name] = previous_modules[name]
                else:
                    del sys.modules[name]

    def execute(self, code: str, label="", on_chart=None) -> dict:
        start = time.perf_counter()
        self.turn_charts = []
        self.on_chart = on_chart
        stdout, stderr = io.StringIO(), io.StringIO()
        old_out, old_err = sys.stdout, sys.stderr
        result, error = None, None
        previous_modules = dict(sys.modules)
        os.chdir(self.root)
        try:
            tree = ast.parse(code, filename="<python_exec>", mode="exec")
            last = ast.Expression(tree.body.pop().value) if tree.body and isinstance(tree.body[-1], ast.Expr) else None
            sys.stdout, sys.stderr = stdout, stderr
            self.guard.active = True
            exec(compile(tree, "<python_exec>", "exec"), self.ns, self.ns)
            if last is not None:
                value = eval(compile(ast.fix_missing_locations(last), "<python_exec>", "eval"), self.ns, self.ns)
                if value is not None:
                    result = repr(value)
            self.flush_charts()
        except Exception as exc:
            self.discard_failed_imports(exc, previous_modules)
            error = f"{type(exc).__name__}: {exc}"
            stderr.write("\n".join(traceback.format_exc().splitlines()[-12:]))
        finally:
            self.guard.active = False
            self.on_chart = None
            sys.stdout, sys.stderr = old_out, old_err
            plt.close("all")
        self.cell_seq += 1
        response = {"ok": error is None, "stdout": stdout.getvalue(), "stderr": stderr.getvalue(), "result": result, "error": error, "charts": self.turn_charts, "duration_ms": round((time.perf_counter() - start) * 1000, 1), "cell_index": self.cell_seq}
        record = {**response, "code": code, "label": label, "executed_at": now(), "result_repr": result}
        with self.cells_log.open("a", encoding="utf8") as output:
            output.write(json.dumps(record, ensure_ascii=False) + "\n")
        return response

    def state(self):
        return {"case_root": str(self.root), "cell_count": self.cell_seq, "chart_count": self.chart_seq, "variables": {k: type(v).__name__ for k, v in self.ns.items() if k not in self.builtin_keys and not k.startswith("_")}}


def main():
    parser = argparse.ArgumentParser(description="Project Python kernel")
    parser.add_argument("--case-root", required=True)
    parser.add_argument("--resource-roots", default="[]")
    args = parser.parse_args()
    kernel = ProjectKernel(Path(args.case_root), [Path(p) for p in json.loads(args.resource_roots)])

    def send(data):
        PROTO_OUT.write(json.dumps(data, ensure_ascii=False) + "\n")
        PROTO_OUT.flush()

    send({"type": "ready", "state": kernel.state()})
    for line in PROTO_IN:
        if not line.strip():
            continue
        identifier = None
        try:
            request = json.loads(line)
            identifier, op = request.get("id"), request.get("op")
            if op == "exec":
                if "resource_roots" in request:
                    kernel.guard.resources = [Path(root).resolve() for root in request["resource_roots"]]
                on_chart = (lambda chart: send({"type": "chart_saved", "id": identifier, "chart": chart})) if request.get("stream_charts") else None
                data = kernel.execute(request.get("code", ""), request.get("label", ""), on_chart)
            elif op == "state":
                data = kernel.state()
            elif op == "reset":
                kernel.init_namespace()
                data = {"reset": True}
            elif op == "invalidate_cache":
                data = {"invalidated": True}
            elif op == "shutdown":
                send({"id": identifier, "data": {"bye": True}})
                break
            else:
                raise ValueError(f"Unknown op: {op}")
            send({"id": identifier, "data": data})
        except Exception as exc:
            send({"id": identifier, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
