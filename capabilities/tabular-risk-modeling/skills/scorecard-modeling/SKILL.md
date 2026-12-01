---
name: scorecard-modeling
description: "开发、复核或继续中断的 WOE-LR 二分类评分卡项目，适用于建模口径确认、基线交付、变量贡献与同样本对照。"
---

# 评分卡建模

## 交付首版评分卡

续做时用 `project["resume"](CASE_ROOT)` 读取当前口径。确需变更口径时，把返回的 `revision` 作为 `record_scope(..., previous=revision)` 的参数。逐笔预测里的标签和风险概率列为 `actual_label` 与 `bad_probability`。`scorecard_details.json` 中的 `features` 是数组，每项用 `feature` 标识变量。

“先做一版”“可独立复核”“给一页说明”是首版交付。所需输出是冻结模型、开发验证逐笔评分、核验回执和简要说明时，按以下顺序执行。

1. 在一个 `python_exec` 中读 `load_dictionary()`、宽表字段和样本汇总，加载 `load_resource_script(Path(r"<dev_read 返回的资源目录>") / "scripts/scorecard_project.py")` 到 `project`。首次或续做都可用 `project["resume"](CASE_ROOT)` 读取已记录的状态。有主宽表时可直接读取 `load_table("inputs/dataset.csv")`，只输出口径所需的汇总。
2. 核对标签和特征时点后，在一个 `python_exec` 中用 `project["record_scope"](CASE_ROOT, terms)` 记录口径并拿到 `revision`，按已核实的边界生成 `workspace/` 下的训练和开发验证文件。若需要历史做法，在交付前检索 vKnow，优先查样本口径或同类模型案例。
3. **单独调用 `deliver_scorecard_baseline`**。项目状态为 `fit_baseline` 时传 `fit: {revision, trainPath, validationPath, features}`，由工具训练、冻结并核验。`fit_baseline` 是返回的状态名。首版直接交付时这一步就完成训练。项目已有冻结基线时省略 `fit`。

把独立 OOT 的时间、是否执行及案例适用范围写进 `note`，把支撑结论的 vKnow 来源 ID 填入 `citationIds`。开发验证的样本、实际时间、指标和标签字典原文由交付工具提供。历史案例未披露的标签定义、表现期或切分日期按未知处理。说明标签成熟度时，依据项目字典中的统计截止和标签成熟状态，或实际放款时点。申请日用于划分申请样本。

用户明确要求报告文件、独立脚本、图表或对照时，先完成指定的交付项。独立训练或研究时可以调用 `project["baseline"]`，下文提供项目接口。对于明确要求的分数分档，按分数区间下界从低到高排列，逐档给出区间、样本数和实际坏率。按表头顺序描述坏率变化，保留数据里的局部回升或持平。

## 核对建模口径

按用户的问题选择方法。先核实标签 1 的事件含义、特征的可用时点、主体和时间字段，以及哪些数据用于训练、开发验证和最终测试。已有明确口径和授权直接沿用；缺少会改变正确性的信息时再询问。

核对标签时，查项目字典、已有口径和用户回答，确认事件定义、0/1 方向及适用的表现期。若关键定义缺失或冲突，先完成主键、日期、覆盖范围和缺失情况等不依赖标签语义的检查。把同一标签剩余要确认的内容合成 `ask_user` 的一个自由文本问题，删去材料已回答的部分，等用户回答再做监督分箱、特征筛选、交叉验证、训练或冻结模型。这个顺序也适用于临时实验。违约率看起来合理、变量与标签方向符合经验，都不能证明标签的业务含义。

例如字典只写“`flag` 是系统导出的 0/1 字段”，问“请确认 `flag=1` 对应的事件、判定阈值与放款后表现期，以及当前样本是否均已走完该表现期。” 让用户用原业务口径回答。首版所需的开发数据已具备时，已有的申请时点变量可以用于交付，独立 OOT 未拿到就说明未执行。额外变量与独立 OOT 都可在首版之后补充，无需作为本次提问的一部分。

评分卡适合强调分箱解释和稳定评分刻度的任务。可依据数据选择分箱、变量筛选、正则化和验证方式；下面的分位分箱示例不规定所有任务都走同一流程，也不预设 IV、AUC 或 KS 的业务门槛。

实现配套脚本或准备最终评估时，阅读[数据与模型契约](../../references/modeling-contract.md)。脚本提供训练期拟合的分箱、平滑 WOE、LR、JSON 模型和评分刻度，拒绝明显的标签/主体/时间入模与划分重叠。分箱、编码和变量筛选均只在训练数据上拟合；使用交叉验证时，在每个训练折内重新拟合。

## 开始和继续项目评分卡

中断后继续时，先按首版步骤重新加载脚本并调用 `project["resume"](CASE_ROOT)`。项目记录、样本文件和冻结模型保存在工作台，服务重启会清空 Python 变量。按 `resume` 返回的状态及下列工具或函数继续。

- `record_scope`：结合宽表、字典和已有回答写入样本单位、预测时点、标签字段和事件含义、表现期、切分依据，以及已排除的字段与来源。`ask_user` 的回答可按会话、请求、问题编号和原话核验。旧项目已有模型时先核对其训练依据。项目记录是工作记录，不能充当新的业务批准。
- `fit_baseline`：首次交付用 `deliver_scorecard_baseline(fit=...)`。已有中断的 `baseline_plan` 时，用 `project["baseline"]` 沿用已记录的切分、特征及 `params`，冻结后调用交付工具。
- `verify_baseline`：首版基线可调用 `deliver_scorecard_baseline`，由它在原开发验证集上计算逐笔概率、分数、AUC 和 KS。用户指定其他交付项时，也可先用项目脚本独立核验。
- `resume_comparison`：对 `comparisons` 中标记为 `interrupted` 的实验，沿用原问题、特征和参数调用 `compare`。已写完的冻结模型会继续登记，同一配置沿用已有预算。
- `review_baseline` / `review_comparison`：读取对应实验的 `error` 并定位失败原因。修复后重试；对照无法完成时，交付已核验基线并说明尚未回答的问题。
- `deliver`：已有可复核的基线，按「交付首版评分卡」调用交付工具。用户要求对照时，先说明要验证什么、相对基线改变什么，再调用 `compare`。同配置复用；追加实验预算默认 1 个不同配置。
- `review_inputs` / `review_splits`：展示变化，核对原口径是否适用，并重新生成受影响的标签、样本或切分。确认适用后用 `previous=state["revision"]` 更新口径；引用旧版本的训练或核验将被拒绝。

```python
# 示例值均须替换为本项目实际口径与出处。若使用问答引用，在 sources 中录入
# {"session_id": ..., "request_id": ..., "question_id": ..., "quote": "回答中的原文"}。
# 编号可从项目 runtime/agent-interactions.json 中与本次问题匹配的已回答记录读取。
terms = dict(sample_unit="一笔企业申请", prediction_time="申请日", target="bad",
             label_definition="1=借据逾期满30天，0=未达到", performance_window="放款后180天",
             split_rule="按项目字典约定的申请日期边界划分", id_column="customer_id", time_column="observed_at",
             excluded_features=["post_loan_status"], sources={"label": "数据字典 bad 行", "split": "项目委托书第2节"})
state = project["record_scope"](CASE_ROOT, terms)
rev = state["revision"]
print(rev)
```

有了 `rev` 和两份切分文件后，给 `deliver_scorecard_baseline` 传 `fit`。独立研究需要暂停在冻结阶段时，沿用 `project["baseline"]`。

口径更正后在新版本核验，历史模型留在原目录。低层 `train_scorecard.train` 仍支持独立脚本与合成示例。项目基线及正式对照通过上述入口保存，开发验证与最终独立测试分别报告。

标签、表现期、输入或切分依据变更后，若重新核对得到完全相同的训练与验证文件，向 `baseline` 传入 `split_reuse_reason` 写明核查证据。比如，将表现期从 180 天改为 90 天，应先核对事件日期并重算标签，再决定能否复用旧切分或模型。

如确认旧评分卡的标签定义和划分仍适用，向 `baseline` 传入 `existing_model=原模型目录`。脚本核对输入哈希、字段、有效参数与模型类型后复用，无需拟合。一个具体的对照可写成 `project["compare"](CASE_ROOT, rev, "加入发票利用率是否改善同一批企业的区分度？", ["income", "utilization", "invoice_ratio"])`。按返回的基线哈希和同一验证集比较结果。

将示例路径、字段和参数替换为已核实的项目口径。数值分箱端点与分类映射保存在训练期预处理里；未知分类使用中性 WOE 0。训练支持可选参数 `binning="tree"`（决策树分箱）与 `monotonic=True`（训练集单调合并），训练期产出 `scorecard_details.json`（含每特征 IV、VIF、完整分箱与评分卡刻度分数）。检查稀疏分箱、缺失分组和系数方向是否支持解释；需要自定义分箱或特征选择时，在项目中适配代码并重新验证。

项目脚本还提供：
- `project["evaluate_oot"](CASE_ROOT, rev, oot_path)`：对冻结基线执行独立 OOT 验证，同时计算相对开发验证集的分布稳定性（PSI）和分数分档坏率。
- `project["export_report"](CASE_ROOT, rev)`：生成图文并茂的评审报告 `workspace/scorecard/report_<rev>.md`（自动嵌入对应诊断图表与图注），并同步导出业务可直接使用的分箱刻度表 `scorecard_scale_<rev>.csv` 与通过率策略截断测算表 `strategy_cutoff_<rev>.csv`。
- 右侧成果画布会在开发验证核验后生成 ROC/KS、风险排序（含 95% Wilson CI）与通过率策略收益曲线、白盒特征 IV/VIF 与 WOE 单调性诊断图；独立 OOT 完成后自动生成 Dev vs OOT 叠绘区分度对照、OOT 策略收益及 Score PSI + Feature CSI 稳定性双图。已完成的项目可调用 `project["publish_charts"](CASE_ROOT)` 补齐或刷新图表。

开发验证可以支持选择新版本，每个版本使用新的输出目录。模型文件、预处理与清单保存并生成 SHA256 后，再对独立测试数据调用 `shared.py` 中的 `evaluate`。测试结果用于最终报告，不能反馈到本轮调参。

`shared.predict(model_dir, frame)` 返回标签 1 的概率；`shared.score(model_dir, frame)` 返回评分，高事件概率对应低分。报告使用实际计算的开发和测试指标、输入与模型校验和，以及尚未验证的业务假设。合成示例的入口是 [demo.py](../../scripts/demo.py)。

## 受控迭代优化与实验主控台工作流

当项目不是一次性首版交付，而是需要多轮**控制变量迭代、差距归因拆解、防泄露硬化或评审封板**时，请遵循 [受控实验协议](../../references/controlled-experiment-protocol.md)，配合工作台的 `research_*` / `propose_experiments` 工具与 `<能力目录>/scripts/experiment_engine.py` 开展工作：

1. **先读研究状态**：每轮开始先调用 `research_state_read` 确认当前 Champion、生效红线、评估协议与已证伪路线；保持独立 OOT 默认锁定（仅在收敛封板并经用户解封后测一次）。
2. **底盘审计与双锚点拆解**：用 `experiment_engine.py` 的 `audit_dataset` 排查纯坏切片（`AP-08`）与跨期 PSI；用 `evaluate_scorecard_oof`（100% 折内重分箱重选，杜绝 `AP-10`）和 `decompose_ceiling`（4 档同折对比）建立锚点与差距归因，并调用 `research_record_experiment` 写入实验台接受自动 Critic 审计。
3. **提案点菜与严格单变量消融**：每轮只聚焦一个控制变量轴（`data` / `features` / `encoding` / `model`），在伴飞模式（`copilot`）下调用 `propose_experiments` 给出 2–4 个候选对照方案供用户勾选，再按选中项依次执行、记录 Delta 与 `paired_cluster_bootstrap` 显著性。
4. **晋升、反模式沉淀与无损交付**：满足全部红线且通过 Critic 审计的胜出实验通过 `research_update_state(action="promote")` 晋升；被证伪路线及时标记 `discard` 并沉淀 `anti_pattern` 认知；收敛后用 `export_portable_scorecard` 导出无损 JSON + 零依赖推理脚本 + `atol=1e-12` 重放回执，并生成评审答辩报告。
