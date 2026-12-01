# 受控变量建模与科学探索协议（Controlled Experiment Protocol）

本协议将资深风控建模的全链路实践抽象为 **“外部化研究世界模型 + Strategist / Runner / Critic 三责制衡 + 确定性防泄露原语”**，确保每一轮迭代都能干净归因、守住红线、及时止损。

## 1. 三责制衡闭环

1. **Strategist（规划者）**：每次行动前先读取当前研究状态（`research_state_read`），基于当前 Champion、待解异常与已证伪路线提出**单一可控假设**。
2. **Runner（执行者）**：在 `python_exec` 中加载 `experiment_engine.py` 执行实验，保持除声明变量轴以外的样本、切分、评估协议严格一致。
3. **Critic（独立审计者）**：每次调用 `research_record_experiment` 登记实验时，宿主自动执行 Critic 审计：
   - **单变量检查**：`changedAxis == "composite"` 会触发变量混杂警告；
   - **防泄露拦截**：检查主体重叠、时间穿越、折内端到端重选（`in_fold_reselection`）及是否违规偷看 OOT；
   - **动态红线校验**：自动核对 `non_monotonic_count == 0`、`neg_coef_count == 0`、`max_vif <= 5`、`max_feature_psi < 0.1`、`train_val_gap <= 0.05` 及用户新增红线；
   - **噪声与拆东墙检查**：结合 Cluster Bootstrap 95% 置信区间和跨切片一致性，识别统计噪声与局部掉点。

## 2. 四类一等实验（不要唯分数论）

| 实验类型 (`kind`) | 目的 | 常见触发时机 |
| --- | --- | --- |
| `anchor` | 建立可比坐标系与物理基线 | 锁定口径后的第一版评分卡 / 浅层树基线 |
| `diagnostic` | 拆解差距归因，不以涨分为目的 | LR 明显落后树模型时运行 `decompose_ceiling`、审计纯坏切片/异构机构 |
| `ablation` | 锁死其余一切，单变量对照验证帕累托增益 | 增删衍生特征组、稳定性过滤、共线性瘦身、单调约束、正则强度 |
| `falsification` | 反事实/边界压测，证明“已无可挖空间”以自信止损 | 加回被删切片反证、放宽 PSI/权重边界、确认单源物理天花板 |

## 3. 五层控制变量先后次序

1. **第 0 层（锁定底盘）**：核清标签、表现期、主体与时间切分；调用 `audit_dataset` 排查重复冲突与 `count == bad` 纯坏切片。
2. **第 1 层（双锚点与上限拆解）**：跑出受控评分卡基线 + 浅层树上限，用 `decompose_ceiling` 拆解 `HGB_d2_Raw -> HGB_d1_WOE5 -> LR_All_WOE5 -> LR_Sparse` 三段差距。
3. **第 2 层（大杠杆：排雷与业务衍生消融）**：剔除高漂移/政策失效/孤立单月/反直觉代理列；按业务组做受控增量消融，只保留开发 OOF 与分组 OOF 双涨特征组。
4. **第 3 层（中杠杆：瘦身与合规硬化）**：使用 `pava_monotonic_binning` + `fit_clean_lr` 满足 0 非单调、0 负系数、VIF <= 5。
5. **第 4–5 层（小杠杆调参与 OOT 终验）**：收敛后仅调关键正则，使用 `paired_cluster_bootstrap` 检验显著性；独立 OOT 默认锁定（`ootLocked=True`），仅在收敛封板由用户解封后做一次最终验真，并调用 `export_portable_scorecard` 导出无损 JSON + 独立推理脚本（`atol=1e-12` 重放）。

## 4. 高危反模式避坑字典（AP-01 ~ AP-10）

- **AP-01**：入模 L1 筛选前对全池做全局 `while max(VIF) > 5` 误杀中枢特征（改用 `fit_clean_lr` 先 L1 正选再 `coef*std` 去相关后置 VIF）。
- **AP-02**：保留受政策/制度切换影响的作废或红冲类字段，导致 OOT PSI 飙升。
- **AP-03**：放宽训练内跨期/跨组 PSI 滤网，换取局部微涨却崩坏整体稳定性。
- **AP-04**：过度放宽分箱粒度（`>6` 箱）导致开发集过拟合。
- **AP-05**：孤立远期单月列直接入模，易受季节错月扰动且难解释。
- **AP-06**：在缺真实成本口径时引入反直觉代理盈利指标（Dev 虚高、OOT 掉点）。
- **AP-07**：未证实偏差前盲目对大机构样本降权，放大小样本噪声。
- **AP-08**：保留 `count == bad` 的 100% 纯坏单边污染切片，拖垮 OOF 与校准。
- **AP-09**：把小样本或未成熟年份硬并入 OOT 凑数，应单列外部参考。
- **AP-10**：用全量开发集固定特征清单跑交叉验证（M1 陷阱），必须 100% 折内端到端重选。

## 5. Python + Workbench 工具协同示例

```python
eng = load_resource_script("<能力目录>/scripts/experiment_engine.py")
audit = eng["audit_dataset"](df_dev, target="bad", id_column="cust_id", time_column="apply_date", group_column="bank")
oof = eng["evaluate_scorecard_oof"](df_dev, target="bad", features=cand_features, id_column="cust_id", time_column="apply_date", group_column="bank")
ceil = eng["decompose_ceiling"](df_dev, target="bad", features=cand_features, id_column="cust_id", group_column="bank", sparse_oof_probs=oof["oof_probabilities"])
```

将 `oof` 与 `ceil` 指标分别通过 `research_record_experiment` 写入实验台；调用 `eng["plot_ceiling_waterfall"](ceil)` 和 `eng["plot_experiment_forest"](runs)` 可直接生成上限拆解瀑布图与 95% 置信区间森林图（归类为 `diagnostic`，并可在 `research_record_experiment` 中传入 `chartFilenames` 绑定到 Champion 卡片）；需要让用户选择下一轮方向时，调用 `propose_experiments` 端出 2–4 个单变量对照提案供勾选。

- `oof["oof_probabilities"]` 是 NumPy 数组，用 `np.save` 落盘并用 `np.load(..., allow_pickle=False)` 恢复。完整实验结果也可用 `eng["shared"].write_json(path, oof)` 保存，再用 `read_json` 恢复；该接口保留数组和 NumPy 标量的数值，并拒绝 NaN/Infinity。`json.dump(..., default=str)` 会把数组变成可能含省略号的字符串，不能用于实验续跑。
- 拆解结果在 `ceil["models"]`，按模型名索引。登记时填写 `title`，根实验用 JSON `null`，并在引用前确认产物已落盘。
- OOT 解封状态读取 `evalProtocol.ootLocked`。核验是否完成时查模型的 OOT 回执和逐笔预测路径。
- 用 `inspect.signature(save_chart)` 查看内核图表接口。需要核对能力脚本实现时，用 `dev_read` 读取脚本。

## 6. 返回值与续跑口径

| 对象 | 结构 | 读取方式 |
| --- | --- | --- |
| `load_resource_script(...)` | 函数字典 | `project["resume"](CASE_ROOT)`；不会将入口脚本注册为 `sys.modules` 中的同名模块 |
| `project["resume"](CASE_ROOT)` | 当前版本视图 | 从返回值取 `revision`、`verification`、`oot_evaluation`；底层 `project.json` 使用 `active` / `versions` 存储 |
| 开发验证或 OOT 逐笔预测 | DataFrame | 标签为 `actual_label`，概率为 `bad_probability`；评分卡另有 `score` |
| `scorecard_details.json["features"]` | 数组 | 逐项读 `item["feature"]` 和 `item["iv"]` |
| `decompose_ceiling(...)` | 模型名到指标的映射 | 用 `ceil["models"].items()` 遍历，不读取 `tiers` |

EDA 的数值候选用 `df.select_dtypes(include="number")` 选取，再排除标签、主体和时间字段。日期列不能参加均值、方差或相关性计算；分类列不能用强制转数值后的空数组计算 PSI，应保留分类口径或说明没有可计算的有限样本。

复用 OOF 概率前核对一维形状、行数、主体顺序和数据版本。`decompose_ceiling` 会在训练前拒绝长度不匹配、非有限或超出 `[0, 1]` 的数组。指定 `id_column` 时，实体不足或组间标签无法支持当前折数会明确报错；须在同一实体隔离规则下调整折数或补充样本，再将变化登记为评估协议实验。
