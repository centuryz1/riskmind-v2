# 控制变量实验总账与风控评审报告（科企贷-演示）

> 生成时间：2026-12-01T16:07:22.541Z ｜ 评估协议：v1（主指标 `oof_auc`，独立 OOT 已解封）

## 1. 生产硬红线清单

| 规则 | 类别 | 表达式 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| 100% 严格单调分箱 | interpretability | `non_monotonic_count == 0` | 生效 | 入模数值特征须满足严格单调分箱，杜绝锯齿或 U 型过拟合 |
| 0 负系数约束 | interpretability | `neg_coef_count == 0` | 生效 | 逻辑回归评分卡入模系数须与 WOE 风险方向保持一致，禁止负系数反转 |
| 共线性红线 (VIF <= 5) | stability | `max_vif <= 5` | 生效 | 入模特征最大方差膨胀因子不超过 5.0，防止权重互相抵消 |
| 特征稳定性红线 (PSI < 0.10) | stability | `max_feature_psi < 0.1` | 生效 | 所有入模特征跨期最大 PSI 须小于 0.10 |
| 过拟合泛化红线 (Train-Val Gap <= 0.05) | performance | `train_val_gap <= 0.05` | 生效 | 训练与验证区分度落差须控制在 0.05 以内 |

## 2. 全链路控制变量实验总账

| 版本 | 父节点 | 类型 | 控制轴 | 关键改动 | 主指标 | 相对父节点 Δ | Critic 审计 | 决策 |
| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |
| EXP01 ★ | - | anchor | eval_protocol | 开发池 = Train(4680) + Dev(1296) = 5976 笔；StratifiedGroupKFold(5折, groups=customer_id, seed=42) 实体零重叠，WOE 分箱(tree, 5箱, 平滑0.5)与 L1筛选+VIF裁剪+L2非负重拟合全部在折内完成；24 个全量业务候选特征入池，折内自动选出 11 个；独立 OOT 未参与。 | 0.7966 | - | ✓ 通过 | promoted |
| D01 | EXP01 | diagnostic | model | 沿用 EXP01 完全相同的 5 折实体隔离折（同 df/target/id_column/n_splits/seed），只换模型族做拆解：HGB_d2_Raw(原始编码深度2) → HGB_d1_WOE5(WOE5箱深度1) → LR_All_WOE5(全特征L2) → LR_Sparse(锚点折内重选OOF概率直接代入，不重跑)。 | - | - | ✓ 通过 | diagnostic_done |
| EXP02 | EXP01 | ablation | features | 对 EXP01 的 24 个候选特征池做一次特征轴精简：剔除 train 上 |r|≥0.5 的高共线冗余 4 个(employee_count、equipment_investment_12m、requested_amount 与 revenue_12m 重复；rd_employee_share 与 rd_expense_ratio_12m r=0.66) + IV<0.02 的低区分度 3 个(valid_invention_patents 0.0167、origination_channel 0.0173、requested_tenor_months 0.0078)，共留 17 个；高漂移剔除项为空(实测 Train-Dev 最大 PSI 0.0149<0.10)。折数、折内重选管线、正则可调参数全部保持不变。 | 0.7969 | +0.0002 | ⚠ 告警(1) | discarded |
| EXP02-DIAG | EXP02 | diagnostic | features | 不重跑模型，仅对已保存的 EXP01(A_anchor_oof.npy) 与 EXP02(C_clean_oof.npy) 两份 OOF 概率做诊断拆解：(1) 全局与逐分档坏率对比；(2) 被剔除 7 特征的 Train-Dev/早-晚 PSI 与分类漂移；(3) 按季度、行业、区域、渠道、融资阶段、企业年龄 7 维度做切片 ΔKS 并取最负向切片做 paired cluster bootstrap（2000 次），校验显著性。 | - | - | ✓ 通过 | diagnostic_done |

## 3. 当前研究基准（Champion）

实验台选择用于后续研究；冻结模型及独立 OOT 验证以模型项目回执为准。

- **基准编号**：`EXP01` — A · 锚点：5折实体隔离折内重选 WOE-LR OOF 基线
- **验证假设**：在实体隔离 + 折内重选的严格协议下，WOE-LR 评分卡在开发池上应达到 OOF AUC 约 0.78~0.80，且单调性、负系数、VIF、PSI、Train-Val Gap 五条红线全部通过，可作为后续单变量对照的稳定锚点。
- **Critic 体检**：零泄露 · 全红线通过（红线 5/5）
- **核心指标**：`oof_auc=0.7966` · `oof_ks=0.4562` · `group_auc=0.7980` · `top10_lift=3.9281` · `top5_lift=4.4369` · `train_val_gap=0.0271` · `worst_slice_ks=0.4424` · `slice_ks_std=0.0382` · `feature_count=11.0000` · `max_vif=1.5988` · `max_feature_psi=0.0118` · `non_monotonic_count=0.0000` · `neg_coef_count=0.0000` · `band_monotonicity_violations=1.0000` · `folds=5.0000` · `dev_pool_rows=5976.0000` · `dev_pool_bad_rate=0.0822`
- **晋升依据**：初始基准锚点自动确立为 Champion

## 4. 证据绑定认知与已证伪反模式

### 已验证结论
- **科企贷违约信号由现金流/现金跑道/杠杆/应收周转主导，科创指标为边际补充**（证据：EXP01, EXP02）：证据：EXP01 在 5 折实体隔离 + 折内 WOE/筛选/拟合全闭环下，从 24 个候选自动稳定选出 11 个入模特征，其中区分度排序稳定为 operating_cash_margin_12m(单变量 IV 0.79) > cash_runway_months(0.78) > liability_to_asset_ratio(0.59) > receivable_turnover_days(0.50)，且这 4 个在 EXP02 的独立重选中再次全部入选。科创类指标（rd_expense_ratio_12m IV 0.05、confirmed_backlog_coverage 0.06、recurring_revenue_share 0.06）以中小权重进入模型；valid_invention_patents(IV 0.017) 与 rd_employee_share 在任何一折都未被选入。含义：科企贷的违约信号主要由「短期偿付能力 + 杠杆 + 回款效率」驱动，科创属性是补充性评分维度而非主导因素，演示与授信解释时应按此权重定位，不应把专利数当作核心判别变量。
- **科企贷总体中树模型交互无增益，AUC 损失集中在折内特征筛选（+0.0089）**（证据：D01, EXP01）：证据：D01 在同一批 5 折上拆解，HGB_d2_Raw(原始编码、深度2、含交互) OOF AUC 0.7930 反而低于 LR_All_WOE5 0.8055，interaction_and_bin_gap = -0.0029、linearity_gap = -0.0097，均为负；而 LR_Sparse(EXP01) 0.7966 相对 LR_All_WOE5 的 selection_loss_gap = +0.0089，是唯一为正的损失项，ceiling_reached = true，推荐动作 fix_selection_loss。含义：本项目提升空间不在模型族（树/交互不带来增益，与 XGBoost 基线对照结论一致），而在折内筛选强度；同时说明 WOE 线性评分卡对这个总体已接近可达上限，后续若追求增量应改筛选/正则策略或补充新数据源，而不是换复杂模型。
- **EXP02与锚点的全局和已检查切片未检出显著差异**（证据：EXP02-DIAG, EXP02, EXP01）：证据：EXP02-DIAG 在已保存的 EXP01/EXP02 两份 OOF 上诊断。(1) 全局 ΔAUC +0.0002、ΔKS -0.0002，paired bootstrap 95%CI [-0.00023, +0.00069] 跨零不显著；(2) 被剔除 7 特征最大 Train-Dev PSI 0.0149（equipment_investment_12m）、分类变量 origination_channel 漂移 0.0042，入模 11 特征最大 PSI 0.0142，全部远低于 0.10 红线，无漂移隐患；(3) 7 维度切片（季度/行业/区域/渠道/融资阶段/企业年龄）ΔKS 绝对值均 <0.013，最负向切片 business_age (19.6~25.8年] 仅 n=84、ΔKS -0.0128，paired bootstrap 修正后 -0.0061、95%CI [-0.038, 0.000] 跨零，其余负向切片亦全部不显著。结论：EXP02 被 discarded 是因『与锚点未检出显著差异、未取得稳定增益』，而非存在性能退化；已检查切片未检出显著退化，当前继续沿用 EXP01。

## 5. 核心诊断与评审图表

![开发验证 · ROC 与 KS](../../scratch/charts/001_scorecard-dev-roc-ks.png)
> 开发验证共 1,296 笔样本（坏样本 117 笔，占比 9.0%）；AUC = 0.814、KS = 0.495，前 34% 高风险样本累计捕获 79% 坏样本。

![开发验证 · 分档坏率与分数分布](../../scratch/charts/002_scorecard-dev-score-profile.png)
> 开发验证整体坏率 9.0%，最低分档（468–553）坏率 36.2% vs 最高分档 0.0%；若按 85% 通过率截断（≥565 分），通过客群坏率降至 5.2%（拦截 51% 坏样本）。

![模型解释 · 特征贡献与 WOE 分箱](../../scratch/charts/003_scorecard-dev-feature-diagnostics.png)
> 共入模 14 个特征，主导特征 cash_runway_months（IV = 0.953）；关注高 IV 变量 cash_runway_months, operating_cash_margin_12m（>0.50 需核查泄漏）

![上限拆解 · 模型差距归因](../../scratch/charts/004_ceiling-waterfall.png)
> HGB_d2 上限 AUC = 0.7930 vs 稀疏评分卡 AUC = 0.7966（总差距 -0.0037，交互/分箱 -0.0029，筛选损失 +0.0088）；建议优先修复稀疏筛选损失。

![科企贷 · EXP02 相对 EXP01 的受控实验](../../scratch/charts/005_experiment-forest.png)
> 共展示 1 项受控实验相对父节点的 oof_auc 变化，另含 1 个零增量基准锚点，其中 0 项 95% CI 不跨零（显著上升 0 项、显著下降 0 项）。 最大正向变化来自 EXP02（+0.0002），CI 跨零，尚未证实正向增益。

![独立 OOT · ROC 与 KS](../../scratch/charts/006_scorecard-oot-roc-ks.png)
> 独立 OOT（2026-01-01 至 2026-05-31）共 1,224 笔样本（坏样本 99 笔，占比 8.1%）；AUC = 0.755、KS = 0.471，前 21% 高风险样本累计捕获 65% 坏样本。 相对开发验证：ΔAUC = -0.059、ΔKS = -0.023。

## 6. 风控评审高频答辩 Q&A

- **为什么选 `EXP01`？**：该版本在评估协议 v1 下相对父节点严格控制变量推进，且通过全部生效红线校验。
- **如何防止过拟合与数据泄露？**：Critic 引擎强制核验折内重选（AP-10）、实体隔离与时间边界，并监控 Train-Val Gap 与时间切片稳定性。
- **哪些方案被淘汰及原因？**：`EXP02`（特征精简池与锚点统计等价：Δoof_auc=+0.0002，95% Cluster Bootstrap CI [-0.00023, +0.00069] 跨零，预测秩相关 0.9998，折内重选出的 11 个入模特征与 EXP01 完全相同（被剔除的 7 个候选从未被选入）。该实验证明的是「手工预筛冗余特征不带来增益」的等价性结论，而非更优模型，故不晋升，保留 EXP01 为 Champion；结论已沉淀为认知记录。）
