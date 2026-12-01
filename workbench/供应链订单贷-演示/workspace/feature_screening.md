# 供应链订单贷 · 特征筛查明细（仅在 Train 上拟合）

- 样本：Train 5070 笔 / 坏率 9.31%；筛查与 IV 只用 Train，Dev 仅用于查看分布稳定性（PSI），不参与筛选决策。
- 缺失：保留缺失分组（WOE 以 __MISS__ 独立分箱处理），仅 3 个财务/回款字段缺失率约 5%–6%，其余无缺失。
- IV：数值按 Train 十分位分箱（重复边界合并）、缺失独立成组；类别按原始取值计算。
- 相关性：Spearman |rho|>0.7 视为冗余，优先保留业务指向更直接、IV 更高者。

| 特征 | 类型 | IV | 缺失率(Train) | PSI(Train→Dev) | 单调 | 最强相关特征(\|rho\|) | 入模 |
|---|---|---|---|---|---|---|---|
| operating_cash_margin_12m | num | 0.511 | 4.93% | 0.0170 | 是 | order_amount_to_request (0.45) | ✅ |
| buyer_avg_payment_delay_days | num | 0.437 | 6.33% | 0.0080 | 否 | liability_to_asset_ratio (0.306) | ✅ |
| liability_to_asset_ratio | num | 0.369 | 5.15% | 0.0062 | 否 | operating_cash_margin_12m (0.449) | ✅ |
| revenue_12m | num | 0.287 | 0.00% | 0.0162 | 否 | open_order_backlog (0.892) | — |
| order_amount_to_request | num | 0.279 | 0.00% | 0.0075 | 否 | revenue_yoy (0.483) | ✅ |
| open_order_backlog | num | 0.257 | 0.00% | 0.0100 | 否 | revenue_12m (0.892) | ✅ |
| on_time_delivery_share_12m | num | 0.218 | 0.00% | 0.0069 | 否 | revenue_yoy (0.269) | ✅ |
| confirmed_order_amount | num | 0.199 | 0.00% | 0.0079 | 否 | requested_amount (0.958) | — |
| revenue_yoy | num | 0.195 | 3.04% | 0.0098 | 否 | order_amount_to_request (0.483) | ✅ |
| anchor_buyer_credit_tier | cat | 0.181 | 0.00% | 0.0019 | 是 | on_time_delivery_share_12m (0.224) | ✅ |
| anchor_buyer_revenue_share | num | 0.175 | 0.00% | 0.0066 | 否 | revenue_12m (0.328) | ✅ |
| credit_inquiry_count_3m | num | 0.167 | 0.00% | 0.0004 | 是 | liability_to_asset_ratio (0.203) | ✅ |
| business_age_years | num | 0.125 | 0.00% | 0.0063 | 否 | revenue_12m (0.381) | — |
| order_cancellation_share_12m | num | 0.114 | 0.00% | 0.0060 | 否 | revenue_yoy (0.293) | ✅ |
| requested_amount | num | 0.112 | 0.00% | 0.0037 | 否 | confirmed_order_amount (0.958) | — |
| credit_dpd30_count_12m | num | 0.106 | 0.00% | 0.0019 | 是 | on_time_delivery_share_12m (0.178) | ✅ |
| digital_order_share_12m | num | 0.090 | 0.00% | 0.0066 | 否 | revenue_12m (0.463) | ✅ |
| anchor_trade_relationship_years | num | 0.084 | 0.00% | 0.0149 | 否 | revenue_12m (0.389) | ✅ |
| order_dispute_count_12m | num | 0.069 | 0.00% | 0.0010 | 是 | anchor_buyer_credit_tier (0.145) | — |
| origination_channel | cat | 0.014 | 0.00% | 0.0009 | 否 | bank_relationship_months (0.116) | — |
| industry | cat | 0.011 | 0.00% | 0.0089 | 否 | on_time_delivery_share_12m (0.023) | — |
| region_group | cat | 0.011 | 0.00% | 0.0038 | 否 | order_dispute_count_12m (0.021) | — |
| bank_relationship_months | num | 0.009 | 0.00% | 0.0052 | 否 | revenue_12m (0.149) | — |
| contractual_payment_days | num | 0.005 | 0.00% | 0.0020 | 否 | order_dispute_count_12m (0.035) | — |
| requested_tenor_months | num | 0.004 | 0.00% | 0.0002 | 是 | on_time_delivery_share_12m (0.032) | — |

## 入选 14 个核心特征（业务分层）

- 核心买方与履约：anchor_buyer_credit_tier、anchor_buyer_revenue_share、anchor_trade_relationship_years、buyer_avg_payment_delay_days、on_time_delivery_share_12m、order_cancellation_share_12m、digital_order_share_12m
- 订单与额度：order_amount_to_request、open_order_backlog
- 主体经营：operating_cash_margin_12m、liability_to_asset_ratio、revenue_yoy
- 外部信用：credit_dpd30_count_12m、credit_inquiry_count_3m

未入选及原因：revenue_12m / confirmed_order_amount（与 order_amount_to_request、open_order_backlog 同属规模口径，IV 低于保留项且强相关）；business_age_years、order_dispute_count_12m、requested_amount、contractual_payment_days、requested_tenor_months、bank_relationship_months（IV<0.13 且信息被保留特征覆盖）；industry / region_group / origination_channel（IV≤0.015）；customer_id 与 application_date 为主体/时间字段，按口径排除。