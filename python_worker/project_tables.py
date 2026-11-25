"""Table decoding shared by the project kernel and standalone Notebook exports."""
from pathlib import Path

import pandas as pd


def read_project_table(path: Path) -> pd.DataFrame:
    path = Path(path)
    if path.suffix.lower() == ".parquet":
        return pd.read_parquet(path)
    if path.suffix.lower() in {".xlsx", ".xls", ".xlsm"}:
        return pd.read_excel(path)
    if path.suffix.lower() == ".json":
        return pd.read_json(path)
    sep = "\t" if path.name.lower().endswith((".tsv", ".tsv.gz")) else ","
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return pd.read_csv(path, sep=sep, encoding=encoding, low_memory=False)
        except UnicodeDecodeError:
            continue
    raise ValueError(f"无法解码表格: {path.name}")
