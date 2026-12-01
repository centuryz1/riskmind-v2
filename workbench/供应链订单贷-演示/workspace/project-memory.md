# 供应链订单贷 · 项目记忆（领导演示版）

更新时间：本轮 OOT 终验完成后
数据来源：`inputs/dataset.csv`（7800 行合成样本）、`inputs/dictionary.csv`；全部数字来自工具实测输出。

> 交接核对：当前研究基准为 EXP04（开发 OOF，15 特征）。下列双模型 Dev/OOT 指标属于此前冻结的 14 特征模型；尚无 EXP04 重训、冻结和独立终验回执，不能作为 EXP04 的 OOT 结果。新实验开展时本项目 OOT 已解封，后续终验须使用未参与研究决策的新样本。

## 1. 项目背景与业务定位
- 场景：供应链上下游企业以核心买方确认订单为还款来源的订单融资申请，审批时点＝申请日。
- 样本单位：一笔已放款企业申请，`customer_id` 一户一行（唯一主体，已排除出模型特征）。
- 目标标签：`bad_30dpd_180d`，1＝放款后第 1–180 自然日内至少一次达到逾期 30 天（DPD≥30）；0＝完整表现期内从未达到；观察截止 2026-11-30，全量标签已成熟。特征均为申请日快照。

## 2. 样本划分（按 application_date，含首尾）
| 用途 | 区间 | 笔数 | 坏率 |
| --- | --- | ---: | ---: |
| 训练 Train | 2023-01-01 ~ 2024-06-30 | 5070 | 9.31% |
| 开发验证 Dev | 2025-01-01 ~ 2025-06-30 | 1404 | 8.40% |
| 独立 OOT | 2026-01-01 ~ 2026-05-31 | 1326 | 14.71% |

- OOT 在开发期全程锁定，仅在用户正式授权后一次性终验（2026-12-01 解封），未参与分箱、筛选、选参。
- 主键唯一（重复 0 笔）、标签无缺失、纯坏切片 0 个。

## 3. 核心入模特征（评分卡 14 个，Train-only 筛查）
- 核心买方与履约：anchor_buyer_credit_tier、anchor_buyer_revenue_share、anchor_trade_relationship_years、buyer_avg_payment_delay_days、on_time_delivery_share_12m、order_cancellation_share_12m、digital_order_share_12m
- 订单与额度：order_amount_to_request、open_order_backlog
- 主体经营：operating_cash_margin_12m、liability_to_asset_ratio、revenue_yoy
- 外部信用：credit_dpd30_count_12m、credit_inquiry_count_3m
- 评分卡 IV 前五：operating_cash_margin_12m 0.549、buyer_avg_payment_delay_days 0.460、liability_to_asset_ratio 0.390、order_amount_to_request 0.335、open_order_backlog 0.262；入模系数全为负向风险方向（负系数 0 个），最大 VIF 1.675。
- XGBoost gain 前五：operating_cash_margin_12m 23.41、anchor_buyer_credit_tier 19.38、buyer_avg_payment_delay_days 18.11、liability_to_asset_ratio 13.38、anchor_buyer_revenue_share 11.75。两模型都把「经营现金流 + 核心买方回款履约」放在首位。
- 剔除：revenue_12m 与 open_order_backlog |rho|=0.892、confirmed_order_amount 与 requested_amount |rho|=0.958（冗余）；行业/区域/渠道 IV≤0.015；business_age_years、order_dispute_count_12m 等低 IV 项。

## 4. 双模型 Dev / OOT 实测表现
| 指标 | 评分卡 Dev | XGBoost Dev | 评分卡 OOT | XGBoost OOT |
| --- | ---: | ---: | ---: | ---: |
| 样本 | 1404 | 1404 | 1326 | 1326 |
| 坏率 | 8.40% | 8.40% | 14.71% | 14.71% |
| AUC | 0.7812 | 0.7875 | 0.8213 | 0.8146 |
| KS | 0.4800 | 0.4730 | 0.5141 | 0.5042 |
| 分数/概率 PSI（Dev→OOT） | 0.0876 | 0.0691 | — | — |

- 同验证集对照（`workspace/xgboost/scorecard-comparison.json`）：ΔAUC＝+0.0063（XGB 更高）、ΔKS＝-0.0070（评分卡更高）、两模型概率相关系数 0.9056。结论：区分度基本等价，无一方显著占优，白盒评分卡在解释性与可落地性上更优，建议作为主用模型。
- OOT 稳定性：评分卡 PSI 0.0876、XGBoost PSI 0.0691，均在 <0.10 的可接受区间内（评分卡已接近上限，需纳入月度监控）。
- OOT 表现优于 Dev，与部分历史案例「OOT 优于开发集」的现象一致；OOT 整体坏率 14.71% 高于 Dev 8.40%，属总体风险水位上移，不是排序能力下降。
- 实验台证据：Dev 6474 笔实体隔离 5 折 OOF 中 HGB_d2_Raw 0.7720 < HGB_d1_WOE5 0.7764 < LR_Sparse 0.7823 < LR_All_WOE5 0.7877，说明本场景风险近似线性主效应，深树/交互无增益；瓶颈在变量选择。
- 特征池迭代（exp 森林图`scratch/charts/009_experiment-forest-v2.png`）：EXP01 锚点全量25候选 OOF 0.7823 → EXP02 人工精简14特征 0.7786（Δ-0.0037，显著为负）→ 加回折内重选仍保留的 3 项（revenue_12m/business_age_years/order_dispute_count_12m，EXP03）AUC 回到 0.7823（vs 锚点 Δ=0.0000，证实损失全来自这 3 项）→ EXP04 用 L1 正选自动生成 15 特征 OOF 0.7831 为 **Champion**（红线全过，vs 父 Δ+0.0045 显著，CI [0.0011,0.0077]；选中集合与 EXP03 折内结果完全一致）。EXP05 把 max_bins 提到 8 打破严格单调红线（non_monotonic=1），已 discard 沉淀为反模式。

## 5. 授信准入分数截断建议
- 分数刻度：基础分 578.99、PDO 因子 28.85，分数越高坏率越低；OOT 分数区间 477.25–697.50（Dev 480.63–697.50）。
- 推荐主档：**cutoff ≈ 587**（Dev 通过率 60.0%，通过坏率 2.97%，拒绝坏率 16.58%，坏样本捕获 78.81%）；放宽档 **cutoff ≈ 578**（Dev 通过率 70.0%，通过坏率 3.15%，捕获 73.73%）。
- OOT 复核：OOT 按时点重排后，70% 通过率对应 cutoff 564.90（通过坏率 5.60%、捕获 73.33%）；80% 通过率对应 552.55（通过坏率 8.01%）。
- 固定分数迁移风险（同一 cutoff 直接套用 OOT）：587.64 → 通过率 48.64%、通过坏率 3.26%、捕获 89.23%；577.67 → 通过率 58.52%、坏率 4.64%、捕获 81.54%；564.14 → 通过率 70.97%、坏率 5.74%、捕获 72.31%。
- 建议：采用**通过率/名次（rank-based）驱动 cutoff 迁移**而非固定分数，每季度按最新在贷分布重算截断；同时把 PSI 0.10 作为触发复核的红线。

## 6. 交付物与未决事项
- 评分卡：`workspace/scorecard/report_26eda09f.md`、`scorecard_scale_26eda09f.csv`、`strategy_cutoff_26eda09f.csv`、模型目录 `workspace/scorecard/models/26eda09f…/c1f18e71…`。
- XGBoost：`workspace/xgboost/models/d10078ae…/54b2c63d…`、`workspace/xgboost/scorecard-comparison.{json,md}`。
- 实验台：`workspace/research/review-report.md`；筛查明细 `workspace/feature_screening.csv|.md`；图表 `scratch/charts/001..009`（Dev ROC/KS、分数画像、特征诊断、OOT ROC/KS、OOT 分档、跨期稳定性、上限瀑布、实验森林）。
- 未决：① XGBoost 尚无对应的 PSI 分级监控与分数刻度（概率型输出，需先做校准再定截断）；② 合成数据未体现真实宏观冲击，OOT 坏率抬升 6.3pp 的业务成因待真实数据验证；③ 精简 14 特征集虽显著略低但仍作为降维备选，建议下轮 OOT 已达成的条件下复核其稳定性收益。
- 边界声明：本项目为合成数据演示，指标不代表业务验收或上线批准。
