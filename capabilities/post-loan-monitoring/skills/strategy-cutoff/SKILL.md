---
name: strategy-cutoff
description: "评估审批分数阈值 Cutoff 表（通过率、通过坏率、拒绝坏率、捕获率）以及新旧策略 Swap-in/Swap-out 矩阵。"
---

# 审批阈值与策略切换分析

用于基于已有评分或坏账概率制定准入阈值，或对比新旧模型/规则切换后的客群变化。

## 使用方法

在 `python_exec` 中加载 `<能力目录>/scripts/monitoring_tools.py`：

```python
mon = load_resource_script("<能力目录>/scripts/monitoring_tools.py")
cuts = mon["cutoff_table"](df["bad"], df["score"], bins=10, higher_is_better=True)
swap = mon["swap_set_matrix"](df["bad"], old_decision=df["old_pass"], new_decision=df["new_pass"])
```

## 解释规范

- 对评分卡分数，`higher_is_better=True`（分数越高越安全）；对违约概率 `bad_probability`，应传 `higher_is_better=False`。
- `swap_set_matrix` 中 `1=通过`、`0=拒绝`；分析策略收益时应重点对比 `swap_in`（新增通过）与 `swap_out`（新增拒绝）的实测坏率差异。
- 涉及真实客群拒绝推论（Reject Inference）或未放款样本标签缺失时，须明确说明样本仅包含已放款可观测样本的限制。
