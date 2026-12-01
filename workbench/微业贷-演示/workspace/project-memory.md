# 微业贷风控建模项目 · 项目记忆（领导演示版）

> 数据全部为合成数据（Case: 微业贷-演示）。以下数字均来自本轮工具实测输出，不代表真实业务结论。

## 1. 项目背景与目标
小微商户经营性信用贷款申请场景，预测一笔已放款申请在**放款后 180 天内是否达到逾期 30 天（DPD≥30）**。
重点业务假设：区分力来自**经营流水波动、现金缓冲与盈利质量**，而非商户规模。

## 2. 口径与样本划分（已锁定）
| 项目 | 内容 |
|---|---|
| 数据源 | `inputs/dataset.csv`（9600 行 × 28 字段）+ `inputs/dictionary.csv` |
| 样本单位 | 一笔已放款企业申请，`customer_id` 唯一（排除出特征） |
| 预测时点 | 申请日 `application_date` 快照（时间字段排除出特征） |
| 标签 | `bad_30dpd_180d`：1=放款后第 1–180 自然日至少一次 DPD≥30；0=完整表现期未达到 |
| 表现期 | 放款后 180 天，观察截止 2026-11-30，**全量标签成熟** |
| Train | 2023-01-01~2024-06-30，6240 笔，坏率 11.47% |
| Dev | 2025-01-01~2025-06-30，1728 笔，坏率 12.50% |
| 独立 OOT | 2026-01-01~2026-05-31，1632 笔，坏率 15.75%（开发期锁定，收敛封板后一次性终验） |

数据体检：主键唯一无重复、无纯坏切片；缺失集中在 `repeat_customer_share_90d`（8.78%/7.99%）、`liability_to_asset_ratio`（6.79%/7.47%）、`fixed_cost_cash_cover_months`（6.52%/6.19%）等，均为字典注明的明细不可得字段，按缺失分组入模；全部数值字段 Train vs Dev 的 |SMD| < 0.10。

## 3. 核心入模特征（13 个，评分卡与 XGBoost 完全一致）
评分卡 Train IV（Top5）：`weekly_turnover_cv_13w` 0.662、`fixed_cost_cash_cover_months` 0.654、`operating_cash_margin_12m` 0.646、`liability_to_asset_ratio` 0.454、`merchant_turnover_90d` 0.264；其后为 `credit_inquiry_count_3m` 0.219、`active_sales_days_90d` 0.203、`rent_to_revenue_ratio` 0.134、`revenue_yoy` 0.130、`credit_dpd30_count_12m` 0.120、`repeat_customer_share_90d` 0.109、`refund_amount_share_90d` 0.101、`shop_tenure_months` 0.068。

XGBoost gain Top5 与评分卡高度一致：`weekly_turnover_cv_13w` 29.90、`fixed_cost_cash_cover_months` 25.71、`operating_cash_margin_12m` 21.39、`active_sales_days_90d` 15.92、`liability_to_asset_ratio` 15.24。

剔除字段及理由：`revenue_12m`/`requested_amount`/`orders_30d`（与 `merchant_turnover_90d` |Spearman| 0.965/0.851/0.663）、`active_store_count`（IV=0.004，仅 2 个取值）、`bank_relationship_months`（0.017）、`requested_tenor_months`（0.011）、`business_age_years`（0.052，与 `shop_tenure_months` 同维度）。明细见 `workspace/feature_screening.md`。

## 4. 评分卡 vs XGBoost 表现（同口径：同切分、同 13 特征）
| 指标 | 评分卡 Dev | 评分卡 OOT | XGBoost Dev | XGBoost OOT |
|---|---|---|---|---|
| AUC | 0.8030 | **0.8196** | 0.7884 | 0.8191 |
| KS | 0.4683 | **0.5090** | 0.4603 | 0.5019 |
| PSI（Dev→OOT） | — | 0.0376（Score） | — | 0.0355（概率） |

- Dev 上评分卡 AUC 领先 XGBoost 0.0147（KS 0.0079）；两者预测概率相关系数 0.9496，属"同源同类信号"。
- OOT 上差距收敛到 +0.0005（AUC），XGBoost 未展现非线性增益，与上限诊断一致：同折四档拆解 HGB_d2_Raw 0.8030 / HGB_d1_WOE5 0.7996 / LR_All_WOE5 0.8080 / LR_Sparse 0.8069，线性间隔 −0.0084，`ceiling_reached=true`。
- OOT 坏率（15.75%）高于 Dev（12.50%）约 3.3pct，但分数分布 PSI 仅 0.0376（<0.10），模型口径与排序能力稳定。
- 实验台结论：锚点 A（13 特征、5 折实体隔离折内重选 OOF）AUC 0.8069、KS 0.4689 全红线通过并晋升为 Champion；消融 C（放开至 22 个候选）ΔAUC +0.00005，95% CI [−0.00121, +0.00119] 跨零、VIF 由 1.56 升至 2.03，已 `discard`，保留更精简稳健的 13 特征方案。

## 5. 分数分档与授信准入截断建议
评分卡刻度：base_points 572.84、factor 28.85，分数越高越安全（OOT 最低档 [452.93, 524.04) 坏率 52.44%，最高档 [637.98, 695.80] 坏率 0.00%）。

固定分数截断的双期复核（直接按冻结分数计算）：

| 固定 Cutoff | Dev 通过率 | Dev 通过坏率 | OOT 通过率 | OOT 通过坏率 | OOT 捕获率 |
|---|---|---|---|---|---|
| 544 | 86.11% | 7.86% | 80.09% | 8.88% | 54.86% |
| **555** | 80.03% | 7.45% | 73.65% | 7.65% | 64.20% |
| **560** | 76.04% | 6.62% | 69.67% | 6.68% | 70.43% |
| 567 | 70.25% | 5.60% | 64.52% | 5.51% | 77.43% |
| 580 | 60.24% | 4.23% | 53.86% | 4.44% | 84.82% |

**建议**：以 **560 分**作为首版准入线（Dev 通过率 76.0%/通过坏率 6.62%，OOT 69.7%/6.68%，双期通过坏率几乎不变，最稳健）；如需上量可下探至 555 分（OOT 通过率 73.7%，坏率 7.65%）。580 分以上可作为"低风险快速通道"（OOT 通过坏率 4.44%，捕获 84.8% 坏样本）。

## 6. 交付物与未决事项
- 评分卡：冻结模型 `workspace/scorecard/models/0a573b1d…/`（SHA256 `57c23f2e…`）、`workspace/scorecard/report_0a573b1d.md`、`scorecard_scale_0a573b1d.csv`、`strategy_cutoff_0a573b1d.csv`、OOT 回执与逐笔评分。
- XGBoost：冻结模型 `workspace/xgboost/models/69f31759…/`（SHA256 `6013b9ff…`）、`workspace/xgboost/scorecard-comparison.md/.json`、OOT 回执。
- 研究台：`workspace/research/review-report.md`（EXP01 晋升 / D01 诊断 / EXP02 弃用，2 条认知沉淀）。
- 未决事项：① 本轮为合成数据，IV 量级与截断点需用真实数据复核；② 类别变量（industry/region_group/origination_channel，IV 0.039/0.005/0.008）暂未入模；③ 分数校准（PD 转换）与人工审批区间、额度策略尚未设计；④ 上线后需按月监控 Score PSI 与 Vintage 坏账曲线。
