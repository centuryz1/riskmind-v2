"""Read-only persistent bridge to reuse model_agent_v1 Model Assets in RiskMind v2.

Communicates via newline-delimited JSON over stdin/stdout (zero writes to v1 files).
Reuses:
- indicator_pool.db (12,007+ indicators, SQL extract logic, run snapshots, diagnostic/final bins)
- riskmind.capability.algorithm_registry + adapters.catalog (24 algorithms + availability)
- rm_exp_results.db + runs/ (historical modeling runs, validation metrics, model_report.md)
- riskmind.knowledge.library + kb_ledger.db (68 knowledge packages, 166 records, taxonomy, relations)
- warmup_kb/**/*.md (long-form credit-risk methodology & metric docs)
- project_catalog.db experience_cards (historical experiment review cards)
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import sqlite3
import sys
import traceback
from pathlib import Path
from types import SimpleNamespace
from typing import Any

sys.dont_write_bytecode = True

PROTO_OUT = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", line_buffering=True)
PROTO_IN = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8")

DOC_CATEGORY_LABELS = {
    "general": "通用",
    "feature_engineering": "特征工程",
    "risk_metrics": "指标口径",
    "sample_preparation": "样本准备",
    "model_training": "模型训练",
    "model_evaluation": "模型评估",
    "model_governance": "模型治理",
    "expert_practice": "专家实践",
}


def _model_bin_label(spec: dict[str, Any], bin_id: str) -> str:
    if bin_id == "MISSING":
        return "缺失值"
    if bin_id == "__UNSEEN__":
        return "未知类别 / 回退箱"
    special = [key for key, value in (spec.get("special_keys") or {}).items() if value == bin_id]
    if special:
        return "特殊值：" + "、".join(special)
    if spec.get("kind") == "numeric" and bin_id.startswith("R") and bin_id[1:].isdigit():
        index, edges = int(bin_id[1:]), spec.get("inner_edges", [])
        if not edges:
            return "全部有限数值"
        if index == 0:
            return f"x ≤ {edges[0]:g}"
        if index == len(edges):
            return f"x > {edges[-1]:g}"
        if 0 < index < len(edges):
            return f"{edges[index-1]:g} < x ≤ {edges[index]:g}"
    members = [key for key, value in (spec.get("category_memberships") or {}).items() if value == bin_id]
    return "、".join(members) or bin_id


def _safe_json(obj: Any) -> Any:
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    if isinstance(obj, float):
        return None if (math.isnan(obj) or math.isinf(obj)) else obj
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, dict):
        return {str(k): _safe_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [_safe_json(v) for v in obj]
    return str(obj)


def _open_ro(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _parse_json_str(raw: Any, default: Any = None) -> Any:
    if raw is None:
        return default
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(str(raw))
    except Exception:
        return default


class V1AssetsBridge:
    def __init__(self, v1_root: Path):
        self.v1_root = v1_root.resolve()
        self.v1_available = self.v1_root.is_dir() and (self.v1_root / "riskmind").is_dir()
        if self.v1_available and str(self.v1_root) not in sys.path:
            sys.path.insert(0, str(self.v1_root))

        self.indicator_db = self.v1_root / "riskmind" / "memory" / "indicator_pool.db"
        self.kb_db = self.v1_root / "riskmind" / "memory" / "kb_ledger.db"
        self.warmup_kb_dir = self.v1_root / "riskmind" / "memory" / "warmup_kb"
        self._algo_cache: dict[str, Any] | None = None
        self._taxonomy_cache: dict[str, Any] | None = None

    def _project_stores(self) -> list[tuple[str, Path]]:
        data_dir = self.v1_root / "data"
        if not data_dir.is_dir():
            return []
        preferred = [
            "modeling_projects_ghmain",
            "modeling_projects_sme_20261116",
            "modeling_projects",
        ]
        found: list[tuple[str, Path]] = []
        candidates = preferred + [p.name for p in sorted(data_dir.glob("modeling_projects*")) if p.name not in preferred]
        for name in candidates:
            p = data_dir / name
            if (p.is_dir() and p.resolve().parent == data_dir.resolve()
                    and any((p / db).is_file() for db in ("project_catalog.db", "rm_exp_results.db"))):
                found.append((name, p))
        return found

    @staticmethod
    def _tables(conn: sqlite3.Connection) -> set[str]:
        return {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}

    @staticmethod
    def _asset_file(root: Path, relative: str) -> Path | None:
        if not relative or Path(relative).is_absolute():
            return None
        candidate = (root / relative).resolve()
        try:
            candidate.relative_to(root.resolve())
        except ValueError:
            return None
        return candidate if candidate.is_file() else None

    @staticmethod
    def _versions(conn: sqlite3.Connection, project_id: str) -> list[dict[str, Any]]:
        if "project_data_versions" not in V1AssetsBridge._tables(conn):
            return []
        versions = []
        for row in conn.execute(
            "SELECT version_id, snapshot_id, created_at, payload_json FROM project_data_versions "
            "WHERE project_id = ? ORDER BY created_at DESC", (project_id,),
        ):
            payload = _parse_json_str(row["payload_json"], {}) or {}
            versions.append({
                "version_id": row["version_id"], "snapshot_id": row["snapshot_id"],
                "created_at": row["created_at"], "summary": payload.get("summary") or {},
                "cleaning": payload.get("cleaning") or {},
                "design": (payload.get("split") or {}).get("design"),
                "sample_mapping": payload.get("sample_mapping") or {},
            })
        return versions

    def projects_list(self) -> dict[str, Any]:
        items = []
        for store_name, store_dir in self._project_stores():
            db = store_dir / "project_catalog.db"
            if not db.is_file():
                continue
            conn = _open_ro(db)
            try:
                tables = self._tables(conn)
                if "projects" not in tables:
                    continue
                for row in conn.execute("SELECT * FROM projects ORDER BY updated_at DESC"):
                    project = dict(row)
                    pid, snapshot_id = project["project_id"], project.get("current_snapshot_id")
                    snapshots = conn.execute(
                        "SELECT snapshot_id, payload_json FROM project_snapshots WHERE project_id = ?", (pid,),
                    ).fetchall() if "project_snapshots" in tables else []
                    snapshot = next((_parse_json_str(s["payload_json"], {}) for s in snapshots
                                     if s["snapshot_id"] == snapshot_id), {}) or {}
                    indicator_count = conn.execute(
                        "SELECT count(*) FROM project_indicators WHERE project_id = ? AND snapshot_id = ?",
                        (pid, snapshot_id),
                    ).fetchone()[0] if "project_indicators" in tables else len(snapshot.get("column_names") or [])
                    versions = self._versions(conn, pid)
                    current_version = next((v for v in versions if v["snapshot_id"] == snapshot_id), {})
                    summary = current_version.get("summary") or {}
                    items.append({
                        "source": "v1", "store": store_name, "project_id": pid,
                        "name": project.get("name") or pid, "status": project.get("status") or "",
                        "snapshot_id": snapshot_id, "snapshot_count": len(snapshots),
                        "indicator_count": indicator_count, "version_count": len(versions),
                        "sample_count": summary.get("sample_count"),
                        "development_count": summary.get("development_count"),
                        "final_count": summary.get("final_count"),
                        "dataset_name": Path(snapshot.get("dataset_path") or "").name,
                        "dictionary_name": Path(snapshot.get("dictionary_path") or "").name,
                        "updated_at": project.get("updated_at") or project.get("created_at") or "",
                    })
            finally:
                conn.close()
        items.sort(key=lambda p: p["updated_at"], reverse=True)
        return {"items": items, "total": len(items)}

    def _indicator_history(self, store_dir: Path, links: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Adapt the existing aggregate-artifact reader without constructing a writable store."""
        db = store_dir / "rm_exp_results.db"
        if not links or not db.is_file():
            return []
        from riskmind.core.projects.indicator_experiments import _index_run

        conn = _open_ro(db)
        history = []
        try:
            if "rm_exp_artifact" not in self._tables(conn):
                return []
            for link in links:
                run_id = str(link["run_id"])
                run_dir = (store_dir / "runs" / run_id).resolve()
                if Path(run_id).name != run_id or run_dir.parent != (store_dir / "runs").resolve():
                    continue
                refs_by_revision: dict[str, dict[str, Any]] = {}
                rows = conn.execute(
                    "SELECT * FROM rm_exp_artifact WHERE run_id = ? AND is_row_level = 0 "
                    "AND artifact_role IN ('feature_diagnostics', 'experiment_bundle', 'final_validation') "
                    "ORDER BY revision DESC, created_at ASC", (run_id,),
                )
                for row in rows:
                    refs_by_revision.setdefault(row["revision"], {})[row["artifact_id"]] = SimpleNamespace(
                        artifact_id=row["artifact_id"], role=row["artifact_role"], path=row["artifact_path"],
                        sha256=row["file_sha256"], lineage=tuple(_parse_json_str(row["lineage_json"], []) or []),
                        row_level=False,
                    )
                for revision, refs in refs_by_revision.items():
                    adapter = SimpleNamespace(run_dir=run_dir, artifacts=lambda _: refs)
                    try:
                        for option, fields in _index_run(adapter, link):
                            metrics = []
                            for field, metric in fields.items():
                                metrics.append({
                                    "field_name": field, "indicator_name": metric.get("name") or field,
                                    "data_type": metric.get("type"), "iv": metric.get("iv"),
                                    "gini": metric.get("gini"), "missing_rate": metric.get("miss"),
                                    "single_value_rate": metric.get("single"), "psi": metric.get("psi"),
                                    "selected": metric.get("sel"),
                                    "bins": [{"label": b.get("label"), "bad_rate": b.get("rate") / 100
                                              if isinstance(b.get("rate"), (int, float)) else None}
                                             for b in metric.get("bins") or []],
                                })
                            history.append({**option, "revision": revision, "metrics": metrics})
                    except (OSError, ValueError, KeyError):
                        # Never substitute unchecked or unrelated artifacts for a broken registered revision.
                        continue
        finally:
            conn.close()
        return history

    def project_detail(self, params: dict[str, Any]) -> dict[str, Any]:
        store_name = str(params.get("store") or "")
        project_id = str(params.get("projectId") or "")
        store_dir = dict(self._project_stores()).get(store_name)
        if store_dir is None or not (store_dir / "project_catalog.db").is_file():
            raise KeyError("未找到该历史项目库")
        conn = _open_ro(store_dir / "project_catalog.db")
        try:
            row = conn.execute("SELECT * FROM projects WHERE project_id = ?", (project_id,)).fetchone()
            if row is None:
                raise KeyError("未找到该历史项目")
            project = dict(row)
            tables = self._tables(conn)
            snapshots = [dict(s) for s in conn.execute(
                "SELECT snapshot_id, payload_json FROM project_snapshots WHERE project_id = ?", (project_id,),
            )] if "project_snapshots" in tables else []
            snapshot_id = str(params.get("snapshotId") or project.get("current_snapshot_id") or "")
            matching = next((s for s in snapshots if s["snapshot_id"] == snapshot_id), None)
            if matching is None and (snapshot_id or snapshots):
                raise KeyError("该数据版本不属于所选项目")
            snapshot = _parse_json_str(matching["payload_json"], {}) if matching else {}
            snapshot = snapshot or {}
            fields = [_parse_json_str(r["payload_json"], {}) for r in conn.execute(
                "SELECT payload_json FROM project_indicators WHERE project_id = ? AND snapshot_id = ? ORDER BY seq",
                (project_id, snapshot_id),
            )] if "project_indicators" in tables else []
            versions = self._versions(conn, project_id)
            links = [dict(link) for link in conn.execute(
                "SELECT * FROM project_run_links WHERE project_id = ? ORDER BY rowid DESC", (project_id,),
            )] if "project_run_links" in tables else []
            public_snapshots = []
            for s in snapshots:
                payload = _parse_json_str(s["payload_json"], {}) or {}
                public_snapshots.append({"snapshot_id": s["snapshot_id"],
                                         "column_count": len(payload.get("column_names") or []),
                                         "dataset_name": Path(payload.get("dataset_path") or "").name,
                                         "dictionary_name": Path(payload.get("dictionary_path") or "").name})
        finally:
            conn.close()
        results = [r for r in self.v1_results()["items"] if r["store"] == store_name and r["project_id"] == project_id]
        experiments = [{**e, "run_id": run["run_id"], "revision": run["revision"]}
                       for run in results for e in run["experiments"]]
        history = self._indicator_history(store_dir, links)
        latest_metrics = {}
        for experiment in history:
            if experiment["snapshot_id"] != snapshot_id:
                continue
            for metric in experiment["metrics"]:
                latest_metrics.setdefault(metric["field_name"], metric)
        fields = [{**field, "latest_metrics": latest_metrics.get(field.get("field_name"))
                   or field.get("latest_metrics") or {}} for field in fields]
        return {
            "project": {"source": "v1", "store": store_name, "project_id": project_id,
                        "name": project.get("name") or project_id, "status": project.get("status"),
                        "snapshot_id": snapshot_id, "current_snapshot_id": project.get("current_snapshot_id")},
            "snapshots": public_snapshots, "fields": fields, "versions": versions,
            "experiments": experiments, "results": results, "indicator_experiments": history,
            "snapshot": {"snapshot_id": snapshot_id, "column_count": len(snapshot.get("column_names") or []),
                         "dataset_name": Path(snapshot.get("dataset_path") or "").name,
                         "dictionary_name": Path(snapshot.get("dictionary_path") or "").name},
        }

    # ---- Summary ---------------------------------------------------------
    def summary(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "v1Available": self.v1_available,
            "indicatorsTotal": 0,
            "indicatorsTested": 0,
            "indicatorsSelected": 0,
            "algorithmsTotal": 0,
            "algorithmsReady": 0,
            "v1ResultsTotal": 0,
            "projectsTotal": 0,
            "projectsWithData": 0,
            "kbPackagesTotal": 0,
            "kbRecordsTotal": 0,
            "kbDocsTotal": 0,
            "experienceCardsTotal": 0,
        }
        if not self.v1_available:
            return out
        projects = self.projects_list()["items"]
        out["projectsTotal"] = len(projects)
        out["projectsWithData"] = sum(bool(p["dataset_name"]) for p in projects)

        if self.indicator_db.is_file():
            try:
                conn = _open_ro(self.indicator_db)
                try:
                    out["indicatorsTotal"] = int(conn.execute("SELECT count(*) FROM indicator_master").fetchone()[0])
                    out["indicatorsTested"] = int(
                        conn.execute("SELECT count(*) FROM indicator_run_snapshot").fetchone()[0]
                    )
                    out["indicatorsSelected"] = int(
                        conn.execute("SELECT count(*) FROM indicator_run_snapshot WHERE selected=1").fetchone()[0]
                    )
                finally:
                    conn.close()
            except Exception:
                pass

        try:
            algos = self.algorithms_catalog()
            out["algorithmsTotal"] = int(algos.get("count", 0))
            out["algorithmsReady"] = int(algos.get("ready_count", 0))
        except Exception:
            pass

        try:
            res = self.v1_results()
            out["v1ResultsTotal"] = len(res.get("items", []))
        except Exception:
            pass

        if self.kb_db.is_file():
            try:
                conn = _open_ro(self.kb_db)
                try:
                    out["kbRecordsTotal"] = int(
                        conn.execute("SELECT count(*) FROM records WHERE status='active'").fetchone()[0]
                    )
                    has_pkg = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_packages'"
                    ).fetchone()
                    if has_pkg:
                        out["kbPackagesTotal"] = int(
                            conn.execute("SELECT count(*) FROM knowledge_packages").fetchone()[0]
                        )
                finally:
                    conn.close()
            except Exception:
                pass

        try:
            out["kbDocsTotal"] = len(self._scan_kb_docs())
        except Exception:
            pass

        try:
            out["experienceCardsTotal"] = len(self.experience_cards().get("items", []))
        except Exception:
            pass

        return out

    # ---- 1. Indicator Pool -----------------------------------------------
    def indicators_list(self, params: dict[str, Any]) -> dict[str, Any]:
        if not self.indicator_db.is_file():
            return {
                "available": False,
                "total": 0,
                "global_total": 0,
                "tested_count": 0,
                "selected_count": 0,
                "psi_warn_count": 0,
                "domains": [],
                "items": [],
            }

        q = str(params.get("q") or "").strip()
        domain = str(params.get("domain") or "").strip()
        flt = str(params.get("filter") or "all").strip().lower()
        sort = str(params.get("sort") or "selected").strip().lower()
        limit = max(1, min(int(params.get("limit") or 40), 200))
        offset = max(0, int(params.get("offset") or 0))

        conn = _open_ro(self.indicator_db)
        try:
            latest_run_row = conn.execute(
                "SELECT run_id FROM indicator_run ORDER BY imported_at DESC LIMIT 1"
            ).fetchone()
            latest_run_id = latest_run_row["run_id"] if latest_run_row else None

            global_total = int(conn.execute("SELECT count(*) FROM indicator_master").fetchone()[0])
            tested_count = int(
                conn.execute(
                    "SELECT count(*) FROM indicator_run_snapshot WHERE run_id = ?", (latest_run_id,)
                ).fetchone()[0]
                if latest_run_id
                else 0
            )
            selected_count = int(
                conn.execute(
                    "SELECT count(*) FROM indicator_run_snapshot WHERE run_id = ? AND selected = 1",
                    (latest_run_id,),
                ).fetchone()[0]
                if latest_run_id
                else 0
            )
            psi_warn_count = int(
                conn.execute(
                    "SELECT count(*) FROM indicator_run_snapshot WHERE run_id = ? AND psi_test >= 0.25",
                    (latest_run_id,),
                ).fetchone()[0]
                if latest_run_id
                else 0
            )
            domain_rows = conn.execute(
                "SELECT COALESCE(NULLIF(domain, ''), '未分类') AS domain, count(*) AS cnt "
                "FROM indicator_master GROUP BY 1 ORDER BY cnt DESC"
            ).fetchall()

            where = ["1=1"]
            args: list[Any] = [latest_run_id]
            if domain:
                where.append("COALESCE(NULLIF(m.domain, ''), '未分类') = ?")
                args.append(domain)
            if q:
                like = f"%{q}%"
                where.append(
                    "(m.field_name LIKE ? OR m.indicator_name LIKE ? OR m.indicator_id LIKE ? "
                    "OR COALESCE(m.subdomain, '') LIKE ? OR COALESCE(m.description, '') LIKE ? "
                    "OR COALESCE(m.business_use, '') LIKE ?)"
                )
                args.extend([like, like, like, like, like, like])
            if flt == "tested":
                where.append("s.field_name IS NOT NULL")
            elif flt == "selected":
                where.append("(COALESCE(s.selected, 0) = 1 OR COALESCE(m.selected_count, 0) > 0)")
            elif flt == "psi_warn":
                where.append("COALESCE(s.psi_test, m.last_psi, 0) >= 0.25")
            elif flt == "has_sql":
                where.append("LENGTH(TRIM(COALESCE(m.extract_logic, ''))) > 0")

            order_map = {
                "selected": "COALESCE(s.selected, 0) DESC, COALESCE(s.iv, m.last_iv, -1) DESC, m.field_name ASC",
                "iv": "COALESCE(s.iv, m.last_iv, -1) DESC, COALESCE(s.selected, 0) DESC, m.field_name ASC",
                "psi": "COALESCE(s.psi_test, m.last_psi, -1) DESC, m.field_name ASC",
                "name": "m.field_name ASC",
            }
            order_sql = order_map.get(sort, order_map["selected"])
            from_sql = (
                "FROM indicator_master m "
                "LEFT JOIN indicator_run_snapshot s ON s.field_name = m.field_name AND s.run_id = ? "
                "WHERE " + " AND ".join(where)
            )
            total = int(conn.execute("SELECT count(*) " + from_sql, args).fetchone()[0])
            rows = conn.execute(
                "SELECT m.field_name, m.indicator_id, m.indicator_name, "
                "COALESCE(NULLIF(m.domain, ''), '未分类') AS domain, m.subdomain, m.data_type, m.role, "
                "m.description, m.business_use, m.extract_logic, m.run_count, m.selected_count, m.drop_count, "
                "COALESCE(s.iv, m.last_iv) AS iv, s.auc, s.ks, s.missing_rate, s.single_value_rate, "
                "COALESCE(s.psi_test, m.last_psi) AS psi, s.woe_shape, s.woe_ok, s.corr_max, s.corr_with, "
                "COALESCE(s.scr_decision, m.last_decision) AS decision, COALESCE(s.scr_reason, m.last_reason) AS reason, "
                "COALESCE(s.selected, 0) AS selected, s.business_signal, (s.field_name IS NOT NULL) AS tested "
                + from_sql
                + f" ORDER BY {order_sql} LIMIT ? OFFSET ?",
                args + [limit, offset],
            ).fetchall()

            items = []
            for r in rows:
                logic = str(r["extract_logic"] or "").strip()
                items.append({
                    "field_name": r["field_name"],
                    "indicator_id": r["indicator_id"],
                    "indicator_name": r["indicator_name"] or r["field_name"],
                    "domain": r["domain"],
                    "subdomain": r["subdomain"] or "",
                    "data_type": r["data_type"] or "",
                    "role": r["role"] or "",
                    "description": r["description"] or "",
                    "business_use": r["business_use"] or "",
                    "has_sql": bool(logic),
                    "extract_logic_preview": logic[:200],
                    "run_count": int(r["run_count"] or 0),
                    "selected_count": int(r["selected_count"] or 0),
                    "iv": r["iv"],
                    "auc": r["auc"],
                    "ks": r["ks"],
                    "missing_rate": r["missing_rate"],
                    "single_value_rate": r["single_value_rate"],
                    "psi": r["psi"],
                    "woe_shape": r["woe_shape"] or "",
                    "woe_ok": bool(r["woe_ok"]) if r["woe_ok"] is not None else None,
                    "decision": r["decision"] or "",
                    "reason": r["reason"] or "",
                    "selected": bool(r["selected"]),
                    "tested": bool(r["tested"]),
                    "business_signal": r["business_signal"] or "",
                })

            return {
                "available": True,
                "latest_run_id": latest_run_id,
                "total": total,
                "global_total": global_total,
                "tested_count": tested_count,
                "selected_count": selected_count,
                "psi_warn_count": psi_warn_count,
                "offset": offset,
                "limit": limit,
                "has_more": offset + len(items) < total,
                "domains": [{"domain": d["domain"], "count": int(d["cnt"])} for d in domain_rows],
                "items": items,
            }
        finally:
            conn.close()

    def indicator_detail(self, field_name: str) -> dict[str, Any]:
        if not self.indicator_db.is_file():
            raise ValueError("指标底库不存在")
        conn = _open_ro(self.indicator_db)
        try:
            row = conn.execute(
                "SELECT * FROM indicator_master WHERE field_name = ?", (field_name,)
            ).fetchone()
            if row is None:
                raise KeyError(f"未找到指标: {field_name}")
            master = dict(row)
            master["sources"] = _parse_json_str(master.get("sources"), [])

            snaps = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM indicator_run_snapshot WHERE field_name = ? ORDER BY run_id DESC",
                    (field_name,),
                ).fetchall()
            ]
            latest_run_id = snaps[0]["run_id"] if snaps else None
            diag_bins: list[dict[str, Any]] = []
            final_bins: list[dict[str, Any]] = []
            if latest_run_id:
                bins = conn.execute(
                    "SELECT kind, seq, bin_label, bad_rate FROM indicator_run_bin "
                    "WHERE run_id = ? AND field_name = ? ORDER BY kind, seq",
                    (latest_run_id, field_name),
                ).fetchall()
                for b in bins:
                    entry = {"seq": b["seq"], "label": b["bin_label"], "bad_rate": b["bad_rate"]}
                    if b["kind"] == "final":
                        final_bins.append(entry)
                    else:
                        diag_bins.append(entry)

            return {
                "master": master,
                "snapshots": snaps,
                "diag_bins": diag_bins,
                "final_bins": final_bins,
            }
        finally:
            conn.close()

    # ---- 2. Algorithm Library --------------------------------------------
    def algorithms_catalog(self) -> dict[str, Any]:
        if self._algo_cache is not None:
            return self._algo_cache
        if not self.v1_available:
            return {"available": False, "algorithms": [], "count": 0, "ready_count": 0, "implemented_count": 0, "stats": {}}

        from riskmind.capability import algorithm_registry
        from riskmind.core.agent.adapters.catalog import catalog

        algorithm_registry._enabled_dir.cache_clear()
        cards = algorithm_registry.registry_snapshot()
        current = {row["algorithm_id"]: row for row in catalog(None)}
        primary: list[str] = []
        for card in cards:
            item = current.get(card["name"])
            availability = item["availability"] if item else {
                "status": "UNVALIDATED",
                "reason": "未接入宽表适配器",
            }
            card["availability"] = availability
            card["reason"] = availability.get("reason", "")
            if availability.get("status") == "READY":
                primary.append(card["name"])

        # Collect v1 historical algorithm experiment stats across archived rm_exp_results.db
        stats: dict[str, dict[str, Any]] = {}
        for store_name, store_dir in self._project_stores():
            db = store_dir / "rm_exp_results.db"
            if not db.is_file():
                continue
            try:
                conn = _open_ro(db)
                try:
                    rows = conn.execute(
                        "SELECT e.algorithm, e.experiment_id, e.run_id, e.cv_auc, e.cv_ks, "
                        "e.selected_feature_count, e.created_at, r.project_name "
                        "FROM rm_exp_experiment e "
                        "LEFT JOIN rm_exp_run r ON r.run_id = e.run_id AND r.revision = e.revision "
                        "ORDER BY e.created_at DESC"
                    ).fetchall()
                    for r in rows:
                        algo = str(r["algorithm"] or "").upper()
                        if not algo:
                            continue
                        bucket = stats.setdefault(algo, {"uses": 0, "best_cv_auc": None, "best_cv_ks": None, "experiments": []})
                        bucket["uses"] += 1
                        auc = r["cv_auc"]
                        ks = r["cv_ks"]
                        if auc is not None and (bucket["best_cv_auc"] is None or auc > bucket["best_cv_auc"]):
                            bucket["best_cv_auc"] = auc
                        if ks is not None and (bucket["best_cv_ks"] is None or ks > bucket["best_cv_ks"]):
                            bucket["best_cv_ks"] = ks
                        if len(bucket["experiments"]) < 15:
                            bucket["experiments"].append({
                                "source": f"v1:{store_name}",
                                "project_name": r["project_name"] or store_name,
                                "run_id": r["run_id"],
                                "experiment_id": r["experiment_id"],
                                "algorithm": algo,
                                "cv_auc": auc,
                                "cv_ks": ks,
                                "n_features": r["selected_feature_count"],
                                "date": str(r["created_at"] or "")[:10],
                            })
                finally:
                    conn.close()
            except Exception:
                pass

        result = {
            "available": True,
            "algorithms": cards,
            "count": len(cards),
            "primary_candidates": primary,
            "ready_count": len(primary),
            "implemented_count": sum(bool(c.get("implemented")) for c in cards),
            "stats": stats,
        }
        self._algo_cache = result
        return result

    # ---- 4. Historical Model Results (v1 rm_exp_results.db) --------------
    def v1_results(self) -> dict[str, Any]:
        items: list[dict[str, Any]] = []
        seen_keys: set[tuple[str, str]] = set()
        for store_name, store_dir in self._project_stores():
            db = store_dir / "rm_exp_results.db"
            if not db.is_file():
                continue
            try:
                conn = _open_ro(db)
                try:
                    runs = conn.execute(
                        "SELECT * FROM rm_exp_run ORDER BY COALESCE(finished_at, updated_at, created_at) DESC"
                    ).fetchall()
                    for run in runs:
                        run_id = run["run_id"]
                        rev = run["revision"]
                        key = (store_name, f"{run_id}@{rev}")
                        if key in seen_keys:
                            continue
                        seen_keys.add(key)

                        exps = [
                            {
                                "experiment_id": e["experiment_id"],
                                "algorithm": e["algorithm"],
                                "cv_auc": e["cv_auc"],
                                "cv_ks": e["cv_ks"],
                                "cv_brier": e["cv_brier"],
                                "selected_feature_count": e["selected_feature_count"],
                                "is_primary": bool(e["is_primary"]),
                                "params": _parse_json_str(e["params_json"], {}),
                                "selected_features": _parse_json_str(dict(e).get("selected_features_json"), []),
                                "diagnostics": _parse_json_str(dict(e).get("diagnostics_json"), {}),
                            }
                            for e in conn.execute(
                                "SELECT * "
                                "FROM rm_exp_experiment WHERE run_id = ? AND revision = ? "
                                "ORDER BY is_primary DESC, cv_auc DESC",
                                (run_id, rev),
                            ).fetchall()
                        ]
                        vals = [
                            {
                                "validation_id": v["validation_id"],
                                "algorithm": v["algorithm"],
                                "experiment_id": v["experiment_id"],
                                "val_auc": v["val_auc"],
                                "val_ks": v["val_ks"],
                                "val_pr_auc": v["val_pr_auc"],
                                "val_brier": v["val_brier"],
                                "val_pd_psi": v["val_pd_psi"],
                                "val_sample_count": v["val_sample_count"],
                                "val_bad_rate": v["val_bad_rate"],
                                "dev_auc_reference": v["dev_auc_reference"],
                                "auc_gap_vs_dev": v["auc_gap_vs_dev"],
                                "validation_design": v["validation_design"],
                                "stability_status": v["stability_status"],
                                "quality_status": v["quality_status"],
                                "is_independent": bool(v["is_independent"]),
                            }
                            for v in conn.execute(
                                "SELECT validation_id, algorithm, experiment_id, val_auc, val_ks, val_pr_auc, "
                                "val_brier, val_pd_psi, val_sample_count, val_bad_rate, dev_auc_reference, "
                                "auc_gap_vs_dev, validation_design, stability_status, quality_status, is_independent "
                                "FROM rm_exp_validation WHERE run_id = ? AND revision = ? "
                                "ORDER BY val_auc DESC",
                                (run_id, rev),
                            ).fetchall()
                        ]

                        report_path = self._find_v1_report_file(store_dir, run_id, rev)
                        primary_val = next(
                            (v for v in vals if v["experiment_id"] == run["primary_experiment_id"]), None,
                        )
                        if not run["primary_experiment_id"]:
                            primary_val = next((v for v in vals if v["algorithm"] == run["primary_algorithm"]),
                                               vals[0] if vals else None)
                        items.append({
                            "source": "v1",
                            "store": store_name,
                            "run_id": run_id,
                            "revision": rev,
                            "project_id": run["project_id"],
                            "project_name": run["project_name"] or store_name,
                            "goal": run["run_goal"] or "",
                            "status": run["run_status"] or "",
                            "primary_algorithm": run["primary_algorithm"] or (exps[0]["algorithm"] if exps else ""),
                            "primary_experiment_id": run["primary_experiment_id"] or "",
                            "validation_design": run["validation_design"] or "",
                            "oot_status": run["oot_status"] or "",
                            "development_count": run["development_count"],
                            "final_count": run["final_count"],
                            "selected_feature_count": run["selected_feature_count"],
                            "primary_validation": primary_val,
                            "experiments": exps,
                            "validations": vals,
                            "has_report": report_path is not None,
                            "updated_at": run["finished_at"] or run["updated_at"] or run["created_at"] or "",
                        })
                finally:
                    conn.close()
            except Exception:
                pass

        items.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        return {"items": items, "total": len(items)}

    def v1_result_detail(self, params: dict[str, Any]) -> dict[str, Any]:
        store_name = str(params.get("store") or "")
        run_id = str(params.get("runId") or "")
        revision = str(params.get("revision") or "")
        store_dir = dict(self._project_stores()).get(store_name)
        if store_dir is None or not revision or not run_id or Path(run_id).name != run_id or run_id in {".", ".."}:
            raise KeyError("未找到指定的历史模型版本")
        db = store_dir / "rm_exp_results.db"
        if not db.is_file():
            raise KeyError("未找到指定的历史模型版本")
        run_dir = (store_dir / "runs" / run_id).resolve()
        if run_dir.parent != (store_dir / "runs").resolve():
            raise KeyError("未找到指定的历史模型版本")
        conn = _open_ro(db)
        try:
            run = conn.execute("SELECT * FROM rm_exp_run WHERE run_id = ? AND revision = ?", (run_id, revision)).fetchone()
            if run is None:
                raise KeyError("未找到指定的历史模型版本")
            context = dict(run)
            refs = [dict(row) for row in conn.execute(
                "SELECT * FROM rm_exp_artifact WHERE run_id = ? AND revision = ? ORDER BY created_at, rowid",
                (run_id, revision),
            )] if "rm_exp_artifact" in self._tables(conn) else []
        finally:
            conn.close()

        experiments, validations, frozen, features = [], [], [], {}
        allowed = {"experiment_bundle", "final_validation", "model_bundle", "feature_diagnostics"}
        for ref in refs:
            role = ref["artifact_role"]
            if role not in allowed or ref.get("is_row_level"):
                continue
            path = self._asset_file(run_dir, ref["artifact_path"])
            if path is None or path.suffix.lower() != ".json":
                raise ValueError("模型聚合产物路径校验失败")
            digest = ref.get("file_sha256")
            raw = path.read_bytes()
            if digest and hashlib.sha256(raw).hexdigest() != digest:
                raise ValueError("模型聚合产物 SHA 校验失败")
            value = json.loads(raw.decode("utf-8"))
            if role == "experiment_bundle":
                item = {key: value[key] for key in ("experiment_id", "algorithm", "params", "selected_features",
                    "cv_metrics", "diagnostics", "selection_frequency", "validation_design", "quality") if key in value}
                item["fold_metrics"] = [{"fold": fold.get("fold"), "metrics": fold.get("metrics", {})}
                                        for fold in value.get("folds", [])]
                experiments.append(item)
            elif role == "final_validation":
                validations.append({key: value[key] for key in ("experiment_id", "algorithm", "model_sha", "bundle_ref",
                    "design", "metrics", "stability", "quality", "independence", "limitations", "partitions",
                    "diagnostics", "development_auc", "probability_target") if key in value})
            elif role == "model_bundle":
                saved = {key: value[key] for key in ("algorithm", "model_sha", "source_experiment_ref",
                    "source_experiment_sha", "experiment") if key in value}
                saved["features"] = []
                if value.get("model_manifest"):
                    manifest_path = self._asset_file(run_dir, str(Path(ref["artifact_path"]).parent / value["model_manifest"]))
                    if manifest_path is None or manifest_path.suffix.lower() != ".json":
                        raise ValueError("冻结模型聚合文件路径校验失败")
                    model_raw = manifest_path.read_bytes()
                    if not value.get("model_sha") or hashlib.sha256(model_raw).hexdigest() != value["model_sha"]:
                        raise ValueError("冻结模型聚合文件 SHA 校验失败")
                    model = json.loads(model_raw.decode("utf-8"))
                    profile = (model.get("profile") or {}).get("features") or {}
                    coefficients = (model.get("scorecard") or {}).get("coefficients", model.get("coefficients") or {})
                    for name in (value.get("experiment") or {}).get("selected_features", []):
                        spec = profile.get(name) or {}
                        bins = [{**{key: row[key] for key in ("bin_id", "sample_count", "bad_rate", "woe", "iv_contribution") if key in row},
                                 "label": _model_bin_label(spec, str(row["bin_id"]))}
                                for row in spec.get("bin_statistics", [])]
                        saved["features"].append({"feature_id": name, "iv": spec.get("iv"),
                            "coefficient": coefficients.get(name), "bins": bins})
                frozen.append(saved)
            else:
                for feature in value.get("features", []):
                    name = feature.get("feature_id") or feature.get("field_name")
                    if name:
                        features[name] = feature
        selected = {name for experiment in experiments for name in experiment.get("selected_features", [])}

        # Read the existing ledger directly: AgentStore initialization would migrate it.
        records = []
        ledger_path = self._asset_file(run_dir, "action_ledger.db")
        if ledger_path:
            ledger = _open_ro(ledger_path)
            try:
                if "agent_tasks" in self._tables(ledger):
                    for task in ledger.execute("SELECT * FROM agent_tasks WHERE run_id = ? AND revision = ? ORDER BY rowid",
                                               (run_id, revision)):
                        spec = _parse_json_str(task["spec_json"], {}) or {}
                        records.append({"task_id": task["task_id"], "tool": spec.get("tool_name"),
                            "title": spec.get("title"), "algorithm": (spec.get("arguments") or {}).get("algorithm"),
                            "status": task["status"], "updated_at": task["updated_at"]})
            finally:
                ledger.close()
        return {"store": store_name, "run_id": run_id, "revision": revision,
            "primary_experiment_id": context.get("primary_experiment_id"),
            "experiments": experiments, "validations": validations, "frozen_models": frozen,
            "features": [feature for name, feature in features.items() if name in selected], "records": records}

    def _find_v1_report_file(self, store_dir: Path, run_id: str, revision: str = "") -> Path | None:
        safe_id = Path(run_id).name
        if safe_id != run_id:
            return None
        run_dir = (store_dir / "runs" / safe_id).resolve()
        try:
            run_dir.relative_to((store_dir / "runs").resolve())
        except ValueError:
            return None
        if not run_dir.is_dir():
            return None
        db = store_dir / "rm_exp_results.db"
        if db.is_file():
            conn = _open_ro(db)
            try:
                if "rm_exp_artifact" in self._tables(conn):
                    rows = conn.execute(
                        "SELECT * FROM rm_exp_artifact WHERE run_id = ? "
                        "AND (? = '' OR revision = ?) AND artifact_role = 'model_report' ORDER BY created_at DESC",
                        (run_id, revision, revision),
                    )
                    for row in rows:
                        meta = dict(row)
                        if meta.get("is_row_level"):
                            continue
                        candidate = self._asset_file(run_dir, row["artifact_path"])
                        if candidate and candidate.suffix.lower() == ".md":
                            digest = meta.get("file_sha256")
                            if digest and hashlib.sha256(candidate.read_bytes()).hexdigest() != digest:
                                continue
                            return candidate
            finally:
                conn.close()
        if revision:
            return None
        for name in ("model_report.md",):
            cand = run_dir / name
            if cand.is_file():
                return cand
        # Search 1 level inside run_dir (e.g. revision subdirs)
        for cand in sorted(run_dir.glob("*/model_report.md")):
            if cand.is_file():
                return cand
        return None

    def v1_result_report(self, store_name: str, run_id: str, revision: str = "") -> dict[str, Any]:
        stores = dict(self._project_stores())
        store_dir = stores.get(store_name)
        if store_dir is None:
            raise KeyError(f"未找到归档库: {store_name}")
        path = self._find_v1_report_file(store_dir, run_id, revision)
        if path is None:
            raise KeyError(f"未找到该任务的模型验证报告: {run_id}")
        text = path.read_text(encoding="utf-8", errors="replace")
        return {
            "store": store_name,
            "run_id": run_id,
            "revision": revision,
            "filename": path.name,
            "markdown": text,
        }

    # ---- 5. Knowledge & Experience Library -------------------------------
    def kb_taxonomy(self) -> dict[str, Any]:
        if self._taxonomy_cache is not None:
            return self._taxonomy_cache
        if not self.v1_available:
            return {"topics": [], "subtopics": [], "natures": [], "domains": []}
        from riskmind.knowledge import library

        self._taxonomy_cache = library.kb_taxonomy()
        return self._taxonomy_cache

    def kb_packages(self, params: dict[str, Any]) -> dict[str, Any]:
        if not self.v1_available or not self.kb_db.is_file():
            return {
                "available": False,
                "items": [],
                "total": 0,
                "facets": {"topics": [], "subtopics": [], "natures": [], "domains": []},
            }
        from riskmind.knowledge import library

        return library.kb_packages(
            topic=params.get("topic") or None,
            subtopic=params.get("subtopic") or None,
            nature=params.get("nature") or None,
            domain=params.get("domain") or None,
            q=params.get("q") or None,
            limit=int(params.get("limit") or 20),
            offset=int(params.get("offset") or 0),
        )

    def kb_package_detail(self, package_id: str) -> dict[str, Any]:
        from riskmind.knowledge import library

        return library.kb_package(package_id)

    def kb_record_detail(self, record_id: str) -> dict[str, Any]:
        from riskmind.knowledge import library

        return library.kb_detail(record_id)

    def _scan_kb_docs(self) -> list[dict[str, Any]]:
        if not self.warmup_kb_dir.is_dir():
            return []
        docs: list[dict[str, Any]] = []
        for md in sorted(self.warmup_kb_dir.rglob("*.md")):
            if not md.is_file():
                continue
            rel = md.relative_to(self.warmup_kb_dir).as_posix()
            parts = rel.split("/")
            collection = parts[0] if len(parts) > 1 else "通用"
            cat_key = parts[1] if len(parts) > 2 else "general"
            cat_label = DOC_CATEGORY_LABELS.get(cat_key, cat_key)
            raw = md.read_text(encoding="utf-8", errors="replace")
            lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
            title = md.stem
            summary_lines: list[str] = []
            for ln in lines:
                if ln.startswith("#"):
                    if title == md.stem:
                        title = ln.lstrip("#").strip()
                elif not ln.startswith(">") and not ln.startswith("|") and not ln.startswith("---"):
                    summary_lines.append(ln)
                    if len(" ".join(summary_lines)) > 160:
                        break
            docs.append({
                "rel_path": rel,
                "filename": md.name,
                "collection": collection,
                "category": cat_key,
                "category_label": cat_label,
                "title": title,
                "summary": " ".join(summary_lines)[:200],
                "size": md.stat().st_size,
            })
        return docs

    def kb_docs(self, params: dict[str, Any]) -> dict[str, Any]:
        q = str(params.get("q") or "").strip().lower()
        cat = str(params.get("category") or "").strip()
        all_docs = self._scan_kb_docs()
        cat_counts: dict[str, dict[str, Any]] = {}
        for d in all_docs:
            c = cat_counts.setdefault(
                d["category"],
                {"category": d["category"], "label": d["category_label"], "count": 0},
            )
            c["count"] += 1

        filtered = []
        for d in all_docs:
            if cat and d["category"] != cat:
                continue
            if q:
                hay = f"{d['title']} {d['summary']} {d['category_label']} {d['filename']}".lower()
                if q not in hay:
                    # Fallback: check full file content for query match
                    full = (self.warmup_kb_dir / d["rel_path"]).read_text(encoding="utf-8", errors="replace").lower()
                    if q not in full:
                        continue
            filtered.append(d)

        return {
            "total": len(filtered),
            "global_total": len(all_docs),
            "categories": sorted(cat_counts.values(), key=lambda x: -x["count"]),
            "items": filtered,
        }

    def kb_doc_detail(self, rel_path: str) -> dict[str, Any]:
        if not self.warmup_kb_dir.is_dir():
            raise KeyError("方法论文档目录不存在")
        target = (self.warmup_kb_dir / rel_path).resolve()
        try:
            target.relative_to(self.warmup_kb_dir.resolve())
        except ValueError as exc:
            raise ValueError("非法的文档路径") from exc
        if not target.is_file():
            raise KeyError(f"文档不存在: {rel_path}")
        raw = target.read_text(encoding="utf-8", errors="replace")
        parts = Path(rel_path).as_posix().split("/")
        cat_key = parts[1] if len(parts) > 2 else "general"
        title = target.stem
        for ln in raw.splitlines():
            if ln.strip().startswith("#"):
                title = ln.strip().lstrip("#").strip()
                break
        return {
            "rel_path": rel_path,
            "title": title,
            "category": cat_key,
            "category_label": DOC_CATEGORY_LABELS.get(cat_key, cat_key),
            "markdown": raw,
        }

    def experience_cards(self, params: dict[str, Any] | None = None) -> dict[str, Any]:
        params = params or {}
        q = str(params.get("q") or "").strip().lower()
        status_flt = str(params.get("status") or "").strip().upper()
        cards: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for store_name, store_dir in self._project_stores():
            db = store_dir / "project_catalog.db"
            if not db.is_file():
                continue
            try:
                conn = _open_ro(db)
                try:
                    has_tbl = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_cards'"
                    ).fetchone()
                    if not has_tbl:
                        continue
                    rows = conn.execute(
                        "SELECT card_id, project_id, run_id, revision, payload_json, status, created_at, reviewed_at, error "
                        "FROM experience_cards ORDER BY created_at DESC"
                    ).fetchall()
                    for r in rows:
                        cid = str(r["card_id"])
                        if cid in seen_ids:
                            continue
                        seen_ids.add(cid)
                        payload = _parse_json_str(r["payload_json"], {}) or {}
                        text = str(payload.get("text") or payload.get("markdown") or "")
                        card = {
                            "card_id": cid,
                            "store": store_name,
                            "project_id": r["project_id"],
                            "project_name": payload.get("project_name") or r["project_id"],
                            "run_id": r["run_id"],
                            "revision": r["revision"],
                            "algorithm": payload.get("algorithm") or "",
                            "experiment_id": payload.get("experiment_id") or "",
                            "status": str(r["status"] or "PENDING").upper(),
                            "summary": text.replace("\n", " ")[:220],
                            "text": text,
                            "created_at": r["created_at"] or "",
                            "reviewed_at": r["reviewed_at"] or "",
                        }
                        if status_flt and status_flt != "ALL" and card["status"] != status_flt:
                            continue
                        if q:
                            hay = f"{card['project_name']} {card['algorithm']} {card['experiment_id']} {card['text']}".lower()
                            if q not in hay:
                                continue
                        cards.append(card)
                finally:
                    conn.close()
            except Exception:
                pass

        return {"total": len(cards), "items": cards}

    def dispatch(self, op: str, params: dict[str, Any]) -> Any:
        if op == "ping":
            return {"pong": True, "v1Available": self.v1_available}
        if op == "summary":
            return self.summary()
        if op == "projects_list":
            return self.projects_list()
        if op == "project_detail":
            return self.project_detail(params)
        if op == "indicators_list":
            return self.indicators_list(params)
        if op == "indicator_detail":
            return self.indicator_detail(str(params.get("field") or ""))
        if op == "algorithms_catalog":
            return self.algorithms_catalog()
        if op == "v1_results":
            return self.v1_results()
        if op == "v1_result_detail":
            return self.v1_result_detail(params)
        if op == "v1_result_report":
            return self.v1_result_report(str(params.get("store") or ""), str(params.get("runId") or ""), str(params.get("revision") or ""))
        if op == "kb_taxonomy":
            return self.kb_taxonomy()
        if op == "kb_packages":
            return self.kb_packages(params)
        if op == "kb_package_detail":
            return self.kb_package_detail(str(params.get("id") or ""))
        if op == "kb_record_detail":
            return self.kb_record_detail(str(params.get("id") or ""))
        if op == "kb_docs":
            return self.kb_docs(params)
        if op == "kb_doc_detail":
            return self.kb_doc_detail(str(params.get("path") or ""))
        if op == "experience_cards":
            return self.experience_cards(params)
        raise ValueError(f"Unknown op: {op}")


def _send(obj: dict[str, Any]) -> None:
    PROTO_OUT.write(json.dumps(_safe_json(obj), ensure_ascii=False) + "\n")
    PROTO_OUT.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description="RiskMind v2 read-only v1 Model Assets bridge")
    parser.add_argument("--v1-root", required=True, help="Path to model_agent_v1 root")
    args = parser.parse_args()

    bridge = V1AssetsBridge(Path(args.v1_root))
    _send({"type": "ready", "v1Available": bridge.v1_available})

    for raw_line in PROTO_IN:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            op = str(req.get("op") or "")
            if op == "shutdown":
                _send({"id": req_id, "ok": True, "data": {"bye": True}})
                break
            data = bridge.dispatch(op, req.get("params") or {})
            _send({"id": req_id, "ok": True, "data": data})
        except KeyError as exc:
            _send({"id": req_id, "ok": False, "status": 404, "error": str(exc).strip("'")})
        except ValueError as exc:
            _send({"id": req_id, "ok": False, "status": 400, "error": str(exc)})
        except Exception as exc:
            tb = traceback.format_exc().splitlines()[-3:]
            _send({"id": req_id, "ok": False, "status": 500, "error": f"{type(exc).__name__}: {exc}", "trace": tb})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
