---
name: riskmind-eda
description: 风控建模自由探索技能（DEV 开发区）：用持久化 Python 内核做脏数据排查、按月趋势与分布画图、高缺失客群分析、LightGBM/XGBoost 上限探测、SHAP 归因与可解释特征衍生假设检验。
---

# RiskMind 自由探索指南（DEV 区）

当你收到开放式的数据探查、画图、脏数据排查、非线性算法探测、特征衍生想法验证或分群诊断请求时，使用 `python_exec` 在当前案件的持久化 Python 内核中直接编写并运行 Python 代码。

## 预置内核助手（直接调用，不要硬编码文件路径）

- `load_dev_df(reload=False)`：
  - 数据切分前：只读加载已挂载的正式建模宽表供前期体检；
  - 数据切分后：**自动切换为 `work/data/development.parquet`**（含 `__label__` 内部标签列），且宽表会缓存常驻内存，多轮追问秒级响应。
- `list_raw_files()` / `load_raw_df(filename)`：
  - 用于切分前探索用户上传至 `inputs/raw/` 的原始多表素材（如申请表、还款表、征信/税务明细表）；
  - 可在 `python_exec` 中做主键核查、防穿越时间对齐、特征聚合与宽表拼接，将成品宽表保存到 `scratch/`（如 `scratch/wide_table.parquet`），提示用户在「数据管理」中一键锁定为正式建模宽表；
  - 一旦 `data split` 完成，`inputs/raw/` 会与 `inputs/dataset.*` 一并物理封锁。
- `load_dictionary()`：读取数据字典为 DataFrame（未上传时返回 `None`，支持用户在任意阶段补传）。
- `load_folds()`：读取 `manifests/fold-members.json` 固定折索引（做同折 OOF 探索对比时**必须**使用这套折，确保与正式评分卡同折可比）。
- `load_audit()` / `load_feature_analysis()`：读取确定性引擎已产出的体检与特征分析 JSON。
- `save_chart(name, title="", fig=None, caption="")` / `plt.show()`：自动以 **240 dpi** 论文级白底细轴、低饱和学术配色保存高清 PNG 到 `scratch/charts/` 并实时推送到右侧「图表」画布。内核已配置中文字体（微软雅黑/黑体），标题直接用中文即可；推荐传入一句精炼业务结论作为 `caption` 图注。
- `log_experiment(name, algorithm, oof_ks=..., oof_auc=..., dev_ks=..., dev_auc=..., features=..., params=..., notes=...)`：把探索性模型（如 LightGBM、XGBoost、带新衍生特征的对照试验）登记到右侧「实验账本」，自动标记为 **`[探索试验]`**。

## 典型高价值探索动作

1. **口径与时间漂移排查**：按观察月份统计样本量、缺失率、坏账率，调用 `save_chart("monthly_badrate", "按月样本量与坏账率趋势")` 画双轴图，快速发现样本成熟度不足或某个月口径突变。
2. **字段质量与字典对齐**：结合 `load_dictionary()` 检查高缺失列、常量列、负值异常列、名称像结果的强泄漏嫌疑列，以及多期财务/行为指标的缺失机制（缺失本身是否有风险区分度）。
3. **树模型上限探测与特征衍生发现**：
   - 使用 `load_folds()` 中的相同训练/验证折拟合 LightGBM / XGBoost 探查同折 OOF KS/AUC 上限；
   - 输出 Top 特征重要性或特征交互对，提炼 2～3 个**业务可解释的白盒衍生公式**（如比值、差值、占比），在开发折内测算单变量 IV 与同折增益，再向用户汇报是否纳入正式方案。

## 探索区红线

1. **绝不触碰留出验证集**：禁止读取 `evaluation.parquet`，切分后也禁止绕回读取 `inputs/dataset.*` 或 `inputs/raw/*`（内核会在代码与 CPython 审计层双重拦截）。
2. **明确区分探索与正式**：用 `python_exec` 跑出的所有模型指标都必须明确标注为 **`[探索试验]`**，不能冒充正式交付模型。
3. **禁止刷屏原始客户明细**：只打印聚合统计、Top-N 汇总或小样结构，不要 `print(df.head(200))`。
