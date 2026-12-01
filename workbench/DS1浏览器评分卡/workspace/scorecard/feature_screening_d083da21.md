# 特征筛选与泄漏排查报告 · DS1 评分卡（口径 d083da21）

> 范围：仅使用**训练集**（1225 笔，坏样本 37）做变量筛选；OOT 不参与选变量、不反馈调参。所有候选字段按数据说明清洗（含金额/比例/枚举/缺失归一）。

## 1. 结论速览
- **泄漏**：唯一真泄漏是标签构造字段 `overdue_days_obs`（单变量 AUC=1.0），已从入模特征剔除。`overdue_cnt_24m`/`overdue_max_days` 仅命中命名启发式（AUC 0.76/0.74，远低于 0.98 阈值），按数据字典属**申请时点可得**的征信历史字段，**非真泄漏**。
- **冗余最大风险**：`overdue_max_days` 与已入模的 `overdue_cnt_24m` 相关性 rho=0.957；`total_asset/total_liab/reg_capital/paid_capital/cash_flow_12m/cit_12m` 构成一个「企业规模」高相关簇（rho 0.5~0.89），只能取 1 个代表，不能全加。
- **可补强的独立维度**（增值、非共线）：杠杆 `debt_ratio`、流动性 `current_ratio`、账户历史 `acct_open_months`、税务纪律 `tax_late_declare_cnt`、盈利 `gross_margin`、一个规模代表（取对数）。

## 2. 单变量 IV（训练集，数值型可靠）
| 候选 | IV | 缺失率 | 备注 |
| --- | ---: | ---: | --- |
| overdue_cnt_24m | 1.01 | 0% | 已在模型 |
| credit_score | 0.48 | 4.8% | 已在模型 |
| **overdue_max_days** | 0.38 | 0.7% | ⚠️ 与 overdue_cnt_24m rho=0.957，冗余 |
| **acct_open_months** | 0.35 | 8.3% | 建议 |
| **debt_ratio** | 0.27 | 6.4% | 建议（杠杆） |
| total_liab | 0.27 | 3.0% | 规模簇，冗余 |
| cash_flow_12m | 0.25 | 30.6% | 规模簇+高缺失 |
| credit_query_cnt_3m | 0.23 | 5.1% | 已在模型 |
| **current_ratio** | 0.23 | 0% | 建议（流动性） |
| **tax_late_declare_cnt** | 0.22 | 8.1% | 建议 |
| total_asset | 0.20 | 2.4% | 建议作规模代表（log） |
| reg_capital | 0.19 | 3.6% | 规模簇，二选一 |
| gross_margin | 0.17 | 12.8% | 建议（盈利） |
| social_pay_months | 0.15 | 23.4% | 可选（经营真实性，缺失高） |
| legal_edu | 0.15 | 13.4% | 可选（有序） |
| tax_rating | 0.11 | 15.4% | 已在模型 |

弱/不建议（IV < 0.10）：blacklist_flag 0.043、tax_arrears_flag 0.087、mortgage_flag 0.051、loan_cnt_bank 0.066、zero_declare_months 0.065、legal_gender 0.034、legal_age 0.024、inventory_days 0.025、ar_turnover_days 0.009、tax_penalty_amt 0.045（缺失 58%）、inflow_volatility 0.027。

## 3. 高基数枚举候选（单变量 IV 虚高，需先分组）
univariate IV 把每个类别当一箱，类别多会**虚高**：
`industry_name 0.99`（=industry_code 0.84，二者信息重复，取一）、`guarantee_type 0.55`、`ent_type 0.35`、`city 0.32`、`province 0.26`、`product_type 0.23`、`loan_purpose 0.22`、`channel 0.21`。
> 这些需先做「Top 类别 + other」分组、且其风险方向未必单调（行业/区域更适合做分群或策略变量，而非评分卡排序变量），建议谨慎、只挑少量。

## 4. 共线性（Spearman |rho|>=0.5）
- overdue_cnt_24m ~ overdue_max_days 0.957
- reg_capital ~ paid_capital 0.949
- total_liab ~ total_asset 0.892；total_asset ~ reg_capital 0.82；total_asset ~ cash_flow_12m 0.72；total_liab ~ cash_flow_12m 0.70
- debt_ratio ~ total_liab 仅 0.359 → 杠杆是独立维度
- cash_flow_12m ~ current_ratio 仅 0.03 → 独立

## 5. 推荐动作（新口径版本，不覆盖现有冻结基线）
**建议加入（6 个）**：`debt_ratio`、`current_ratio`、`acct_open_months`、`tax_late_declare_cnt`、`gross_margin`、`total_asset`（或 `reg_capital`，取对数，二选一）
**不建议加**：`overdue_max_days`（与现有强特征 rho 0.96）、`paid_capital/total_liab/cit_12m/cash_flow_12m`（规模簇冗余）、`blacklist_flag`/`legal_gender`/`legal_age` 等弱变量
**可考虑收紧现有弱特征**：模型内 `blacklist_flag`(0.043)、`tax_arrears_flag`(0.087)、`salary_pay_months`(0.078)、`zero_declare_months`(0.065) 较弱，可选剔除以降维，或保留加缺失指示。
**约束**：① 重训走**新 revision**（保留 d083da21 基线）；② 只在训练集选变量（已落实）；③ OOT 仅最终一次性评估；④ 高基数枚举先分组并评估单调性后谨慎加入。
