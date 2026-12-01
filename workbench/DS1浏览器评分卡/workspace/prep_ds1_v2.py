# -*- coding: utf-8 -*-
"""DS1 v2：在 prep_ds1.py 选出的同一批样本上，追加 6 个新候选特征（统一清洗）。
不覆盖原 8 特征切分文件（workspace/ds1_clean/），输出到 workspace/ds1_clean14/。"""
import re
import pandas as pd
import numpy as np
from pathlib import Path

CASE = Path(".")
RAW = CASE / "inputs/dataset.csv"
OUT = CASE / "workspace" / "ds1_clean14"
OUT.mkdir(parents=True, exist_ok=True)

MISS_TOKENS = {"", "nan", "null", "none", "na", "n/a", "-", "--", "无", "未知", "暂无", "空",
               "?", "/", "*", "nil", "待补充", "未评级", " ", "　", ".", "#value!", "#n/a",
               "以审计报告为准", "见附表", "待核实"}
log = []
def note(m):
    log.append(m); print(m)

df = pd.read_csv(RAW)
# ---------- 与原 prep 完全一致的 主体/日期/标签/去重/隔离 (0-8) ----------
df["apply_id"] = df["apply_id"].astype(str).str.strip().str.upper()
df["cust_id"] = df["cust_id"].astype(str).str.replace(r"\s+", "", regex=True).str.upper()
valid_id = df["cust_id"].str.fullmatch(r"[0-9A-Z]{18}")
df = df[valid_id & ~df["cust_id"].str.contains(r"\*")].copy()

def parse_ad(v):
    s = str(v).strip()
    if not s: return pd.NaT
    if re.fullmatch(r"\d+", s):
        if len(s) in (6, 8):
            try: return pd.Timestamp(int(s[:4]), int(s[4:6]), int(s[6:8]) if len(s) == 8 else 1)
            except Exception: return pd.NaT
        n = float(s)
        if 40000 <= n <= 60000: return pd.Timestamp("1899-12-30") + pd.Timedelta(days=n)
        return pd.NaT
    s = re.sub(r"\s+\d{1,2}:\d{2}:\d{2}.*$", "", s).replace("年", "-").replace("月", "-").replace("日", "")
    s = re.sub(r"[/\.]", "-", s).rstrip("-")
    m = re.fullmatch(r"(\d{4})-(\d{1,2})(?:-(\d{1,2}))?", s)
    if m:
        try: return pd.Timestamp(int(m.group(1)), int(m.group(2)), int(m.group(3)) if m.group(3) else 1)
        except Exception: return pd.NaT
    m = re.fullmatch(r"(\d{1,2})-(\d{1,2})-(\d{4})", s)
    if m:
        try: return pd.Timestamp(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        except Exception: return pd.NaT
    m = re.fullmatch(r"(\d{1,2})-(\d{4})", s)
    if m:
        try: return pd.Timestamp(int(m.group(2)), int(m.group(1)), 1)
        except Exception: return pd.NaT
    return pd.NaT

df["_ad"] = df["apply_date"].astype(str).apply(parse_ad)
df = df[df["_ad"].notna()].copy(); df["_ad"] = df["_ad"].dt.normalize()

flag_map = {"是": 1, "y": 1, "违约": 1, "1": 1, "1.0": 1, "否": 0, "n": 0, "正常": 0, "0": 0, "0.0": 0}
def norm_flag(v):
    if pd.isna(v): return np.nan
    return flag_map.get(str(v).strip().lower(), np.nan)
df["_flag"] = df["flag"].apply(norm_flag)
df = df[df["_flag"].notna()].copy(); df["_flag"] = df["_flag"].astype(int)
days = pd.to_numeric(df["overdue_days_obs"], errors="coerce")
df = df[~((df["_flag"] == 1) & (days < 30) | (df["_flag"] == 0) & (days >= 30))].copy()

# 原 8 特征清洗（与原 prep 一致）
def clean_numeric(col, lo=None, hi=None):
    s = df[col].astype(str).str.strip()
    s = s.mask(s.map(lambda x: x.lower() in MISS_TOKENS))
    r = pd.to_numeric(s, errors="coerce")
    if lo is not None: r = r.where(r.between(lo, hi))
    return r
df["tax_rating"] = df["tax_rating"].astype(str).str.strip().str.upper().replace({"A级": "A"})
df.loc[~df["tax_rating"].isin(["A", "B", "C", "D", "M"]), "tax_rating"] = np.nan
for col, lo, hi in [("blacklist_flag", 0, 1), ("tax_arrears_flag", 0, 1), ("credit_score", 300, 900),
                    ("credit_query_cnt_3m", 0, 30), ("zero_declare_months", 0, 12), ("salary_pay_months", 0, 12)]:
    df[col] = clean_numeric(col, lo, hi)
df["overdue_cnt_24m"] = pd.to_numeric(df["overdue_cnt_24m"], errors="coerce")

FEATURES8 = ["overdue_cnt_24m", "credit_score", "credit_query_cnt_3m", "blacklist_flag",
             "tax_arrears_flag", "tax_rating", "zero_declare_months", "salary_pay_months"]
KEEP_COLS = FEATURES8 + ["_flag"]
df["_blank"] = df[KEEP_COLS].isna().sum(axis=1)
df = df.drop_duplicates().copy()
df = (df.sort_values(["_blank", "_ad"], ascending=[True, True])
        .drop_duplicates("apply_id", keep="first").sort_values("_ad"))

def period(d):
    m = d.month
    return "train" if m <= 6 else ("dev" if m <= 9 else "oot")
df["_period"] = df["_ad"].apply(period)
df["_rank_earliest"] = df.groupby("cust_id")["_ad"].rank(method="first", ascending=True)
earliest_period = df.loc[df["_rank_earliest"] == 1].set_index("cust_id")["_period"]
df["_keep_period"] = df["cust_id"].map(earliest_period)
df = df[df["_period"] == df["_keep_period"]].copy()

# ---------- 9. 新增 6 候选特征清洗（企业隔离后，不影响样本选择） ----------
def _is_miss(v):
    if pd.isna(v): return True
    return str(v).strip().lower() in MISS_TOKENS
def _num(s):
    return pd.to_numeric(s.astype(str).str.strip().mask(s.astype(str).str.strip().map(_is_miss)), errors="coerce")
def clean_money(s):
    s = s.astype(str).str.strip().str.replace(r"[￥¥$€]", "", regex=True).str.replace(",", "", regex=True)
    s = s.mask(s.astype(str).str.strip().map(_is_miss))
    def conv(x):
        if pd.isna(x): return np.nan
        x = str(x).strip().lower()
        m = re.fullmatch(r"([\d.]+)(万|亿|w)?", x)
        if m:
            v = float(m.group(1)); u = m.group(2)
            if u in ("万", "w"): return v * 10000.0
            if u == "亿": return v * 1e8
            return v
        return np.nan
    return s.map(conv)
def clean_ratio01(s):
    # 0~1 比例：35%->0.35, 35->0.35, 3500->0.35；负值按绝对值同规则
    s = s.astype(str).str.strip().mask(s.astype(str).str.strip().map(_is_miss))
    def conv(x):
        if pd.isna(x): return np.nan
        x = str(x).strip()
        pct = x.endswith("%")
        x = x.rstrip("%")
        try: v = float(x)
        except Exception: return np.nan
        if pct: v = v / 100.0
        else:
            a = abs(v)
            if a > 1 and a <= 100: v = v / 100.0
            elif a > 100: v = v / 10000.0
        return v
    return s.map(conv)
def clean_ratio_x(s):
    # 倍数（如流动比率）：120%->1.2，其余按原数值
    s = s.astype(str).str.strip().mask(s.astype(str).str.strip().map(_is_miss))
    def conv(x):
        if pd.isna(x): return np.nan
        x = str(x).strip()
        pct = x.endswith("%")
        x = x.rstrip("%")
        try: v = float(x)
        except Exception: return np.nan
        return v / 100.0 if pct else v
    return s.map(conv)

df["debt_ratio"] = clean_ratio01(df["debt_ratio"])
df["gross_margin"] = clean_ratio01(df["gross_margin"])
df["current_ratio"] = clean_ratio_x(df["current_ratio"])
df["acct_open_months"] = _num(df["acct_open_months"]).where(_num(df["acct_open_months"]) >= 0)
df["tax_late_declare_cnt"] = _num(df["tax_late_declare_cnt"]).where(_num(df["tax_late_declare_cnt"]) >= 0)
ta = clean_money(df["total_asset"])
ta = ta.where(ta >= 0)  # 资产不为负
df["total_asset"] = np.log1p(ta)  # 取对数
note("[9] 新增6候选已清洗: debt_ratio, current_ratio, acct_open_months, tax_late_declare_cnt, gross_margin, total_asset(log1p)")

FEATURES14 = FEATURES8 + ["debt_ratio", "current_ratio", "acct_open_months", "tax_late_declare_cnt",
                          "gross_margin", "total_asset"]

# ---------- 10. 输出切分（14 特征） ----------
out_cols = FEATURES14 + ["flag", "cust_id", "apply_date"]
df["flag"] = df["_flag"].astype(int)
df["apply_date"] = df["_ad"].dt.strftime("%Y-%m-%d")
for p in ["train", "dev", "oot"]:
    sub = df[df["_period"] == p][out_cols].reset_index(drop=True)
    sub.to_csv(OUT / f"{p}.csv", index=False)
    bad = int(sub["flag"].sum())
    note(f"[10] {p}: {len(sub)} 行, 坏样本 {bad}, 坏率 {bad/len(sub):.4f}")

train = pd.read_csv(OUT / "train.csv"); dev = pd.read_csv(OUT / "dev.csv"); oot = pd.read_csv(OUT / "oot.csv")
print("\n=== v2 切分校验 ===")
print("train/dev 企业重叠:", len(set(train.cust_id) & set(dev.cust_id)),
      "| train/oot:", len(set(train.cust_id) & set(oot.cust_id)),
      "| dev/oot:", len(set(dev.cust_id) & set(oot.cust_id)))
print("train time:", train.apply_date.min(), "~", train.apply_date.max())
print("dev time:", dev.apply_date.min(), "~", dev.apply_date.max())
print("oot time:", oot.apply_date.min(), "~", oot.apply_date.max())
for c in FEATURES14:
    print(f"  {c}: train非空率 {1-train[c].isna().mean():.3f}")
with open(OUT / "cleaning_log_v2.txt", "w", encoding="utf8") as f:
    f.write("\n".join(log) + "\n")
print("\nwritten:", OUT)
