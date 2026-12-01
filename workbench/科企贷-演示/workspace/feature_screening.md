# 科企贷 首版 WOE-LR 评分卡 —— 数据体检 & 特征筛查说明

## 一、数据体检结论（全量 7200 行）

- **样本量**：7200 笔已放款企业申请，27 列。
- **主键唯一性**：`customer_id` 7200 个唯一值，0 重复；整行重复 0。
- **目标标签** `bad_30dpd_180d`：1 发生率 8.19%（1=590，0=6610），无缺失。
- **时间覆盖**：申请日 2023-01-01 至 2026-05-31，共 871 个申请日。
- **缺失率**：全部特征缺失率 < 8%（最高为 `rd_expense_ratio_12m` 7.39%、`liability_to_asset_ratio` 5.76%、`operating_cash_margin_12m` 5.28%），无常数列、无高缺失列（≥50%）。
- **泄漏排查**：`leakage_screen` 仅按名称提示 `credit_dpd30_count_12m`，但其为“申请日前 12 个月内其他/历史信贷的 30 天逾期笔数”，属**申请时点可得的历史征信特征**，非贷后结果字段，单变量 AUC 仅 0.57，判定为误报，保留入模。

### 各期切分（含首尾，主体无跨期重叠）

| 集合 | 时间区间 | 样本量 | 坏率 |
| --- | --- | --- | --- |
| Train | 2023-01-01 ~ 2024-06-30 | 4680 | 7.99% |
| Dev | 2025-01-01 ~ 2025-06-30 | 1296 | 9.03% |
| OOT（锁定，本轮不评估） | 2026-01-01 ~ 2026-05-31 | 1224 | 8.09% |

切分文件已生成：`workspace/splits/train.csv`、`workspace/splits/dev.csv`、`workspace/splits/oot.csv`。

## 二、特征筛查（仅在 train.csv 上）

- 排除 `customer_id`（主体编号）、`application_date`（切分字段）与标签 `bad_30dpd_180d`。
- 单变量 IV 最高的为经营现金流 `operating_cash_margin_12m`（0.79）、现金跑道 `cash_runway_months`（0.78）、资产负债率 `liability_to_asset_ratio`（0.59）、应收周转 `receivable_turnover_days`（0.50）。
- **共线性处理**：`revenue_12m` / `requested_amount` / `employee_count` / `equipment_investment_12m` 相互相关（r 0.57~0.84），仅保留 IV 最高、业务含义更稳的 **`revenue_12m`** 作为企业规模代理。`rd_expense_ratio_12m` 与 `rd_employee_share` 中相关（r=0.66），因用户明确侧重二者，均保留并在 VIF 复核中确认可控。

### 入模特征（14 个）

| 类型 | 特征 | IV | 缺失率 |
| --- | --- | --- | --- |
| 核心风险 | operating_cash_margin_12m | 0.7915 | 5.11% |
| 核心风险 | cash_runway_months | 0.7798 | 3.91% |
| 核心风险 | liability_to_asset_ratio | 0.5881 | 5.62% |
| 核心风险 | receivable_turnover_days | 0.5015 | 0 |
| 规模/征信 | revenue_12m | 0.1921 | 0 |
| 征信 | credit_inquiry_count_3m | 0.1791 | 0 |
| 融资阶段 | equity_funding_stage | 0.1076 | 0 |
| 征信 | credit_dpd30_count_12m | 0.0848 | 0 |
| 成长性 | revenue_yoy | 0.0840 | 3.42% |
| 科技属性 | confirmed_backlog_coverage | 0.0627 | 0 |
| 科技属性 | recurring_revenue_share | 0.0619 | 0 |
| 科技属性 | rd_expense_ratio_12m | 0.0506 | 7.46% |
| 科技属性 | valid_invention_patents | 0.0167 | 0 |
| 科技属性 | rd_employee_share | 0.0165 | 0 |

入模特征 VIF 复核均 < 3.6（含 one-hot 编码），整体可控。明细见 `workspace/feature_screening.csv`。
