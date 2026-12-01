# 控制变量实验总账与风控评审报告（微业贷-演示）

> 生成时间：2026-12-01T16:07:22.501Z ｜ 评估协议：v1（主指标 `oof_auc`，独立 OOT 已解封）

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
| EXP01 ★ | - | anchor | eval_protocol | 开发样本 train+dev 合并 7968 笔；5 折 StratifiedGroupKFold 按 customer_id 实体隔离，每折内重做 PAVA 单调分箱、WOE 与变量筛选，评估 OOF AUC/KS；13 个已交付特征入模，OOT 锁定未使用。 | 0.8069 | - | ✓ 通过 | promoted |
| D01 | EXP01 | diagnostic | model | 同一开发样本（7968 笔、22 个数值候选特征、5 折实体隔离折）上按 4 档同折对比拆解差距：非线性交互上限(HGB_d2_Raw)、WOE 分箱损失(HGB_d1_WOE5→)、线性上限(LR_All_WOE5)、稀疏筛选损失(LR_Sparse)。仅诊断，不改变交付模型。 | - | - | ✓ 通过 | diagnostic_done |
| EXP02 | EXP01 | ablation | features | 唯一变化为特征轴：入模候选从精简 13 特征改为全量 22 个数值候选（含 revenue_12m/requested_amount/orders_30d 等高共线项与 IV≈0.004 的 active_store_count），其余（5 折实体隔离折、PAVA 单调分箱、折内重选、c_l1=0.05/c_l2=0.01、max_corr=0.75、max_vif=5）完全一致。 | 0.8069 | +0.0000 | ✓ 通过 | discarded |

## 3. 当前研究基准（Champion）

实验台选择用于后续研究；冻结模型及独立 OOT 验证以模型项目回执为准。

- **基准编号**：`EXP01` — 锚点A：实体隔离5折折内重选的 WOE-LR OOF 基线（13特征）
- **验证假设**：在折内重选的严格协议下，评分卡的 OOF 区分度（AUC≈0.80）应接近已交付 Dev 结果，且 100% 严格单调、无负系数、VIF<5、跨期 PSI<0.10，全部红线可过。
- **Critic 体检**：零泄露 · 全红线通过（红线 5/5）
- **核心指标**：`oof_auc=0.8069` · `oof_ks=0.4689` · `train_auc=0.8235` · `train_val_gap=0.0166` · `top10_lift=3.6690` · `top5_lift=4.6500` · `worst_slice_ks=0.3762` · `non_monotonic_count=0.0000` · `neg_coef_count=0.0000` · `max_vif=1.5610` · `max_feature_psi=0.0073` · `feature_count=13.0000` · `in_fold_reselection=true` · `pure_bad_slice_count=0.0000` · `dev_sample_rows=7968.0000`
- **晋升依据**：初始基准锚点自动确立为 Champion

## 4. 证据绑定认知与已证伪反模式

### 已验证结论
- **微业贷的区分度已接近线性上限，GBDT 复杂度无明显收益**（证据：EXP01, D01）：实验 D01 四档同折对比：HGB_d2_Raw 0.8030、HGB_d1_WOE5 0.7996、LR_All_WOE5 0.8080、LR_Sparse 0.8069（5 折实体隔离、7968 笔开发样本）。线性间隔为 -0.0084（负值），交互/分箱间隔仅 0.0034，筛选损失 0.0011，ceiling_reached=true。含义：本场景区分度几乎全部来自单调主效应，GBDT 的非线性与交互在本样本上无法转化为增益；因此加深模型复杂度（XGB/HGB 深树）预期只能带来 ~0.5pp 内的波动，应以白盒评分卡为主方案，复杂度只作为稳健性旁证。
- **核心区分力来自经营波动与现金缓冲，规模/门店数类变量几乎无增量**（证据：EXP01, EXP02）：训练集单变量 IV 排序：weekly_turnover_cv_13w 0.690、fixed_cost_cash_cover_months 0.684、operating_cash_margin_12m 0.637、liability_to_asset_ratio 0.455 构成第一梯队；merchant_turnover_90d 0.249、credit_inquiry_count_3m 0.210、active_sales_days_90d 0.196 为第二梯队。反例：被业务直觉重视的规模/门店数量类变量区分度极弱——active_store_count IV=0.004（仅 2 个取值）、bank_relationship_months 0.017、requested_tenor_months 0.011；且 revenue_12m 与 merchant_turnover_90d 的 |Spearman|=0.965、requested_amount 与 merchant_turnover_90d 0.851，属于同一条流水规模信息。结论：小微流水风控的信息量集中在“经营波动 + 现金缓冲 + 盈利质量”，而非“做大做多”；引入规模类冗余变量不会带来增益（EXP02 已验证 ΔAUC=+0.00005、CI 跨零）。合成数据口径，落地前需用真实数据复核 IV 量级。

## 5. 核心诊断与评审图表

![开发验证 · ROC 与 KS](../../scratch/charts/001_scorecard-dev-roc-ks.png)
> 开发验证共 1,728 笔样本（坏样本 216 笔，占比 12.5%）；AUC = 0.803、KS = 0.468，前 33% 高风险样本累计捕获 74% 坏样本。

![开发验证 · 分档坏率与分数分布](../../scratch/charts/002_scorecard-dev-score-profile.png)
> 开发验证整体坏率 12.5%，最低分档（450–537）坏率 42.8% vs 最高分档 1.2%；若按 85% 通过率截断（≥546 分），通过客群坏率降至 7.9%（拦截 46% 坏样本）。

![模型解释 · 特征贡献与 WOE 分箱](../../scratch/charts/003_scorecard-dev-feature-diagnostics.png)
> 共入模 13 个特征，主导特征 weekly_turnover_cv_13w（IV = 0.662）；关注高 IV 变量 weekly_turnover_cv_13w, fixed_cost_cash_cover_months（>0.50 需核查泄漏）

![微业贷 · 模型上限差距拆解（Dev+Train OOF）](../../scratch/charts/004_ceiling-waterfall.png)
> HGB_d2 上限 AUC = 0.8030 vs 稀疏评分卡 AUC = 0.8069（总差距 -0.0038，交互/分箱 +0.0034，筛选损失 +0.0011）；当前特征空间已逼近线性天花板，可收口止损。

![微业贷 · 受控实验显著性森林图（Δ OOF AUC vs 锚点A）](../../scratch/charts/006_experiment-forest.png)
> 共展示 1 项受控实验相对父节点的 oof_auc 变化，其中 0 项 95% CI 不跨零（显著上升 0 项、显著下降 0 项）。 最大正向变化来自 EXP02（+0.0001），CI 跨零，尚未证实正向增益。

![独立 OOT · ROC 与 KS](../../scratch/charts/007_scorecard-oot-roc-ks.png)
> 独立 OOT（2026-01-01 至 2026-05-31）共 1,632 笔样本（坏样本 257 笔，占比 15.7%）；AUC = 0.820、KS = 0.509，前 38% 高风险样本累计捕获 81% 坏样本。 相对开发验证：ΔAUC = +0.017、ΔKS = +0.041。

## 6. 风控评审高频答辩 Q&A

- **为什么选 `EXP01`？**：该版本在评估协议 v1 下相对父节点严格控制变量推进，且通过全部生效红线校验。
- **如何防止过拟合与数据泄露？**：Critic 引擎强制核验折内重选（AP-10）、实体隔离与时间边界，并监控 Train-Val Gap 与时间切片稳定性。
- **哪些方案被淘汰及原因？**：`EXP02`（Δoof_auc=+0.00005，95% Cluster Bootstrap CI [-0.00121, +0.00119] 跨零（不显著），但入模变量多 1 个、最大 VIF 由 1.56 升至 2.03、Train-Val gap 由 0.0166 升至 0.0177，解释性与稳定性均劣于锚点 A。红线虽过但无收益，保留 EXP01 为 Champion。）
