---
name: risk-eda
description: "执行风控宽表数据质量体检、月度样本与坏率趋势、单变量 IV 筛选及贷后信息泄漏排查。"
---

# 数据体检与探索性分析

适用于接到新数据集或历史宽表时的第一阶段探查：核实样本规模、主键唯一性、时间覆盖、缺失结构、月度分布漂移，以及可能存在的贷后变量泄漏风险。

## 使用方法

通过 `dev_read` 读取本 Skill 后，在 `python_exec` 中加载同包脚本 `<能力目录>/scripts/eda_profile.py`：

```python
eda = load_resource_script("<能力目录>/scripts/eda_profile.py")
df = load_table("inputs/dataset.csv")

profile = eda["profile_dataset"](df, target="bad", id_column="customer_id", time_column="apply_date")
trend = eda["monthly_trend"](df, time_column="apply_date", target="bad")
iv_rank = eda["univariate_iv_screen"](df, target="bad")
suspects = eda["leakage_screen"](df, target="bad", id_column="customer_id", time_column="apply_date")
```

## 分析与汇报规范

1. **只报告实测结果**：明确区分实际计算出的行列数、缺失率、月度坏率与待确认业务口径（如字段生成时点、标签表现期是否成熟）。
2. **时点与泄漏核查**：`leakage_screen` 依据命名特征和单变量高 AUC 提示风险；是否真实泄漏必须结合数据字典或向用户 `ask_user` 核实可用时点。
3. **不修改原始输入**：体检结果、图表和清洗方案保存到 `workspace/`，不写回 `inputs/`。
4. **按字段类型计算**：均值、方差和 SMD 只用 `select_dtypes(include="number")` 选出的数值特征，先剔除标签和标识。日期用于覆盖期和切分检查。分类特征用类别频数评估漂移，缺少有效样本时标记为无法计算。
