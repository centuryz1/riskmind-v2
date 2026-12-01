# 科企贷演示 · 项目记忆与汇报口径

> 更新时间：2026-12-01 ｜ 数据：合成历史已放款申请 7200 笔 ｜ 状态：开发期收敛 + 独立 OOT 终验完成（用户已授权解封）

## 1. 项目背景与口径
- **业务**：科技型中小企业信用贷款（科企贷）。样本单位＝一笔已放款企业申请，预测时点＝申请日，特征全部取申请日快照。
- **标签**：`bad_30dpd_180d`，1＝放款后第 1–180 个自然日内至少一次达到 DPD≥30，0＝完整表现期内从未达到。观察截止 2026-11-30，**全量标签成熟**。
- **整体坏率**：7200 笔中 590 笔坏，8.19%。

## 2. 样本划分（按申请日，含首尾，三集合主体零重叠）
| 集合 | 时间区间 | 笔数 | 坏率 |
|---|---|---|---|
| Train | 2023-01-01~2024-06-30 | 4680 | 7.99% |
| Dev | 2025-01-01~2025-06-30 | 1296 | 9.03% |
| OOT | 2026-01-01~2026-05-31 | 1224 | 8.09% |

## 3. 核心入模特征（评分卡 14 个入模，主导 4 个）
- 主导：`cash_runway_months`（IV 0.9529，系数 -0.5512）、`operating_cash_margin_12m`（IV 0.8524，-0.3286）、`liability_to_asset_ratio`（IV 0.6759）、`receivable_turnover_days`（IV 0.5501）。
- 科创属性补充：`rd_expense_ratio_12m`、`confirmed_backlog_coverage`、`recurring_revenue_share`、`equity_funding_stage`、`valid_invention_patents`、`rd_employee_share`（IV 0.0086~0.1076，中小权重）。
- XGBoost gain 排序前四与评分卡一致（cash_runway 32.14 > operating_cash 21.33 > receivable_turnover 11.22 > liability_to_asset 10.56），两模型的变量选择互为验证。
- 说明：评分卡交付用 14 个特征；实验台的 5 折折内重选在 24 个候选池中自动选出 11 个（未选入专利数、研发人员占比、融资阶段），两种口径结论方向一致。

## 4. Dev / OOT 表现（工具实测）
| 模型 | Dev AUC | Dev KS | OOT AUC | OOT KS | OOT PSI |
|---|---|---|---|---|---|
| 评分卡 WOE-LR | 0.8139 | 0.4946 | 0.7550 | 0.4714 | 0.0317 |
| XGBoost | 0.8099 | 0.4676 | 0.7545 | 0.4338 | 0.0256 |

- Dev 头对头：ΔAUC(XGB−评分卡) = **-0.0040**，ΔKS = **-0.0270**，预测概率相关 0.9201 → XGBoost 未带来增量，且解释性更弱。
- OOT 头对头：ΔAUC = **-0.0005**，ΔKS = **-0.0376** → 跨期后两者 AUC 持平，评分卡 KS 更高。
- 衰减：评分卡 Dev→OOT ΔAUC -0.0589 / ΔKS -0.0233；XGBoost ΔAUC -0.0554 / ΔKS -0.0338。
- 稳定性：总分 PSI 评分卡 0.0317、XGBoost 0.0256，均 < 0.10（通过）；评分卡底层特征最大漂移 confirmed_backlog_coverage CSI 0.0646。
- 分档：OOT 最高十分位坏率 评分卡 24.39%（lift 3.02）、XGBoost 23.58%（lift 2.92）；最低十分位 1.63% / 0.00%。

## 5. 授信准入截断建议（OOT 实测口径）
- **建议主截断：分数 ≥ 572.6（约 80% 通过率）** → 通过 980 笔，通过客群坏率 **4.08%**，拦截坏样本 **59.6%**，拒绝客群坏率 24.18%。同名义通过率在 Dev 上为 573.03 分、通过坏率 4.53%，跨期一致性良好。
- 收紧档：≥ 586.2（70% 通过）→ 通过坏率 3.62%，拦截 68.7%。
- 放宽档：≥ 564.6（85% 通过）→ 通过坏率 5.09%，拦截 46.5%。
- 使用前提：截断基于合成数据的相对排序，仅演示方法；上线须用真实样本重估并通过坏率/收益双口径校验。

## 6. 实验台结论（受控变量）
- Champion：EXP01（5 折实体隔离折内重选，24 候选→11 入模），开发池 OOF AUC 0.79664、KS 0.4562，五条红线全通过（VIF 1.60、特征 PSI 0.0118、Train-Val Gap 0.0271、单调违规 0、负系数 0）。
- D01 上限拆解：HGB_d2_Raw 0.7930 < LR_All_WOE5 0.8055，交互/非线性增益为负；唯一正损失项是 selection_loss_gap +0.0089 → 提升方向在筛选策略，不在换模型。
- EXP02 特征精简（24→17 候选）：ΔAUC +0.0002，95%CI [-0.00023, +0.00069] 跨零、入模集合完全相同 → 未检出显著差异，已 discarded，不替换 Champion。
- EXP02-DIAG 表现问题排查（diagnostic，不重跑模型）：全局 ΔAUC +0.0002 / ΔKS -0.0002 不显著；被剔除 7 特征最大 Train-Dev PSI 0.0149（equipment_investment_12m）、分类变量 origination_channel 漂移 0.0042，入模 11 特征最大 PSI 0.0142，均 <0.10 无漂移；7 维度切片（季度/行业/区域/渠道/融资阶段/企业年龄）ΔKS 绝对值均 <0.013，最负向切片 business_age(19.6~25.8年]、n=84 的 ΔKS -0.0128，paired bootstrap 2000 次修正后 -0.0061、95%CI [-0.038, 0.000] 跨零，其余负向切片亦全不显著 → 确认 EXP02 被 discarded 是因未检出显著差异且未取得稳定增益，而非性能退化，决策在切片层面稳健。

## 7. 未决与限制
- OOT 仅 1224 笔、坏样本 99 笔，单季度窗口，指标置信区间较宽；未做多窗口回测。
- 演示数据为合成样本，所有数字只证明流程与协议有效，不代表真实业务表现。
- 特征稳定性仅用整体 PSI/CSI 观察，未做月度监控与模型衰减看板（可下一阶段用 model-monitoring 技能补）。
- 评分卡与 XGBoost 均未做概率校准评估（OOT 上 AUC/KS 达标，但概率口径未见校准曲线）。

## 8. 交付物索引
- 评分卡模型：`workspace/scorecard/models/fe275e15…/5761f700…/`；报告 `workspace/scorecard/report_fe275e15.md`；刻度 `scorecard_scale_fe275e15.csv`；截断表 `strategy_cutoff_fe275e15.csv`
- XGBoost 模型：`workspace/xgboost/models/6688848b…/4ce05f41…/`；对照 `workspace/xgboost/scorecard-comparison.md` / `.json`
- 实验台：`workspace/research/review-report.md`；明细 `workspace/experiments/`（A/B/C 指标、bootstrap、PSI、分位对照、final_summary.json）
- 切分：`workspace/splits/train.csv|dev.csv|oot.csv`；特征筛查 `workspace/feature_screening.csv|.md`
