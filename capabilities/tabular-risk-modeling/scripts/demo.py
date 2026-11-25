"""Reproducible synthetic demonstration; no business data or preclaimed metrics."""
from __future__ import annotations
import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

import shared
import train_scorecard
import train_xgboost


def run(output_dir: str | Path) -> dict:
    output = shared.empty_output(output_dir)
    data = output / "data"
    data.mkdir(parents=True)
    rng = np.random.default_rng(42)
    n = 1200
    utilization = rng.uniform(0, 1, n)
    income = rng.lognormal(9.8, 0.5, n)
    late_count = rng.poisson(0.7, n)
    sector = rng.choice(["trade", "services", "industry"], n)
    linear = -2.8 + 3.1 * utilization + 0.65 * late_count - 0.55 * (np.log(income) - 9.8) + 0.35 * (sector == "trade")
    frame = pd.DataFrame({"customer_id": [f"synthetic-{i:05d}" for i in range(n)],
                          "observed_at": pd.date_range("2020-01-01", periods=n).astype(str),
                          "utilization": utilization, "income": income, "late_count": late_count, "sector": sector,
                          "defaulted": rng.binomial(1, 1 / (1 + np.exp(-linear)))})
    frame.loc[rng.random(n) < 0.06, "income"] = np.nan
    frame.loc[1100:1120, "sector"] = "new-sector"
    parts = {"train": frame.iloc[:720], "validation": frame.iloc[720:960], "test": frame.iloc[960:]}
    splits = {}
    for name, part in parts.items():
        path = data / f"{name}.csv"
        part.to_csv(path, index=False)
        splits[name] = {"path": str(path), "sha256": shared.sha256_file(path), "rows": len(part)}
    models = {}
    features = ["utilization", "income", "late_count", "sector"]
    for name, trainer in (("scorecard", train_scorecard), ("xgboost", train_xgboost)):
        model = trainer.train(splits["train"]["path"], splits["validation"]["path"], "defaulted", features, output / name,
                              id_column="customer_id", time_column="observed_at")
        model["test"] = shared.evaluate(model["model_dir"], splits["test"]["path"], "defaulted")
        models[name] = model
    summary = {"synthetic": True, "seed": 42, "splits": splits, "models": models}
    shared.write_json(output / "summary.json", summary)
    lines = ["# 评分卡与 XGBoost 合成数据示例", "", "固定种子 42；训练 720 行，开发验证 240 行，最终测试 240 行；两类模型使用相同划分。", "",
             "| 模型 | 开发验证 AUC | 开发验证 KS | 最终测试 AUC | 最终测试 KS |", "| --- | ---: | ---: | ---: | ---: |"]
    for name, model in models.items():
        val, test = model["validation_metrics"], model["test"]["metrics"]
        lines.append(f"| {name} | {val['auc']:.6f} | {val['ks']:.6f} | {test['auc']:.6f} | {test['ks']:.6f} |")
    lines += ["", "模型、预处理与清单已保存并校验；测试预测来自重新加载的模型。", "", "这些数值由合成数据实际计算，只说明示例可运行，不代表业务表现或生产验收。", "", "## 冻结模型 SHA256", ""]
    lines += [f"- {name}: `{model['model_sha256']}`" for name, model in models.items()]
    (output / "report.md").write_text("\n".join(lines) + "\n", encoding="utf8")
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train, save, load and evaluate two synthetic models")
    parser.add_argument("--output", required=True)
    result = run(parser.parse_args().output)
    print(json.dumps({name: model["test"]["metrics"] for name, model in result["models"].items()}, ensure_ascii=False, indent=2))
