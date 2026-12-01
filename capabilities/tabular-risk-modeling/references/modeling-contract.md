# 表格建模脚本契约

能力包通过两个 Skill 提供方法，通过 Python 脚本提供可复用基线，不参与通用 Agent 的工具注册、会话或项目状态机。

## 输入与划分

`train_scorecard.train` 与 `train_xgboost.train` 使用相同签名：

```python
train(train_path, validation_path, target, features, output_dir,
      *, id_column=None, time_column=None, params=None) -> dict
```

输入支持 CSV、CSV.GZ、TSV、TSV.GZ、Excel 与 Parquet。标签必须为非缺失的 0/1，每个用于计算 AUC/KS 的划分都需要两类样本；1 的业务含义由项目口径确定。`features` 必须显式给出，不能包含标签、已指定的主体或观察时间字段。

训练、开发验证与最终测试使用独立文件。指定主体字段时拒绝跨划分主体重叠；省略主体字段只能核对相同样本行和输入文件，无法证明客户层面的隔离。指定时间字段时必须满足前一划分最大时间严格早于后一划分最小时间，时间格式须为可解析的日期或时间戳。

脚本不自动确定标签成熟期、业务可用时点、数据抽样代表性或衍生变量的因果泄漏。真实任务需要核实这些口径；不能将程序校验等同于业务审批。显式特征检查也不能自动识别所有标签衍生字段。

## 训练与模型保存

训练期拟合所有分箱、WOE、分类映射、缺失填充与模型。开发验证只计算指标，示例不使用它拟合预处理；后续适配可用开发验证进行参数选择。每个新版本使用空输出目录，现有文件和冻结模型不被覆盖。

| 文件 | 内容 |
| --- | --- |
| `preprocess.json` | 特征顺序、训练期分箱或编码与缺失回退 |
| `model.json` | 评分卡系数与刻度，或真实 XGBoost Booster |
| `manifest.json` | 参数、输入 SHA256、主体/行哈希、时间边界与开发指标 |
| `freeze.json` | 上述三份文件的 SHA256 与组合模型 SHA256 |

评分卡使用平滑 WOE 和 LR。未知分类回退为 WOE 0；数值缺失使用训练期缺失组 WOE。评分公式为：

`score = base_score + pdo / ln(2) × (ln((1 - p) / p) - ln(good_bad_odds))`

`p` 是标签 1 的概率，基准好坏比对应基准分，好坏比翻倍增加 PDO。概率越高分数越低。

XGBoost 的数值缺失使用训练中位数，分类编码只取训练类别，未知/缺失分别编码为 0/1。示例使用单线程直方图训练；通过 Booster 保存避免 sklearn 包装器元数据影响可移植加载。更复杂的预处理可作为项目代码适配。

## 预测与最终测试

```python
helpers = load_resource_script("<能力目录>/scripts/shared.py")
probability = helpers["predict"](model_dir, frame)
test_result = helpers["evaluate"](model_dir, test_path, target)
```

预测只要求冻结模型的特征，不要求实时样本具有标签或主体时间字段。评估必须提供完整的标签与已声明主体/时间字段，先核对冻结模型 SHA256，再拒绝与两份开发数据重叠或时序冲突的样本。

新评估生成模型目录内的 `eval/<测试输入SHA256前16位>/predictions.csv` 与 `receipt.json`，回执仍记录并核对完整输入 SHA256、模型与预测 SHA256 及实际 AUC、KS。短目录遇到完整哈希不一致时拒绝复用。回执路径相对模型目录保存；`evaluate` 的即时返回使用当前模型目录下的绝对路径，复制或换机后可直接访问。项目 `project.json` 和 `oot-report.json` 的评估路径相对项目根目录保存。

重复调用同一模型与测试文件会验证预测和指标并复用原回执，不覆盖时间记录。`shared.evaluation_paths(model_dir, evaluation, *, case_root=None, migrate=False)` 返回经过核对的 `(receipt_path, prediction_path)`，兼容旧 `evaluations/<完整SHA256>` 目录和旧绝对回执；`evaluation` 可为完整输入 SHA256 或回执/项目报告，项目相对路径需传入 `case_root`。显式指定 `migrate=True` 可将已验证的旧目录移至短目录，并将回执路径改为模型相对路径，保留原模型、预测内容、哈希、指标与 `evaluated_at`。图表和报告通过此解析器读取预测。修改模型、预处理、清单或已有评估内容会导致校验失败。

这些校验防止常见的误用与版本混淆，文件哈希本身不是密码签名或不可篡改存储。模型选择完成后再开展最终测试；测试结果不用于本轮调参。

## 演示与依赖

基础 Python 依赖使用仓库 `requirements.txt`，本能力额外依赖其 `requirements.txt` 中的 scikit-learn、XGBoost。在启用前安装到服务实际使用的 Python 环境。

在项目内：

```python
demo = load_resource_script("<能力目录>/scripts/demo.py")
summary = demo["run"](CASE_ROOT / "workspace/modeling-demo")
```

命令行等价入口：`python scripts/demo.py --output <空目录>`。演示固定种子生成 1,200 行合成数据，训练/开发验证/最终测试为 720/240/240 行；两类模型使用相同文件，实际训练、保存、重新加载、预测及评估。`summary.json` 和 `report.md` 包含本次计算结果，不包含预设的业务成绩。
