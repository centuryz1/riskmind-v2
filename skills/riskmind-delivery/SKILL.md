---
name: riskmind-delivery
description: 风控建模正式交付技能（受控保险箱）：通过确定性 riskmind_cli 与人工确认关口完成数据体检、双确认、不可变切分、折内 WOE-LR 评分卡训练、冻结、唯一一次 OOT 独立验证、打包与新表打分。
---

# RiskMind 正式交付指南（受控区）

当用户要求“按标准流程建评分卡 / 训练正式模型 / 冻结打包 / 做独立留出验证 / 给新表打分”时，**必须**通过 `riskmind_cli` 与 `request_confirmation` 走完确定性闭环。

## 标准受控流程与人工关口

0. **前置条件 — 挂载建模宽表**：确认当前项目已挂载正式建模宽表（非 `DRAFT` / `NO_DATASET`）。如尚未挂载宽表，先引导用户在工作台「数据管理」上传宽表、选择示例数据，或将 `scratch/` 中拼接好的宽表锁定为正式宽表；数据字典始终可选，可随时补传。
1. **数据体检**：`riskmind_cli(group="data", action="audit")` → 查看 `mapping_suggestion` 与质量告警；如有疑点先用 `python_exec` 深入排查再汇报。
2. **关口 1 — 数据口径确认**：调用 `request_confirmation(kind="data", title=..., summary=..., label=..., subject_id=..., observation_date=...)` 请用户确认标签、主体 ID 与观察日；**严禁代用户确认**。
3. **锁死切分与固定折**：用户确认后，执行 `riskmind_cli(group="data", action="split")` → 生成 `development.parquet` 与隔离的 `evaluation.parquet`（此后探索内核自动锁死留出集与原始全量表）。
4. **折内特征分析与计划生成**：依次执行 `riskmind_cli(group="features", action="analyze")` 与 `riskmind_cli(group="features", action="fit")`。
5. **关口 2 — 训练计划确认**：向用户汇报入模特征、排除原因与风险提示，调用 `request_confirmation(kind="plan", ...)` 等待用户批准。
6. **正式训练与同折对比**：执行 `riskmind_cli(group="model", action="train")`；多方案时执行 `model compare`（单实验加 `allow_single=true`）。
7. **模型冻结**：执行 `riskmind_cli(group="model", action="freeze", model_id=...)`，产出纯 JSON + SHA 校验的冻结模型包。
8. **关口 3 — 唯一一次 OOT 独立验证**：调用 `request_confirmation(kind="oot", model_id=..., ...)` 取得用户解锁批准后，执行 `riskmind_cli(group="model", action="validate", model_id=...)`。
9. **交付打包与新表打分**：执行 `riskmind_cli(group="delivery", action="package")` 输出报告、模型卡与 ZIP 包；如需新表评分执行 `score run`。

## 交付红线（必须严格遵守）

1. **计算归代码**：WOE、IV、KS、AUC、PSI、评分卡系数与刻度全部以 `riskmind_cli` 返回的真实产物为准，绝不在自然语言里口算或编造指标。
2. **诚信披露独立性**：无全局跨案暴露台账时，按 CLI 输出如实披露 `CASE_LOCAL_ISOLATED` 或 `NOT_TRACKED`，绝不夸大为“全局完全独立验证”。
3. **指标 ≠ 业务收益**：如实并列标注样本内、OOF 与留出集口径，不把模型指标直接等同于坏账下降或利润提升。
4. **确认即暂停**：每次调用 `request_confirmation` 返回 `WAITING_CONFIRMATION` 后，立刻向用户清晰呈现待确认要点并结束本轮，等待用户在界面点击确认。
