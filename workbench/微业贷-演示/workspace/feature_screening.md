# 微业贷首版评分卡 — 变量筛查明细（仅训练集）

## 1. 样本与坏率

| 期间 | 样本数 | 坏样本 | 坏率 | 申请日范围 |
|---|---|---|---|---|
| Train | 6240 | 716 | 11.47% | 2023-01-01 ~ 2024-06-30 |
| Dev | 1728 | 216 | 12.50% | 2025-01-01 ~ 2025-06-30 |
| OOT（锁定，本轮不评估） | 1632 | 257 | 15.75% | 2026-01-01 ~ 2026-05-31 |

全量 9600 行、28 字段，`customer_id` 唯一无重复，标签无缺失（1=1189，0=8411，整体坏率 12.38%）。
OOT 坏率（15.75%）与 Dev（12.50%）存在约 3.3pct 的正向漂移，本轮按要求锁定不用于任何训练或选择。

## 2. 数据质量

- 缺失：集中在 `repeat_customer_share_90d`（Train 8.78% / Dev 7.99%）、`liability_to_asset_ratio`（6.79%/7.47%）、`fixed_cost_cash_cover_months`（6.52%/6.19%）、`refund_amount_share_90d`（4.94%/4.57%），字典已注明对应明细未完整取得，按缺失分组入模。
- 稳定性：全部数值字段 Train vs Dev 的标准化均值差 |SMD| < 0.10，无常数/近常数字段，分布可直接用于开发验证。
- 相关性（|Spearman| ≥ 0.60）：`revenue_12m`~`merchant_turnover_90d` 0.965、`revenue_12m`~`requested_amount` 0.876、`requested_amount`~`merchant_turnover_90d` 0.851、`merchant_turnover_90d`~`orders_30d` 0.663；按业务口径保留 `merchant_turnover_90d`，其余剔除。

## 3. 单变量 IV 全表（训练集，10 分位/类别归并）

| 特征 | 类型 | IV | 分箱数 | Train 缺失率 | 结论 |
|---|---|---|---|---|---|
| weekly_turnover_cv_13w | numeric | 0.6901 | 10 | 0.00% | 入模 |
| fixed_cost_cash_cover_months | numeric | 0.6837 | 11 | 6.52% | 入模 |
| operating_cash_margin_12m | numeric | 0.6365 | 11 | 4.34% | 入模 |
| liability_to_asset_ratio | numeric | 0.4546 | 11 | 6.79% | 入模 |
| merchant_turnover_90d | numeric | 0.2487 | 10 | 0.00% | 入模 |
| revenue_12m | numeric | 0.2402 | 10 | 0.00% | 剔除 |
| credit_inquiry_count_3m | numeric | 0.2099 | 5 | 0.00% | 入模 |
| active_sales_days_90d | numeric | 0.1963 | 9 | 0.00% | 入模 |
| orders_30d | numeric | 0.1371 | 11 | 4.94% | 剔除 |
| rent_to_revenue_ratio | numeric | 0.1200 | 10 | 0.00% | 入模 |
| revenue_yoy | numeric | 0.1194 | 11 | 4.57% | 入模 |
| repeat_customer_share_90d | numeric | 0.0885 | 11 | 8.78% | 入模 |
| refund_amount_share_90d | numeric | 0.0879 | 11 | 4.94% | 入模 |
| credit_dpd30_count_12m | numeric | 0.0858 | 3 | 0.00% | 入模 |
| requested_amount | numeric | 0.0849 | 10 | 0.00% | 剔除 |
| shop_tenure_months | numeric | 0.0672 | 10 | 0.00% | 入模 |
| business_age_years | numeric | 0.0522 | 10 | 0.00% | 剔除 |
| digital_payment_share_90d | numeric | 0.0453 | 10 | 0.00% | 剔除 |
| industry | categorical | 0.0385 | 5 | 0.00% | 剔除 |
| top_platform_sales_share_90d | numeric | 0.0368 | 10 | 0.00% | 剔除 |
| bank_relationship_months | numeric | 0.0165 | 7 | 0.00% | 剔除 |
| requested_tenor_months | numeric | 0.0105 | 3 | 0.00% | 剔除 |
| origination_channel | categorical | 0.0075 | 3 | 0.00% | 剔除 |
| region_group | categorical | 0.0050 | 5 | 0.00% | 剔除 |
| active_store_count | numeric | 0.0041 | 2 | 0.00% | 剔除 |

## 4. 入模清单（13 个）与剔除理由

入模：`weekly_turnover_cv_13w`、`fixed_cost_cash_cover_months`、`operating_cash_margin_12m`、`liability_to_asset_ratio`、`merchant_turnover_90d`、`credit_inquiry_count_3m`、`active_sales_days_90d`、`rent_to_revenue_ratio`、`revenue_yoy`、`repeat_customer_share_90d`、`refund_amount_share_90d`、`credit_dpd30_count_12m`、`shop_tenure_months`

| 剔除字段 | 理由 |
|---|---|
| `revenue_12m` | 与 merchant_turnover_90d 的 |Spearman|=0.965，保留流水口径更贴近业务 |
| `requested_amount` | 与 revenue_12m/merchant_turnover_90d 高度相关（0.876/0.851） |
| `orders_30d` | 与 merchant_turnover_90d 相关 0.663 |
| `active_store_count` | IV=0.004，且仅 2 个取值，几乎无区分度 |
| `business_age_years` | IV=0.052 且与 shop_tenure_months 同维度，去重后保留后者 |
| `digital_payment_share_90d` | IV=0.045，区分度弱 |
| `top_platform_sales_share_90d` | IV=0.037，区分度弱 |
| `bank_relationship_months` | IV=0.017 |
| `requested_tenor_months` | IV=0.011 |
| `industry` | 类别变量 IV=0.039，单调性差，首版不入模 |
| `region_group` | IV=0.005 |
| `origination_channel` | IV=0.008 |

## 5. 口径说明

- 训练、分箱与 WOE 拟合仅使用 `workspace/splits/train.csv`；Dev 仅用于评估。
- `customer_id`（主体）与 `application_date`（时间）已排除，不参与任何分箱、IV 与模型拟合。
- 标签 `bad_30dpd_180d` 取自数据字典：1=放款后第 1–180 自然日至少一次 DPD≥30；观察截止 2026-11-30，全量标签成熟。特征均为申请日快照（`available_at` = 申请日或之前），无贷后信息泄漏。