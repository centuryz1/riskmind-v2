# 控制变量实验总账与风控评审报告（票税贷-演示）

> 生成时间：2026-12-01T09:30:54.906Z ｜ 评估协议：v1（主指标 `oof_auc`，独立 OOT 已解封）

交接核对（2026-12-01）：当前 EXP02 为用户改选的研究基准。原始会话第 107 行（09:25:51Z）明确要求基于 EXP02 继续；已有评分卡/XGBoost 冻结产物仍为改选前的 13 特征模型，尚无 EXP02 重训及独立 OOT 回执。以下 OOF 指标与已有冻结模型的 Dev/OOT 指标须分别解释。

## 1. 生产硬红线清单

| 规则 | 类别 | 表达式 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| 100% 严格单调分箱 | interpretability | `non_monotonic_count == 0` | 生效 | 入模数值特征须满足严格单调分箱，杜绝锯齿或 U 型过拟合 |
| 0 负系数约束 | interpretability | `neg_coef_count == 0` | 生效 | 逻辑回归评分卡入模系数须与 WOE 风险方向保持一致，禁止负系数反转 |
| 共线性红线 (VIF <= 5) | stability | `max_vif <= 5` | 生效 | 入模特征最大方差膨胀因子不超过 5.0，防止权重互相抵消 |
| 特征稳定性红线 (PSI < 0.10) | stability | `max_feature_psi < 0.1` | 生效 | 所有入模特征跨期最大 PSI 须小于 0.10 |
| 过拟合泛化红线 (Train-Val Gap <= 0.05) | performance | `train_val_gap <= 0.05` | 生效 | 训练与验证区分度落差须控制在 0.05 以内 |

## 2. 全链路控制变量实验总账

| 版本 | 父节点 | 类型 | 控制轴 | 关键改动 | 主指标 | 相对父节点 Δ | Critic 审计 | 决策 |
| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |
| EXP01 | - | anchor | eval_protocol | 在 train.csv（5460 笔，2023-01-01~2024-06-29）上执行 audit_dataset 数据审计 + evaluate_scorecard_oof 5 折实体隔离交叉验证，每折内重新拟合树分箱、WOE、相关性/VIF 筛选与 L1/L2 LR，产出 OOF 概率与锚点指标；开发验证集 dev.csv 与锁定 OOT 均未参与拟合。 | 0.7836 | - | ✓ 通过 | archived |
| D01 | EXP01 | diagnostic | model | 同一 OOF 折划分下调用 decompose_ceiling 做 4 档上限拆解：HGB_d2_Raw → HGB_d1_WOE5 → LR_All_WOE5 → LR_Sparse（LR_Sparse 复用实验A的 OOF 概率），并生成上限瀑布图。特征、切分、折数与实验A完全一致，仅改变模型族/编码档位以定位差距来源。 | 0.7836 | +0.0000 | ✓ 通过 | diagnostic_done |
| EXP02 ★ | EXP01 | ablation | features | 从实验A的 13 个候选特征中剔除 2 个（invoice_tax_reporting_gap_12m：IV 最低 0.0674 且缺失 6.9%；revenue_yoy：与 invoice_recent_to_norm 相关 0.523 的波动类特征），保留 11 个特征后重跑完全相同的 5 折折内重选流程；切分、折划分、评估协议、LR 超参均不变，仅改变特征池。paired_cluster_bootstrap（按 customer_id 聚类，1000 次）检验与实验A的 OOF AUC 差值。 | 0.7807 | -0.0029 | ✓ 通过 | promoted |

## 3. 当前研究选择（Champion）

- **基准编号**：`EXP02` — 实验C · 特征消融：剔除低IV票税差异率与营收波动特征（13→11特征）
- **验证假设**：剔除低 IV 与波动/共线特征后可减少噪声与过拟合，OOF AUC 不显著下降（差值 95% CI 跨零），并带来更小的 Train-Val Gap，从而以更精简的口径支撑领导演示的可解释性。
- **Critic 体检**：零泄露 · 全红线通过（红线 5/5）
- **核心指标**：`oof_auc=0.7807` · `oof_ks=0.4246` · `train_val_gap=0.0237` · `top10_lift=3.6226` · `worst_slice_ks=0.3818` · `max_vif=1.4249` · `max_feature_psi=0.0098` · `non_monotonic_count=0.0000` · `neg_coef_count=0.0000` · `in_fold_reselection=1.0000` · `selected_feature_count=10.0000` · `candidate_feature_count=11.0000` · `delta_oof_auc_vs_parent=-0.0029` · `delta_worst_slice_ks_vs_parent=-0.0204` · `bootstrap_n=1000.0000`
- **晋升依据**：经对比核验晋升为当前 Champion

## 4. 证据绑定认知与已证伪反模式

### 已验证结论
- **票税贷宽表的模型上限已触及：非线性树模型不优于单调 WOE-LR（Δ≤0.0001）**（证据：EXP01, D01）：在同一 5 折实体隔离 OOF 划分下做 4 档上限拆解：HGB_d2_Raw 0.7765、HGB_d1_WOE5 0.7764、LR_All_WOE5 0.7864、LR_Sparse 0.7836。interaction_and_bin_gap=+0.0001、linearity_gap=-0.0100、selection_loss_gap=+0.0028、total_gap=-0.0070，ceiling_reached=true（recommended_action=stop_ceiling_reached）。结论：票税宽表与 30DPD 标签的关系以单调/近似线性为主，树模型的非线性与交互并未带来增益，差距主要来自稀疏化筛选（0.0028）而非模型族。因此本轮 Champion 保持单调 WOE-LR，XGBoost 仅作同口径对照与经验卡交付，不作为默认生产模型；同时也意味着继续在模型族上进阶的边际收益很低，后续提升应转向数据（更细的票税流水粒度）与特征构造。
- **票税口径差异率(invoice_tax_reporting_gap_12m)边际区分度弱，保留靠业务解释性而非统计增益**（证据：EXP01, EXP02）：invoice_tax_reporting_gap_12m 的单变量 IV 仅 0.0674（13 个候选中最低），且缺失率 6.9%、Train-Dev 漂移 0.0560。实验中将其与 revenue_yoy（与 invoice_recent_to_norm 相关 0.523）一并剔除后，OOF AUC 0.7836→0.7807（Δ=-0.0029，95% CI [-0.0066, +0.0010] 跨零），worst_slice_ks 0.4022→0.3818。说明该特征对区分度的边际贡献在统计噪声范围内，其入模价值主要在业务解释与演示叙事（票税口径一致性、虚开/低报嫌疑）而非排序能力。后续若要提升其价值，应做口径重构（如按行业/规模标准化、区分连续多月偏离而非 12 个月均值），而不是简单保留原始比率。

## 5. 核心诊断与评审图表

![票税贷 · 受控实验显著性森林图](../../scratch/charts/005_experiment-forest-piaoshui.png)
> 共展示 2 项受控实验相对父节点的 oof_auc 变化，其中 0 项通过 95% 显著性检验；最大增益来自 E-A（+0.0000）。

## 6. 风控评审高频答辩 Q&A

- **为什么选 `EXP02`？**：该版本在评估协议 v1 下相对父节点严格控制变量推进，且通过全部生效红线校验。
- **如何防止过拟合与数据泄露？**：Critic 引擎强制核验折内重选（AP-10）、实体隔离与时间边界，并监控 Train-Val Gap 与时间切片稳定性。
- **哪些方案被淘汰及原因？**：暂无被淘汰候选方案。
