---
name: xgboost-modeling
description: "训练、比较或解释 XGBoost 二分类模型，适用于存在非线性、变量交互或高维特征的表格风险分析。"
---

# XGBoost 建模

围绕项目目标选择特征和实验。核实标签 1 的含义、特征可用时点、主体和时间字段；沿用已确定的数据划分，区分开发验证与最终测试。业务口径未确定且影响正确性时再向用户澄清。

XGBoost 可以学习非线性与变量交互。根据样本量、类别比例、时间稳定性和解释需求决定复杂度、正则化、早停、校准及比较方案，不要求固定的实验数量或唯一建模路径。

使用配套脚本或准备最终评估时，阅读[数据与模型契约](../../references/modeling-contract.md)。脚本仅在训练集拟合缺失填充与分类映射，训练真实 Booster 并保存 JSON；不使用最终测试进行训练或参数选择。交叉验证中的预处理同样必须在每个训练折内拟合。

## 项目化交付与评分卡对照

需要可恢复的基线交付、经验卡生成或与评分卡同口径对比时，加载 `<能力目录>/scripts/xgboost_project.py` 到 `xgb_proj`：
1. 调用 `xgb_proj["record_scope"](CASE_ROOT, terms)` 记录口径拿到 `revision` 并准备 `workspace/` 下的开发训练/验证切分。
2. 单独调用 **`deliver_xgboost_baseline`**，传入 `fit: {revision, trainPath, validationPath, features}` 完成训练、冻结、核验并交付经验卡；若已通过 `xgb_proj["baseline"]` 冻结则直接调用。
3. 需要对比同验证集上的评分卡基线时，调用 `xgb_proj["compare_with_scorecard"](CASE_ROOT)` 生成 `workspace/xgboost/scorecard-comparison.json` 与 `.md`。
4. 需要评估独立 OOT 与 PSI 稳定性时，调用 `xgb_proj["evaluate_oot"](CASE_ROOT, revision, oot_path)`。

续做时从 `xgb_proj["resume"](CASE_ROOT)["revision"]` 取当前口径，逐笔预测路径以核验回执为准。逐笔文件使用 `actual_label` 与 `bad_probability`。同样本对照 JSON 的 `development_risk_deciles` 含两个模型的 Dev 分档。独立 OOT 分档可将回执的 `prediction_path` 读为 DataFrame，再调用同目录 `shared.py` 的 `prediction_risk_deciles`，第 1 档风险最高。

## 独立训练脚本

使用 `dev_read` 读取只读能力资源。本文件所在目录向上两级是能力根目录，根据 Skill 的绝对路径定位脚本。在 `python_exec` 中运行：

```python
recipe = load_resource_script("<能力目录>/scripts/train_xgboost.py")
result = recipe["train"](
    CASE_ROOT / "inputs/raw/train.csv",
    CASE_ROOT / "inputs/raw/validation.csv",
    target="bad",
    features=["utilization", "income", "sector"],
    output_dir=CASE_ROOT / "workspace/models/xgboost-v1",
    id_column="customer_id",
    time_column="observed_at",
    params={"n_estimators": 80, "max_depth": 3, "learning_rate": 0.08},
)
```

用核实后的路径和字段替换示例。`params` 支持可选 `scale_pos_weight`（正样本加权）与 `early_stopping_rounds`（显式早停），训练后额外保存特征重要度到 `xgboost_details.json`。当前脚本是轻量基线：数值用训练中位数填充，分类用训练映射编码，缺失与未知分类分别回退到 1 和 0。序号编码会引入分类顺序；需要原生分类、独热编码或不平衡深度调优时，把适配代码保存到项目 `workspace/` 并验证，不修改通用 Agent 核心。

使用开发验证判断是否值得增加实验，对比评分卡时保持相同样本和指标口径。新实验保存到新目录，避免覆盖冻结模型。保存模型、预处理和清单及其 SHA256 后，通过 `shared.evaluate` 对独立测试数据评估。

`shared.predict(model_dir, frame)` 从已保存 Booster 与预处理返回标签 1 的概率。解释和报告应结合实际指标、变量关系、样本外稳定性与已知限制，避免把合成数据表现说成业务结果。[demo.py](../../scripts/demo.py) 可运行同一划分下的评分卡和 XGBoost 演示。

## 与实验主控台协同（上限摸底与受控对照）

当 XGBoost 用于**信号上限摸底**或与评分卡进行**同折同口径控制变量对照**时，可加载 `<能力目录>/scripts/experiment_engine.py` 调用 `decompose_ceiling` 与 `paired_cluster_bootstrap`，并通过 `research_record_experiment` 将结果写入项目实验台总账（`kind="diagnostic"` 用于天花板拆解，`kind="ablation"` 用于受控树参/特征实验），确保与评分卡共享同一把评估尺子和防泄露红线。
