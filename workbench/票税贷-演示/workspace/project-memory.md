# 票税贷风控建模项目 · 结项备忘（Case: 票税贷-演示）

更新时点：2026-12-01 演示交接核对。数据为**合成演示数据**，以下指标保留原计算结果，不可当作真实业务结论。实验台当前选择为用户指定的 EXP02；已有冻结模型仍是此前 13 特征版本，尚无 EXP02 重训和独立 OOT 交付记录。

## 1. 业务背景与口径
- 场景：小微企业凭开票 + 税务数据申请信用贷；样本单位=一笔已放款企业申请（`customer_id` 唯一主体，已排除入模）。
- 标签：`bad_30dpd_180d`，1=放款后第 1–180 个自然日内至少一次达到逾期 30 天（DPD≥30），0=完整表现期内从未达到；观察截止 2026-11-30，全量标签成熟。
- 时点：特征均取申请日（`application_date`）快照；`application_date` 已排除入模。
- 模型口径一致：评分卡 revision `9d840599c1eb4800b46a679a757494ef`（model SHA256 `eda86c15…`）；XGBoost revision `9afd660f849a46cda313ce16ccc4d181`（model SHA256 `864bb2c8…`）。两模型同 terms、同特征、同切分。

## 2. 样本划分与水位（实测）
| 数据集 | 样本量 | 坏样本 | 坏率 | 申请日区间 | 用途 |
|---|---|---|---|---|---|
| Train | 5460 | 530 | 9.71% | 2023-01-01 ~ 2024-06-29 | 拟合分箱/WOE/LR/XGB |
| Dev | 1512 | 157 | 10.38% | 2025-01-01 ~ 2025-06-30 | 开发验证、选型 |
| OOT | 1428 | 191 | 13.38% | 2026-01-01 ~ 2026-05-31 | 终验（用户解封后一次性使用） |

- 主键唯一（重复 0），无纯坏切片，三段互不重叠且合计 8400 笔。
- **OOT 坏率比 Dev 高 3.0pp**，属客群/风险水位上移，解读时应先看坏率水位差，再看区分度。

## 3. 入模特征（13 个，仅在 Train 上筛选）
票税类：`tax_credit_grade`、`invoice_tax_reporting_gap_12m`、`red_invoice_amount_share_12m`、`late_tax_payments_12m`、`months_with_invoices_12m`、`invoice_recent_to_norm`、`invoice_collection_match_share`；
财务/征信类：`operating_cash_margin_12m`、`liability_to_asset_ratio`、`net_invoice_sales_12m`、`revenue_yoy`、`credit_inquiry_count_3m`、`credit_dpd30_count_12m`。
- 全量 IV 最高：`operating_cash_margin_12m` 0.5866、`liability_to_asset_ratio` 0.3514、`red_invoice_amount_share_12m` 0.3356、`late_tax_payments_12m` 0.3232；最低 `invoice_tax_reporting_gap_12m` 0.0835（业务核心，保留）。
- 冗余剔除：`revenue_12m`（与 `net_invoice_sales_12m` 相关 0.979）、`requested_amount`（0.829）、`issued_invoice_count_12m`（0.700）。

## 4. 已有 13 特征冻结模型的 Dev / OOT 表现
| 指标 | 评分卡 Dev | 评分卡 OOT | XGBoost Dev | XGBoost OOT |
|---|---|---|---|---|
| AUC | 0.7837 | 0.7851 | 0.7721 | 0.7854 |
| KS | 0.4175 | 0.4581 | 0.4097 | 0.4318 |
| 稳定性 PSI | — | Score PSI 0.0555 | — | Prob PSI 0.0639 |

- Dev 上评分卡优于 XGBoost：ΔAUC −0.0116、ΔKS −0.0079（XGB−SC），两者预测概率相关 0.9501。
- OOT 上两者 AUC 基本持平（0.7851 vs 0.7854），评分卡 KS 更高（0.4581 vs 0.4318）且分数 PSI 更低。
- 特征 CSI（Dev→OOT）最大 `invoice_recent_to_norm` 0.0995（贴近 0.10 红线，需列入监控），`red_invoice_amount_share_12m` 0.0706，其余 <0.04。
- 原模型族比较：树模型无增益（hgb_d2_raw 0.7765 < lr_all_woe5 0.7864），演示采用可解释单调评分卡。这些 Dev / OOT 指标对应上述冻结 revision，不能当作当前 EXP02 的最终验证。

## 5. 分数分档与准入截断建议（OOT 实测）
| OOT 分数档 | 样本 | 坏率 | Lift |
|---|---|---|---|
| [456.92, 536.28) | 143 | 41.96% | 3.14 |
| [536.28, 553.77) | 143 | 28.67% | 2.14 |
| [553.77, 567.13) | 143 | 21.68% | 1.62 |
| [567.13, 579.43) | 142 | 8.45% | 0.63 |
| [620.16, 636.30) | 143 | 0.00% | 0.00 |

截断测算（`workspace/scorecard/strategy_cutoff_9d840599.csv`）：
- OOT 80% 通过率 → 截断 553.75，通过样本坏率 7.96%，拒绝段 35.09%，坏样本捕获 52.36%。
- OOT 75% 通过率 → 截断 560.57，通过样本坏率 6.91%，拒绝段 32.77%，捕获 61.26%。
- Dev 75% 通过率对应 571.88 / 坏率 5.47%。**建议演示口径：截断取 555–560 分，预期通过率 75–80%、通过件坏率 7%–8%，较全量 13.38% 下降约 5pp**；实际落地须按 Dev/OOT 分档差异二次校准，不宜直接沿用 Dev 阈值。

## 6. 实验台结论与未决事项
- 当前研究 Champion：EXP02。实验台于 2026-12-01 09:25:45Z 改选 EXP02；原始对话第 107 行的用户消息（09:25:51Z，北京时间 17:25:51）明确要求“请基于版本 EXP02 继续优化”。保留该选择，EXP01 已归档。
- 历史锚点 EXP01（13 候选特征 WOE-LR 折内重选）：OOF AUC 0.7836 / KS 0.4259，红线 5/5 通过，max_vif 1.4602、max_feature_psi 0.0098、train_val_gap 0.0266。原对话第 56 行曾选中 EXP01，第 87 行总结该旧选择；这两条属于改选前的历史。
- D01 诊断：`ceiling_reached=true`，模型族进阶收益已耗尽，后续提升应转向数据粒度与特征构造。
- EXP02 消融（13→11 候选，剔除 `invoice_tax_reporting_gap_12m`、`revenue_yoy`）：保存入模 10 个数值特征，OOF AUC 0.7807 / KS 0.4246，Δ−0.0029（95% CI [−0.0066, +0.0010]，不显著），当前 promoted。此为开发期研究结果；尚无据此重训冻结模型的证据，不能称 EXP02 已完成独立 OOT 终验。
- 未决：`invoice_recent_to_norm` CSI 0.0995 需纳入上线监控；`tax_credit_grade` 为类别变量，`experiment_engine` 的 OOF 流程只处理数值特征，故 OOF 锚点实际入模 11 个数值特征，而冻结评分卡为 13 个（含 `tax_credit_grade` 与 `invoice_tax_reporting_gap_12m`），两套口径在演示时须说明区别。

## 7. 可复核产物
- 切分：`workspace/splits/{train,dev,oot}.csv`；特征筛查：`workspace/feature_screening.{csv,md}`。
- 评分卡：`workspace/scorecard/`（model.json、development-predictions.csv、oot-report.json、report_9d840599.md、scorecard_scale_9d840599.csv、strategy_cutoff_9d840599.csv）。
- XGBoost：`workspace/xgboost/`（model.json、development-predictions.csv、oot-report.json、scorecard-comparison.{json,md}）。
- 实验台：`workspace/research/review-report.md`；图表：`scratch/charts/`。
