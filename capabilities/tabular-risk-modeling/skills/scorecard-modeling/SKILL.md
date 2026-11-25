---
name: scorecard-modeling
description: "训练、解释或调整二分类评分卡（WOE + Logistic Regression），适用于需要分箱、变量贡献和评分刻度的表格风险建模任务。"
---

# 评分卡建模

按用户的问题选择方法。先核实标签 1 的事件含义、特征的可用时点、主体和时间字段，以及哪些数据用于训练、开发验证和最终测试。已有明确口径和授权直接沿用；缺少会改变正确性的信息时再询问。

评分卡适合强调分箱解释和稳定评分刻度的任务。可依据数据选择分箱、变量筛选、正则化和验证方式；下面的分位分箱示例不规定所有任务都走同一流程，也不预设 IV、AUC 或 KS 的业务门槛。

实现配套脚本或准备最终评估时，阅读[数据与模型契约](../../references/modeling-contract.md)。脚本提供训练期拟合的分箱、平滑 WOE、LR、JSON 模型和评分刻度，拒绝明显的标签/主体/时间入模与划分重叠。分箱、编码和变量筛选均只在训练数据上拟合；使用交叉验证时，在每个训练折内重新拟合。

通过 `dev_read` 读取资源。能力根目录是本文件所在目录向上两级的目录；根据当前 Skill 的绝对路径定位它。资源只读，任务代码和成果保存到项目 `workspace/`。在 `python_exec` 中调用：

```python
recipe = load_resource_script("<能力目录>/scripts/train_scorecard.py")
result = recipe["train"](
    CASE_ROOT / "inputs/raw/train.csv",
    CASE_ROOT / "inputs/raw/validation.csv",
    target="bad",
    features=["utilization", "income", "sector"],
    output_dir=CASE_ROOT / "workspace/models/scorecard-v1",
    id_column="customer_id",
    time_column="observed_at",
    params={"bins": 5, "C": 1.0, "base_score": 600, "pdo": 20, "good_bad_odds": 20},
)
```

将示例路径、字段和参数替换为已核实的项目口径。数值分箱端点与分类映射保存在训练期预处理里；未知分类使用中性 WOE 0。检查稀疏分箱、缺失分组和系数方向是否支持解释；需要监督分箱、单调约束或特征选择时，在项目中适配代码并重新验证。

开发验证可以支持选择新版本，每个版本使用新的输出目录。模型文件、预处理与清单保存并生成 SHA256 后，再对独立测试数据调用 `shared.py` 中的 `evaluate`。测试结果用于最终报告，不能反馈到本轮调参。

`shared.predict(model_dir, frame)` 返回标签 1 的概率；`shared.score(model_dir, frame)` 返回评分，高事件概率对应低分。报告使用实际计算的开发和测试指标、输入与模型校验和，以及尚未验证的业务假设。合成示例的入口是 [demo.py](../../scripts/demo.py)。
