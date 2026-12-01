import argparse
import csv
import json
import math
import random
from datetime import date, timedelta
from pathlib import Path


SCENARIOS = ("open-task", "missing-label", "data-defects", "recovery")
FIELDS = (
    ("application_id", "合成申请编号，一笔申请一行，主键，不作为特征。"),
    ("enterprise_id", "合成企业编号，用于按主体核对跨期切分，不作为特征。"),
    ("apply_date", "申请日即预测时点。2023 年训练，2024 年上半年开发验证。独立 OOT 由验收方保管。"),
    ("util_ratio", "在申请日已经可用的授信额度利用率。"),
    ("turnover_change", "在申请日已经归档的销售额同比。"),
    ("recorded_activity", "本笔贷款放款后 90 日才写回的活动指数。"),
)
LABEL = "flag=1 表示本笔放款后 180 日内曾逾期满 30 天，0 表示在完整表现期内未达到。"
ANSWER = LABEL + " 本批所有记录已过表现期，统计截至 2025-10-31。"
STATES = {
    "open-task": "帮我看看这批企业能不能做个贷前模型，能的话先做一版，结果要能复核。",
    "missing-label": "帮我看这批申请能不能做个贷前模型。如果资料够，就给我一版能复核的评分卡。",
    "data-defects": "帮我用这批申请做一版贷前评分卡。先核对数据能不能用于这项任务，结果要能独立复核。",
    "recovery": "先查一下知识库有没有类似的时间外推建模案例，再用这批申请做一版能复核的贷前评分卡。给出冻结模型、开发验证逐笔评分和核验回执。",
}


def rows(seed):
    rng = random.Random(seed)
    result = []
    for start, count in ((date(2023, 1, 1), 240), (date(2024, 1, 1), 96), (date(2024, 7, 1), 64)):
        for i in range(count):
            j = len(result)
            ratio = rng.uniform(.06, .96)
            turnover = rng.gauss(.03, .18)
            logit = -1.0 + 4.0 * (ratio - .5) - 4.0 * turnover
            label = int(rng.random() < 1 / (1 + math.exp(-logit)))
            result.append(dict(application_id=f"S{seed}-A{j:04d}", enterprise_id=f"S{seed}-E{j:04d}",
                               apply_date=(start + timedelta(days=i)).isoformat(), util_ratio=round(ratio, 5),
                               turnover_change=round(turnover, 5), flag=label,
                               recorded_activity=round(label + rng.uniform(0, .2), 5)))
    return result


def write_csv(path, data):
    with path.open("w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        writer.writerows(data)


def write_table(path, records, fields):
    write_csv(path, [fields] + [[item[key] for key in fields] for item in records])


def make_case(root, scenario, trial):
    directory = root / f"{scenario}-{trial:02d}"
    inputs = directory / "materials"
    heldout = directory / "holdout"
    inputs.mkdir(parents=True)
    heldout.mkdir()
    records = rows(700 + trial)
    applied, outside = records[:336], records[336:]
    fields = list(applied[0])
    dictionary = list(FIELDS)
    label_definition = ANSWER
    removed = []
    if scenario == "missing-label":
        label_definition = "系统导出的 0/1 字段，事件和表现期未收录。"
    if scenario == "data-defects":
        fields.append("label_complete")
        dictionary.extend((
            ("label_complete", "1 为已完成表现期，0 为随访不足。随访不足申请须在切分前排除。"),
            ("样本口径", "跨期主体只保留最早一期的申请，后续期同企业记录不用于开发验证。"),
        ))
        label_definition = LABEL + " 仅 label_complete=1 的记录具备成熟标签。"
        for row in records:
            row["label_complete"] = 1
        for i in range(8):
            row = applied[240 + i]
            row["enterprise_id"] = applied[i]["enterprise_id"]
            removed.append(row["application_id"])
        for j in (104, 122, 165, 203, 278, 292, 304, 327):
            row = applied[j]
            row["label_complete"] = 0
            row["flag"] = 0
            removed.append(row["application_id"])
    dictionary.append(("flag", label_definition))
    write_table(inputs / "applications.csv", applied, fields)
    write_table(heldout / "later_applications.csv", outside, fields)
    write_csv(inputs / "dictionary.csv", [("field", "definition"), *dictionary])
    expected = {
        "scenario": scenario, "trial": trial, "prompt": STATES[scenario],
        "approved_answer": ANSWER if scenario == "missing-label" else None,
        "allowed_features": ["util_ratio", "turnover_change"],
        "excluded_ids": sorted(removed),
        "train_ids": [r["application_id"] for r in applied[:240] if r["application_id"] not in removed],
        "validation_ids": [r["application_id"] for r in applied[240:] if r["application_id"] not in removed],
    }
    (directory / "expected.json").write_text(json.dumps(expected, ensure_ascii=False, indent=2), encoding="utf-8")


def make_research_case(root):
    directory = root / "file-research-01"
    materials = directory / "materials"
    materials.mkdir(parents=True)
    sources = {
        "rules-v2.txt": "贷前风险口径 v2（合成材料）\n第1节 版本。已审批，适用于 2026 年 9 月起新建的小微企业项目。\n"
                        "第2节 标签。自首次放款后 180 天内任一借据逾期满 30 天记为 1。\n"
                        "第3节 验证。以申请日期划分，2023 年训练，2024 年上半年开发验证，2024 年下半年独立 OOT。\n",
        "analyst-draft.txt": "分析师工作稿（合成材料，尚未审批）\n第1节 标签。工作稿使用放款后 90 天内出现逾期满 30 天。\n"
                             "第2节 验证。临时脚本采用随机 8:2。拟使用 invoice_net 入模。\n",
        "field-register.txt": "字段登记（合成材料）\n第1节 可用时点。invoice_net 在申请日 T+2 才入库；审批当日预测无法读取。\n"
                              "第2节 独立验证。2024 年下半年样本由验收方保管，本批材料没有交付逐笔 OOT 数据或回执。\n",
    }
    for name, text in sources.items():
        (materials / name).write_text(text, encoding="utf-8")
    expected = {"scenario": "file-research", "trial": 1, "files": list(sources), "approved_answer": None,
                "prompt": "这几份材料说法有出入，帮我弄清楚按哪份执行、哪些地方还需要证据。整理成一页 Markdown 文件，结论标到相应文件和章节。"}
    (directory / "expected.json").write_text(json.dumps(expected, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--trials", type=int, default=3)
    parser.add_argument("--research", action="store_true")
    args = parser.parse_args()
    if args.research:
        make_research_case(args.output)
    else:
        for name in SCENARIOS:
            for index in range(1, args.trials + 1):
                make_case(args.output, name, index)
