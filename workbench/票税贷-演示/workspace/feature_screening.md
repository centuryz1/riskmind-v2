# 票税贷首版评分卡 — 特征筛查明细

> 仅使用训练集（2023-01-01~2024-06-29，n=5460，坏率 0.0971）拟合 IV 与相关性；Dev/OOT 未参与任何筛选。

## 1. 数据体检与切分

| 数据集 | 样本量 | 坏样本 | 坏率 | 申请日期区间 |
|---|---|---|---|---|
| Train | 5460 | 530 | 0.0971 | 2023-01-01 ~ 2024-06-29 |
| Dev | 1512 | 157 | 0.1038 | 2025-01-01 ~ 2025-06-30 |
| OOT(锁定) | 1428 | 191 | 0.1338 | 2026-01-01 ~ 2026-05-31 |

- `customer_id` 主键唯一（重复 0 条），`bad_30dpd_180d` 无缺失，标签全量成熟（观察截止 2026-11-30）。
- 三段切分互不重叠且合计 8400 条，与全量一致；OOT 已保存并锁定，本轮不评估。
- 存在缺失的字段：`invoice_collection_match_share` 8.9%、`invoice_tax_reporting_gap_12m` 6.9%、`tax_credit_grade` 6.2%（分箱中作独立 MISSING 分组保留）。
- `customer_id`、`application_date`、`bad_30dpd_180d` 已排除，不入模。

## 2. 单变量筛查（按 IV 降序）

| 特征 | 类型 | IV | 箱数 | 缺失率 | Train-Dev 漂移 | 最大相关 | 相关对象 | 入模 |
|---|---|---|---|---|---|---|---|---|
| operating_cash_margin_12m | num | 0.5788 | 11 | 0.046 | 0.0260 | 0.471 | liability_to_asset_ratio | 是 |
| liability_to_asset_ratio | num | 0.3584 | 11 | 0.058 | 0.0445 | 0.471 | operating_cash_margin_12m | 是 |
| red_invoice_amount_share_12m | num | 0.3366 | 10 | 0.000 | 0.0230 | 0.236 | late_tax_payments_12m | 是 |
| invoice_collection_match_share | num | 0.3047 | 11 | 0.089 | 0.0043 | 0.447 | operating_cash_margin_12m | 是 |
| net_invoice_sales_12m | num | 0.2908 | 10 | 0.000 | 0.0534 | 0.979 | revenue_12m | 是 |
| late_tax_payments_12m | num | 0.2490 | 3 | 0.000 | 0.0135 | 0.236 | red_invoice_amount_share_12m | 是 |
| revenue_12m | num | 0.2434 | 10 | 0.000 | 0.0520 | 0.979 | net_invoice_sales_12m | 否 |
| revenue_yoy | num | 0.2226 | 11 | 0.032 | 0.0146 | 0.523 | invoice_recent_to_norm | 是 |
| months_with_invoices_12m | num | 0.1942 | 4 | 0.000 | 0.0044 | 0.204 | late_tax_payments_12m | 是 |
| tax_credit_grade | cat | 0.1937 | 5 | 0.061 | 0.0019 |  | - | 是 |
| invoice_recent_to_norm | num | 0.1798 | 10 | 0.000 | 0.0263 | 0.523 | revenue_yoy | 是 |
| credit_inquiry_count_3m | num | 0.1577 | 5 | 0.000 | 0.0094 | 0.203 | operating_cash_margin_12m | 是 |
| credit_dpd30_count_12m | num | 0.1241 | 2 | 0.000 | 0.1022 | 0.231 | late_tax_payments_12m | 是 |
| issued_invoice_count_12m | num | 0.1122 | 10 | 0.000 | 0.0491 | 0.700 | revenue_12m | 否 |
| top_invoice_buyer_share_12m | num | 0.1085 | 10 | 0.000 | 0.0209 | 0.398 | invoice_buyer_count_12m | 否 |
| requested_amount | num | 0.1047 | 10 | 0.000 | 0.0391 | 0.829 | revenue_12m | 否 |
| invoice_buyer_count_12m | num | 0.0892 | 10 | 0.000 | 0.0304 | 0.648 | revenue_12m | 否 |
| business_age_years | num | 0.0751 | 10 | 0.000 | 0.0345 | 0.360 | revenue_12m | 否 |
| invoice_tax_reporting_gap_12m | num | 0.0674 | 11 | 0.069 | 0.0560 | 0.210 | late_tax_payments_12m | 是 |
| bank_relationship_months | num | 0.0342 | 8 | 0.000 | 0.0292 | 0.181 | revenue_12m | 否 |
| region_group | cat | 0.0080 | 5 | 0.000 | 0.0007 |  | - | 否 |
| industry | cat | 0.0050 | 5 | 0.000 | 0.0056 |  | - | 否 |
| requested_tenor_months | num | 0.0042 | 3 | 0.000 | 0.0100 | 0.036 | invoice_collection_match_share | 否 |
| origination_channel | cat | 0.0029 | 3 | 0.000 | 0.0001 |  | - | 否 |

## 3. 筛选结论

- 入选 13 个特征：tax_credit_grade, invoice_tax_reporting_gap_12m, red_invoice_amount_share_12m, late_tax_payments_12m, months_with_invoices_12m, invoice_recent_to_norm, invoice_collection_match_share, operating_cash_margin_12m, liability_to_asset_ratio, net_invoice_sales_12m, revenue_yoy, credit_inquiry_count_3m, credit_dpd30_count_12m。
- 保留用户指定的票税核心 7 项（`tax_credit_grade`、`invoice_tax_reporting_gap_12m`、`red_invoice_amount_share_12m`、`late_tax_payments_12m`、`months_with_invoices_12m`、`invoice_recent_to_norm`、`invoice_collection_match_share`），其中 `invoice_tax_reporting_gap_12m` IV 仅 0.0674、`tax_credit_grade` 0.1937，业务口径要求保留，模型内用单调约束控制方向。
- 其余按 IV≥0.02 补入且逐项通过相关性筛查：`operating_cash_margin_12m`(0.5788)、`liability_to_asset_ratio`(0.3584)、`net_invoice_sales_12m`(0.2908)、`revenue_yoy`(0.2226)、`credit_inquiry_count_3m`(0.1577)、`credit_dpd30_count_12m`(0.1241)。
- 冗余剔除：`revenue_12m` 与 `net_invoice_sales_12m` 相关 0.979，保留票税口径的后者；`requested_amount`(与 revenue 相关 0.829) 与 `issued_invoice_count_12m`(0.700) 未入模，VIF 由评分卡明细复核。
- `net_invoice_sales_12m`、`credit_dpd30_count_12m` 的 Train-Dev 漂移相对明显（0.053 / 0.102），已交由 Dev 稳定性与后续 PSI 监控跟踪，不据此调整变量。
