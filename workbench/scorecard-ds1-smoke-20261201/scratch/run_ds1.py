import hashlib
import json
from pathlib import Path
import shutil
import sys

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT.parent.parent
SOURCE = REPO.parent / "测试数据" / "小微风控建模数据集"
BRIEF = SOURCE / "tools" / "_briefs" / "1.json"
RAW = SOURCE / "01_贷前准入评分卡" / "DS1_贷前准入_数据宽表.csv"

sys.path.insert(0, str(REPO / "capabilities" / "tabular-risk-modeling" / "scripts"))
import scorecard_project as project
import shared

sys.path.insert(0, str(SOURCE / "tools"))
from common import is_missing, parse_date, parse_num

FEATURES = [
    "overdue_cnt_24m", "credit_score", "credit_query_cnt_3m", "blacklist_flag",
    "tax_arrears_flag", "tax_rating", "zero_declare_months", "salary_pay_months",
]
BOUNDS = {
    "overdue_cnt_24m": (0, 30), "credit_score": (300, 900),
    "credit_query_cnt_3m": (0, 30), "zero_declare_months": (0, 12),
    "salary_pay_months": (0, 12),
}
BINARY = {
    "1": 1, "1.0": 1, "是": 1, "Y": 1, "YES": 1, "TRUE": 1, "违约": 1, "有": 1,
    "0": 0, "0.0": 0, "否": 0, "N": 0, "NO": 0, "FALSE": 0, "正常": 0, "无": 0,
}
SPLITS = [
    ("train", "2025-01-01", "2025-07-01"),
    ("validation", "2025-07-01", "2025-10-01"),
    ("oot", "2025-10-01", "2026-01-01"),
]


def token(series):
    return series.str.normalize("NFKC").str.replace(r"[\u200b\ufeff]", "", regex=True).str.strip().str.upper()


def write_json(path, content):
    path.write_text(json.dumps(content, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def run():
    raw_dir = ROOT / "inputs" / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    for source in (RAW, BRIEF):
        snapshot = raw_dir / source.name
        if not snapshot.exists():
            shutil.copyfile(source, snapshot)
    raw_copy = raw_dir / RAW.name
    manifest_dir = ROOT / "manifests"
    manifest_dir.mkdir(exist_ok=True)
    write_json(manifest_dir / "input-files.json", {
        "files": [
            {"path": (raw_dir / RAW.name).relative_to(ROOT).as_posix(), "role": "dataset"},
            {"path": (raw_dir / BRIEF.name).relative_to(ROOT).as_posix(), "role": "documentation"},
        ],
        "versions": [],
    })
    raw = pd.read_csv(raw_copy, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    log = {"source_sha256": shared.sha256_file(raw_copy), "raw_rows": len(raw), "raw_columns": len(raw.columns)}

    unique = raw.drop_duplicates()
    frame = unique[["apply_id", "cust_id", "apply_date", "flag", "overdue_days_obs", *FEATURES]].drop_duplicates().copy()
    log["exact_duplicates_removed"] = len(raw) - len(unique)
    log["duplicates_with_identical_modeling_fields_removed"] = len(unique) - len(frame)
    conflict_key = frame["apply_id"].duplicated(keep=False)
    log["conflicting_application_records_removed"] = int(conflict_key.sum())
    frame = frame.loc[~conflict_key].copy()
    assert frame["apply_id"].is_unique

    customer = token(frame["cust_id"]).str.replace(r"\s+", "", regex=True)
    date = pd.to_datetime(token(frame["apply_date"]).map(parse_date), errors="coerce")
    usable_keys = (
        frame["apply_id"].str.fullmatch(r"AP2025\d{8}")
        & customer.str.fullmatch(r"[A-Z0-9]{18}")
        & date.between("2025-01-01", "2025-12-31")
        & date.dt.strftime("%Y%m").eq(frame["apply_id"].str.slice(2, 8))
    )
    frame["apply_date"] = date
    frame["customer_key"] = customer.map(lambda item: hashlib.sha256(item.encode("utf-8")).hexdigest())
    log["invalid_id_or_date_removed"] = int((~usable_keys).sum())
    frame = frame.loc[usable_keys].copy()

    label = token(frame["flag"]).where(lambda values: ~values.map(is_missing)).map(BINARY)
    overdue = token(frame["overdue_days_obs"]).map(parse_num)
    has_evidence = label.notna() & overdue.ge(0)
    consistent = label.eq(overdue.ge(30).astype(int))
    log["missing_or_invalid_label_evidence_removed"] = int((~has_evidence).sum())
    log["label_conflicts_removed"] = int((has_evidence & ~consistent).sum())
    frame = frame.loc[has_evidence & consistent].copy()
    frame["flag"] = label.loc[frame.index].astype(int)

    for field, (low, high) in BOUNDS.items():
        values = token(frame[field]).map(parse_num)
        valid = values.between(low, high) & values.mod(1).eq(0)
        frame[field] = values.where(valid)
    for field in ("tax_arrears_flag", "blacklist_flag"):
        frame[field] = token(frame[field]).map(BINARY)
    rating = token(frame["tax_rating"]).str.replace("级", "", regex=False)
    frame["tax_rating"] = rating.where(rating.isin(list("ABMCD")) & ~rating.map(is_missing))
    log["clean_feature_missing_rates"] = frame[FEATURES].isna().mean().round(4).to_dict()

    split_dir = ROOT / "workspace" / "splits"
    split_dir.mkdir(parents=True, exist_ok=True)
    seen = set()
    log["splits"] = {}
    for name, start, stop in SPLITS:
        candidate = frame.loc[frame["apply_date"].ge(start) & frame["apply_date"].lt(stop)]
        current = candidate.loc[~candidate["customer_key"].isin(seen)].sort_values(["apply_date", "apply_id"])
        seen.update(current["customer_key"])
        assert current["flag"].nunique() == 2
        current[["apply_id", "customer_key", "apply_date", "flag", *FEATURES]].to_csv(split_dir / f"{name}.csv", index=False)
        log["splits"][name] = {
            "rows": len(current),
            "bad": int(current["flag"].sum()),
            "later_rows_removed_to_avoid_customer_overlap": len(candidate) - len(current),
        }

    log["documented_label"] = "放款后12个月内最大逾期天数达到30天，1=是，0=否"
    log["maturity_limit"] = "数据生成脚本直接抽样产生标签，观察截止日固定为2025-12-31，不能验证12个月标签成熟度"
    write_json(ROOT / "workspace" / "cleaning-summary.json", log)
    terms = dict(
        sample_unit="一笔合成小微企业贷款申请",
        prediction_time="模拟的申请日快照",
        target="flag",
        label_definition=log["documented_label"] + "，标签按生成器模拟",
        performance_window="设定为放款后12个月。模拟标签由生成器抽样，实际样本成熟度无法验证",
        split_rule="按申请日，2025年1–6月训练、7–9月开发验证、10–12月独立 OOT。重复企业只保留其首次出现的时间段",
        id_column="customer_key",
        time_column="apply_date",
        excluded_features=[c for c in raw.columns if c not in [*FEATURES, "flag"]],
        sources={"label": "inputs/raw/1.json 的 meta.target 与 DS1 生成脚本", "split": "DS1 说明建议留出四季度，开发期另按半年划分训练与验证"},
    )
    state = project.record_scope(ROOT, terms)
    revision = state["revision"]
    fit = project.baseline(ROOT, revision, split_dir / "train.csv", split_dir / "validation.csv", FEATURES, params={"bins": 4})
    receipt = project.verify_baseline(ROOT, revision)
    oot = project.evaluate_oot(ROOT, revision, split_dir / "oot.csv")
    report = project.export_report(ROOT, revision)
    summary = {
        "revision": revision,
        "report": report["report_path"],
        "model_dir": fit["path"],
        "model_sha256": fit["model_sha256"],
        "training": shared.read_json(ROOT / fit["path"] / "manifest.json")["training_metrics"],
        "validation": receipt["metrics"],
        "oot": oot["metrics"],
        "oot_psi": oot["psi"]["psi"],
        "oot_predictions": Path(oot["prediction_path"]).relative_to(ROOT).as_posix(),
        "oot_receipt": Path(oot["receipt_path"]).relative_to(ROOT).as_posix(),
        "cleaning": log,
    }
    write_json(ROOT / "workspace" / "summary.json", summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    run()

