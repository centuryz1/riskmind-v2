# -*- coding: utf-8 -*-
"""DS1 贷前准入宽表 -> WOE-LR 评分卡样本：清洗、去重、标签核验、时间切分、企业隔离。"""
import re
import pandas as pd
import numpy as np
from pathlib import Path

CASE = Path(".")
RAW = CASE / "inputs/dataset.csv"
OUT = CASE / "workspace" / "ds1_clean"
OUT.mkdir(parents=True, exist_ok=True)

MISS_TOKENS = {"", "nan", "null", "none", "na", "n/a", "-", "--", "无", "未知", "暂无", "空",
               "?", "/", "*", "nil", "待补充", "未评级", " ", "　", "."}

log = []


def note(msg):
    log.append(msg)
    print(msg)


df = pd.read_csv(RAW)
note(f"[0] 读取原始宽表: {len(df)} 行 x {df.shape[1]} 列")

# ---------- 1. 主体与申请编号规范化 ----------
df["apply_id"] = df["apply_id"].astype(str).str.strip().str.upper()
df["cust_id"] = df["cust_id"].astype(str).str.replace(r"\s+", "", regex=True).str.upper()
note(f"[1] apply_id/cust_id 去空白、转大写")

# ---------- 2. 无法核验主体剔除 ----------
valid_id = df["cust_id"].str.fullmatch(r"[0-9A-Z]{18}")
masked = df["cust_id"].str.contains(r"\*")
n_before = len(df)
df = df[valid_id & ~masked].copy()
note(f"[2] 剔除无法核验主体(掩码/非18位): {n_before} -> {len(df)} (剔除 {n_before-len(df)})")

# ---------- 3. 申请日期解析与剔除 ----------
def parse_ad(v):
    s = str(v).strip()
    if not s:
        return pd.NaT
    if re.fullmatch(r"\d+", s):
        if len(s) in (6, 8):
            try:
                return pd.Timestamp(int(s[:4]), int(s[4:6]), int(s[6:8]) if len(s) == 8 else 1)
            except Exception:
                return pd.NaT
        n = float(s)
        if 40000 <= n <= 60000:
            return pd.Timestamp("1899-12-30") + pd.Timedelta(days=n)
        return pd.NaT
    s = re.sub(r"\s+\d{1,2}:\d{2}:\d{2}.*$", "", s)
    s = s.replace("年", "-").replace("月", "-").replace("日", "")
    s = re.sub(r"[/\.]", "-", s).rstrip("-")
    m = re.fullmatch(r"(\d{4})-(\d{1,2})(?:-(\d{1,2}))?", s)
    if m:
        try:
            return pd.Timestamp(int(m.group(1)), int(m.group(2)), int(m.group(3)) if m.group(3) else 1)
        except Exception:
            return pd.NaT
    m = re.fullmatch(r"(\d{1,2})-(\d{1,2})-(\d{4})", s)
    if m:
        try:
            return pd.Timestamp(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        except Exception:
            return pd.NaT
    m = re.fullmatch(r"(\d{1,2})-(\d{4})", s)
    if m:
        try:
            return pd.Timestamp(int(m.group(2)), int(m.group(1)), 1)
        except Exception:
            return pd.NaT
    return pd.NaT


df["_ad"] = df["apply_date"].astype(str).apply(parse_ad)
n_before = len(df)
df = df[df["_ad"].notna()].copy()
df["_ad"] = df["_ad"].dt.normalize()
note(f"[3] 申请日期解析失败剔除: {n_before} -> {len(df)} (剔除 {n_before-len(df)})")

# ---------- 4. 标签规范化与逾期冲突剔除 ----------
flag_map = {"是": 1, "y": 1, "违约": 1, "1": 1, "1.0": 1,
            "否": 0, "n": 0, "正常": 0, "0": 0, "0.0": 0}
def norm_flag(v):
    if pd.isna(v):
        return np.nan
    s = str(v).strip().lower()
    return flag_map.get(s, np.nan)

df["_flag"] = df["flag"].apply(norm_flag)
n_before = len(df)
df = df[df["_flag"].notna()].copy()
df["_flag"] = df["_flag"].astype(int)
note(f"[4] 剔除标签无法判读(缺失/非0-1): {n_before} -> {len(df)} (剔除 {n_before-len(df)})")

# 逾期冲突：flag 与 overdue_days_obs>=30 保持一致；冲突剔除，不补标
days = pd.to_numeric(df["overdue_days_obs"], errors="coerce")
conflict = (df["_flag"] == 1) & (days < 30) | (df["_flag"] == 0) & (days >= 30)
n_before = len(df)
df = df[~conflict].copy()
note(f"[5] 剔除与 overdue_days_obs>=30 冲突的标签: {n_before} -> {len(df)} (剔除 {int(conflict.sum())})")

# ---------- 5. 特征清洗 ----------
def clean_numeric(col, lo=None, hi=None):
    s = df[col].astype(str).str.strip()
    s = s.mask(s.map(lambda x: x.lower() in MISS_TOKENS))
    return pd.to_numeric(s, errors="coerce")

df["tax_rating"] = df["tax_rating"].astype(str).str.strip().str.upper().replace({"A级": "A"})
df.loc[~df["tax_rating"].isin(["A", "B", "C", "D", "M"]), "tax_rating"] = np.nan
note(f"[5a] tax_rating 归一(A级->A, 非法->缺失)")

for col, lo, hi in [("blacklist_flag", 0, 1), ("tax_arrears_flag", 0, 1),
                    ("credit_score", 300, 900), ("credit_query_cnt_3m", 0, 30),
                    ("zero_declare_months", 0, 12), ("salary_pay_months", 0, 12)]:
    s = clean_numeric(col)
    if lo is not None:
        s = s.where(s.between(lo, hi))
    df[col] = s
df["overdue_cnt_24m"] = pd.to_numeric(df["overdue_cnt_24m"], errors="coerce")
note(f"[5b] 数值特征缺失/越界置NaN")

FEATURES = ["overdue_cnt_24m", "credit_score", "credit_query_cnt_3m", "blacklist_flag",
            "tax_arrears_flag", "tax_rating", "zero_declare_months", "salary_pay_months"]

# ---------- 6. apply_id 去重（同一申请保留信息最完整一条） ----------
KEEP_COLS = FEATURES + ["_flag"]
df["_blank"] = df[KEEP_COLS].isna().sum(axis=1)
# 先删整行重复
n_before = len(df)
df = df.drop_duplicates().copy()
note(f"[6] 整行重复剔除: {n_before} -> {len(df)} (剔除 {n_before-len(df)})")
df = (df.sort_values(["_blank", "_ad"], ascending=[True, True])
        .drop_duplicates("apply_id", keep="first")
        .sort_values("_ad"))
note(f"[6] apply_id 去重后: {len(df)} 行, {df['apply_id'].nunique()} 唯一申请")

# ---------- 7. 时间切分 ----------
def period(d):
    m = d.month
    if m <= 6:
        return "train"
    if m <= 9:
        return "dev"
    return "oot"

df["_period"] = df["_ad"].apply(period)

# ---------- 8. 企业隔离（跨期企业仅保留最早出现那一段） ----------
df["_rank_earliest"] = df.groupby("cust_id")["_ad"].rank(method="first", ascending=True)
# 每企业最早申请所在整体区间
earliest_period = df.loc[df["_rank_earliest"] == 1].set_index("cust_id")["_period"]
df["_keep_period"] = df["cust_id"].map(earliest_period)
n_before = len(df)
df = df[df["_period"] == df["_keep_period"]].copy()
note(f"[8] 企业隔离(跨期企业只留最早段): {n_before} -> {len(df)} (剔除 {n_before-len(df)})")

# ---------- 9. 输出切分文件 ----------
out_cols = FEATURES + ["flag", "cust_id", "apply_date"]
df["flag"] = df["_flag"].astype(int)
df["apply_date"] = df["_ad"].dt.strftime("%Y-%m-%d")

split_map = {"train": "2025-01~06 训练", "dev": "2025-07~09 开发验证", "oot": "2025-10~12 独立OOT"}
for p in ["train", "dev", "oot"]:
    sub = df[df["_period"] == p][out_cols].reset_index(drop=True)
    path = OUT / f"{p}.csv"
    sub.to_csv(path, index=False)
    bad = int(sub["flag"].sum())
    note(f"[9] {split_map[p]}: {len(sub)} 行, 坏样本 {bad}, 坏率 {bad/len(sub):.4f}")

# 覆盖检查
train = pd.read_csv(OUT / "train.csv")
dev = pd.read_csv(OUT / "dev.csv")
oot = pd.read_csv(OUT / "oot.csv")
print("\n=== 切分覆盖校验 ===")
print("train cust_id 与 dev 重叠:", len(set(train.cust_id) & set(dev.cust_id)))
print("train cust_id 与 oot 重叠:", len(set(train.cust_id) & set(oot.cust_id)))
print("dev cust_id 与 oot 重叠:", len(set(dev.cust_id) & set(oot.cust_id)))
print("train time max:", train.apply_date.max(), "| dev min:", dev.apply_date.min(),
      "| dev max:", dev.apply_date.max(), "| oot min:", oot.apply_date.min())

with open(OUT / "cleaning_log.txt", "w", encoding="utf8") as f:
    f.write("\n".join(log) + "\n")
print("\nCleaning log written to", OUT / "cleaning_log.txt")
