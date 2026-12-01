# 项目记忆 · DS1浏览器评分卡（WOE-LR 流程验收）

## 任务性质
用 DS1 合成宽表验证 RiskMind 原生 WOE-LR 评分卡流程（流程验收，非业务坏账率结论）。
标签为生成器模拟：flag=1=放款后12个月内30+天逾期；观察截止 2025-12-31 不能证明成熟度。

## 已核实口径（record_scope revision = d083da21bbe8497094e5521335bce67f）
- 样本单位：一笔贷前申请（apply_id 去重后）
- 预测时点：申请日；目标字段：flag；id=cust_id；time=apply_date
- 表现期：放款后12个月
- 切分：apply_date 2025-01~06 训练 / 07~09 开发验证 / 10~12 独立OOT；跨期企业仅保留最早段
- 入模8特征：overdue_cnt_24m, credit_score, credit_query_cnt_3m, blacklist_flag, tax_arrears_flag, tax_rating, zero_declare_months, salary_pay_months
- 不入模：obs_date, overdue_days_obs, 主体/时间/申请要素字段

## 清洗要点（workspace/prep_ds1.py 已执行，日志在 workspace/ds1_clean/cleaning_log.txt）
- apply_id/cust_id 去空白转大写；无法核验主体（掩码/非18位）剔除
- 申请日期多格式解析（含月级、序列号、中文、datetime），无法解析/非2025剔除；用 apply_id 月份交叉验证 0 mismatch
- 标签：是/否/Y/N/违约/正常→1/0；缺失剔除；与 overdue_days_obs>=30 冲突者剔除，不补标
- apply_id 去重（保留最完整一条）；企业隔离（跨期企业仅留最早段）
- 清洗后行数：训练 1225 / 开发验证 582 / 独立OOT 619；企业零重叠，时间顺序正确

## 交付结果
- 冻结模型 SHA256：3eeb1bf4caec7d158d8d237d261e113297c08087b66366883785cc008d4500f6
- 开发验证：582 笔，坏率 0.0464，AUC 0.7410，KS 0.4136
- 独立 OOT：619 笔，坏样本 21，坏率 0.0339，AUC 0.7921，KS 0.4944，PSI 0.0353
- 报告：workspace/scorecard/report_d083da21.md
- 数据切分：workspace/ds1_clean/{train,dev,oot}.csv
- 冻结模型目录：workspace/scorecard/models/d083da21.../ca31f90...

## 待办/说明
- OOT 为冻结后评估，未反馈调参。
- 历史案例（其他 WOE-LR 项目 AUC~0.67）标签定义/表现期未披露，视为未知，不直接可比。
- 如需 XGBoost 对照：使用同一 train/dev（workspace/ds1_clean/train.csv, dev.csv），再走 deliver_xgboost_baseline。
