# 控制变量实验总账与风控评审报告（供应链订单贷-演示）

> 生成时间：2026-12-01T16:07:22.523Z ｜ 评估协议：v1（主指标 `oof_auc`，独立 OOT 已解封）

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
| EXP01 | - | anchor | eval_protocol | 在 Train+Dev 合并开发样本(6474笔, 坏率9.11%)上，用 StratifiedGroupKFold(customer_id 实体隔离, 5折) 做 100% 折内重分箱+重选变量的 OOF 评估，25 个候选业务特征全量入池，作为后续受控实验的评估锚点。 | 0.7823 | - | ✓ 通过 | archived |
| D01 | EXP01 | diagnostic | model | 在同一套实体隔离 5 折 OOF 折上对比 4 档模型：HGB_d2_Raw(原始数值深2) → HGB_d1_WOE5(WOE5箱深1) → LR_All_WOE5(全量25候选+WOE+LR) → LR_Sparse(L1稀疏选择)。仅改变模型/编码档位，样本、折与特征池不变。 | - | - | ✓ 通过 | diagnostic_done |
| EXP02 | EXP01 | ablation | features | 特征池从 25 个全量候选收窄为 14 个业务精简集（剔除 revenue_12m/confirmed_order_amount 等规模冗余、business_age_years/order_dispute_count 等低 IV 项与 3 个弱类别字段）；评估协议、折、LR/WOE 参数完全沿用 EXP01。 | 0.7786 | -0.0037 | ✓ 通过 | archived |
| EXP03 | EXP02 | ablation | features | 以 EXP02 的 14 特征为基底，加回被剔除但在 EXP01 折内重选仍保留的 revenue_12m、business_age_years、order_dispute_count_12m，成 17 候选；评估协议、实体隔离 5 折、LR/WOE 参数完全沿用 EXP02。 | 0.7823 | +0.0037 | ✓ 通过 | candidate |
| EXP04 ★ | EXP02 | ablation | features | 不再用 IV>0.13 + |rho|<0.85 的人工规则，改为在同一 25 候选池上由 fit_clean_lr 的 L1 正向选择自动生成特征集（15 个）；折、协议与 LR/WOE 参数沿用 EXP01/EXP02。 | 0.7831 | +0.0045 | ✓ 通过 | promoted |
| D02 | EXP02 | diagnostic | encoding | 保持 EXP02 的 14 特征与折本身不变，仅将 WOE 分箱细度从 max_bins=5 提升到 8（保留单调约束与平滑），观察 AUC 是否回升且单调红线仍为 0。 | 0.7834 | +0.0048 | ⚠ 告警(1) | discarded |

## 3. 当前研究基准（Champion）

实验台选择用于后续研究；冻结模型及独立 OOT 验证以模型项目回执为准。

- **基准编号**：`EXP04` — E · 数据驱动选择：折内 L1 正选集 替代 人工业务精简集
- **验证假设**：算法自动选择能保留拥有边际增益的规模/成熟度/争议特征，从而比人工规则更贴近全量天花板（预期显著优于 EXP02，接近锚点）。
- **Critic 体检**：零泄露 · 全红线通过（红线 5/5）
- **核心指标**：`oof_auc=0.7831` · `oof_ks=0.4336` · `train_auc=0.8096` · `train_val_gap=0.0264` · `group_auc=0.7839` · `top10_lift=3.5899` · `top5_lift=4.8430` · `worst_slice_ks=0.3871` · `feature_count=15.0000` · `max_vif=1.5175` · `max_feature_psi=0.0128` · `non_monotonic_count=0.0000` · `neg_coef_count=0.0000` · `delta_oof_auc_vs_EXP02=0.0045` · `delta_oof_auc_vs_EXP01=0.0008` · `n_selected_pool=15.0000` · `dev_rows=6474.0000`
- **晋升依据**：晋升 EXP04 为新 Champion：在 25 候选池上由 fit_clean_lr 的 L1 正向选择自动生成 15 特征，OOF AUC 0.7831（三者最高，vs 父节点 EXP02 Δ+0.0045，95% 实体聚类 CI [0.0011,0.0077] 显著为正；vs 锚点 EXP01 Δ+0.0008 不显著）。全部红线通过（train_val_gap 0.0264、max_vif 1.52、max_feature_psi 0.0128、非单调 0、负系数 0）。该结果直接证实 EXP02 的短板二——人工 IV/共线性规则误删了折内仍会选入的边际信息特征；数据驱动选择优于人工业务精简。

## 4. 证据绑定认知与已证伪反模式

### 已验证结论
- **供应链订单贷风险主要由经营现金流与核心买方回款履约驱动，而非行业/区域属性**（证据：EXP01）：Train-only 单变量筛查（workspace/feature_screening.csv，5070 笔）：operating_cash_margin_12m IV=0.511（缺失率 4.9%）、buyer_avg_payment_delay_days IV=0.437（缺失 6.3%）、liability_to_asset_ratio IV=0.369（缺失 5.2%）为最强三变量；履约类中 on_time_delivery_share_12m 0.218、anchor_buyer_credit_tier 0.181、anchor_buyer_revenue_share 0.175、order_cancellation_share_12m 0.114、anchor_trade_relationship_years 0.084 依次递减。方向与业务一致：回款延迟越长、核心买方分档越差、准时交付率越低，坏率越高。规模类字段 revenue_12m 与 open_order_backlog 的 |rho|=0.892、confirmed_order_amount 与 requested_amount |rho|=0.958，属冗余，只保留 order_amount_to_request 与 open_order_backlog。行业/区域/渠道类字段 IV≤0.015，无增量信息。
- **该场景风险近似线性主效应，WOE-LR 优于深树；瓶颈在变量选择而非模型复杂度**（证据：EXP01, EXP02）：同一套实体隔离 5 折 OOF 上：HGB_d2_Raw AUC 0.7720 < HGB_d1_WOE5 0.7764 < LR_Sparse 0.7823 < LR_All_WOE5 0.7877（ceiling_reached=true，recommended_action=fix_selection_loss）。深树与交互未带来增益，说明本场景标签主要由近似线性的主效应驱动，白盒评分卡在此数据上不牺牲区分度、反而更优。瓶颈在变量选择：全量候选池的 WOE-LR 比 L1 稀疏选择高 0.0055 AUC，再精简到 14 个业务特征又损失 0.0037（CI [-0.0067,-0.0009]，显著）。因此首版 Champion 采用全量候选池 + 折内重选，不采用人工精简集；树模型的价值主要留作非线性的反证与后续 XGBoost 同折对照。
- **供应链订单贷人工特征精简须以折内重选信号复核，低IV不等于无边际增益**（证据：EXP02, EXP03）：EXP02 精简集（14 特征，AUC 0.7786）相比全量锚点 EXP01（0.7823）损失 0.0037，经 EXP03 反推证实：该损失 100% 来自被人工规则（IV>0.13 + |rho|<0.85）误删的 3 个折内重选仍会保留的特征——revenue_12m（折内被选入，提供规模维度）、business_age_years（经营成熟度）、order_dispute_count_12m（履约争议）。EXP03 把这 3 项加回后 AUC 精确回到 0.7823（vs EXP01 Δ=0.0000）。经验：单变量 IV 低或与保留项成对相关，不代表在多元 LR 中无边际增益；人工业务精简须以折内重选信号复核，否则会砍掉有价值信息。
- **L1与人工加回的保存特征清单一致，编码细度诊断触发单调红线**（证据：EXP03, EXP04, D02）：保存的 EXP03 与 EXP04 的 selected_features 列表均为 15 项且一致；OOF AUC 分别为 0.7823 和 0.7831，差 0.0008。记录支持保存特征清单一致；折内选择过程和最优性仍需独立验证。EXP04 相对父节点 EXP02 的 ΔAUC +0.0045、95% CI [0.0011, 0.0077] 为正，五条红线通过，当前研究基准仍为 EXP04。D02 编码细度诊断把 max_bins 从 5 提至 8，OOF AUC 0.7834，但 non_monotonic_count=1，触发严格单调红线，已 discarded；保存结果文件中的旧键 EXP05 对应当前诊断 D02。上述均为开发期研究证据，不改变此前冻结的 14 特征模型。

## 5. 核心诊断与评审图表

![供应链订单贷 · 特征迭代与编码诊断（开发期 OOF）](../../scratch/charts/009_experiment-forest-v2.png)
> 共展示 4 项受控实验相对父节点的 oof_auc 变化，其中 4 项 95% CI 不跨零（显著上升 3 项、显著下降 1 项）。 最大正向变化来自 D02（+0.0049）。 D02 为编码诊断，触发非单调红线，未晋升；当前研究基准为 EXP04。

## 6. 风控评审高频答辩 Q&A

- **为什么选 `EXP04`？**：该版本在评估协议 v1 下相对父节点严格控制变量推进，且通过全部生效红线校验。
- **如何防止过拟合与数据泄露？**：Critic 引擎强制核验折内重选（AP-10）、实体隔离与时间边界，并监控 Train-Val Gap 与时间切片稳定性。
- **哪些方案被淘汰及原因？**：`D02`（D02 编码细度诊断不可晋升：max_bins 由 5 提到 8 虽使 OOF AUC 升至 0.7834（vs EXP02 Δ+0.0049，CI [0.0018,0.0080] 显著为正），但实测 non_monotonic_count=1、band_monotonicity_violations=2，触发「100% 严格单调分箱」红线（红线 4/5）。说明更细的 WOE 分箱在不加单调约束时会破坏单调性；若需利用更细分箱优势必须先强化单调合并约束。保留为反模式认知。）
