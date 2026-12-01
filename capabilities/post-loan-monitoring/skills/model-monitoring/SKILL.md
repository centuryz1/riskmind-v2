---
name: model-monitoring
description: "执行模型上线后 PSI/CSI 分布稳定性监控、月度 AUC/KS 衰减追踪与 Vintage 账龄表分析。"
---

# 模型监控与稳定性分析

用于跟踪上线后评分卡或机器学习模型在时间维度上的特征漂移、分数漂移与效果衰减。

## 使用方法

通过 `dev_read` 读取本 Skill 后，在 `python_exec` 中加载 `<能力目录>/scripts/monitoring_tools.py`：

```python
mon = load_resource_script("<能力目录>/scripts/monitoring_tools.py")
psi = mon["compute_psi"](base_df["score"], curr_df["score"], bins=10)
csi = mon["compute_csi_table"](base_df, curr_df, features=["utilization", "income"])
monthly = mon["monthly_performance"](df, time_column="apply_date", target="bad", score_or_prob="score", higher_is_riskier=False)
vintage = mon["vintage_table"](vintage_df, cohort_col="loan_month", mob_col="mob", bad_col="is_bad")
```

## 解释规范

- PSI/CSI 参考阈值通常为 `<0.1` 稳定、`0.1–0.25` 轻微漂移、`>=0.25` 显著漂移，但最终处置须结合业务客群变化与季节性核实。
- 月度效果监控须注意最近月份是否已过完整表现期（Mature），若未成熟须显式标注，避免误判“坏率骤降”。
