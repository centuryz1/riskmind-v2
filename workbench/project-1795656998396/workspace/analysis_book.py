# -*- coding: utf-8 -*-
"""
《智能体 AI 漫游指南：从基础到系统》(H. Roitman, v1.3 / 599 页) PDF 结构与内容分析
输入: inputs/raw/agentic-ai-guide-zh-v1.1.0_1_.pdf
输出: workspace/data/*.csv|json, workspace/figures/*.png, workspace/report.md
运行: exec(open('workspace/analysis_book.py', encoding='utf-8').read())
"""
import os, re, json, tempfile, collections
os.makedirs("scratch/tmp", exist_ok=True)
for k in ("TMPDIR", "TEMP", "TMP"):
    os.environ[k] = os.path.abspath("scratch/tmp")
tempfile.tempdir = os.path.abspath("scratch/tmp")

import numpy as np
import pandas as pd
import fitz
import jieba
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

plt.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "DejaVu Sans"]
plt.rcParams["axes.unicode_minus"] = False

PDF = "inputs/raw/agentic-ai-guide-zh-v1.1.0_1_.pdf"
OUT_D, OUT_F = "workspace/data", "workspace/figures"
os.makedirs(OUT_D, exist_ok=True)
os.makedirs(OUT_F, exist_ok=True)

# 页眉在 PDF 中被拆成两行：作者行 + 书名行
HEADER_PAT = re.compile(r"^(H\.\s*Roitman|—$|智能体\s*AI?\s*漫游指南|Contents$|目录$)")
CODE_LINE = re.compile(r"^\s*(?:def |class |import |from \w+ import |@\w+|\w+\s*=\s*[^=])", re.M)
CODE_BLOCK = re.compile(r"^\s*(?:def |class |import |from \w+ import )", re.M)

# ---------------------------------------------------------------- 1. 提取
def extract(pdf_path):
    doc = fitz.open(pdf_path)
    rows = []
    for i, page in enumerate(doc):
        txt = page.get_text("text")
        d = page.get_text("dict")
        sizes, fonts = [], set()
        for b in d["blocks"]:
            if b.get("type") != 0:
                continue
            for ln in b["lines"]:
                for s in ln["spans"]:
                    if s["text"].strip():
                        sizes.append(round(s["size"], 1))
                        fonts.add(s["font"])
        rows.append(dict(
            page=i + 1, chars=len(txt), words=len(txt.split()),
            images=len(page.get_images(full=True)),
            drawings=len(page.get_drawings()),
            max_font=max(sizes) if sizes else np.nan,
            fonts="|".join(sorted(fonts))[:120], text=txt))
    toc = pd.DataFrame(doc.get_toc(simple=True), columns=["level", "title", "page"])
    return pd.DataFrame(rows), toc, doc.metadata, doc.page_count

# ---------------------------------------------------------------- 2. 清洗
def clean_page(t, pageno):
    kept, dropped = [], 0
    for ln in t.split("\n"):
        s = ln.strip()
        if not s:
            continue
        if HEADER_PAT.match(s) or s.startswith("H. Roitman"):
            dropped += 1
            continue
        if re.fullmatch(r"\d{1,3}", s) and abs(int(s) - pageno) <= 1:
            dropped += 1
            continue
        kept.append(ln)
    return "\n".join(kept), dropped

# ---------------------------------------------------------------- 3. 目录跨度
def build_span(toc, n_pages, chars_by_page):
    toc = toc.copy()
    for i in range(len(toc)):
        lv = toc.level[i]
        nxt = toc[(toc.index > i) & (toc.level <= lv)]
        toc.loc[toc.index[i], "end"] = max(
            int(nxt.page.iloc[0]) - 1 if len(nxt) else n_pages, int(toc.page[i]))
    toc["pages_spanned"] = toc.end - toc.page + 1
    toc["chars"] = toc.apply(
        lambda r: sum(chars_by_page.get(p, 0) for p in range(int(r.page), int(r.end) + 1)), axis=1)
    return toc

# ---------------------------------------------------------------- 4. 主题词
STOP = set("""我们 你们 他们 它们 可以 这个 那个 这些 那些 一个 一种 一些 以及 因此 所以 但是
如果 因为 通过 进行 需要 使得 其中 例如 比如 同时 已经 没有 不是 就是 可能 应该 能够 对于 关于
由于 从而 并且 或者 而且 这样 那么 什么 如何 为什么 也是 只是 还是 情况 方法 使用 实现 提供
包括 基于 相应 相关 各种 各自 主要 重要 简单 复杂 直接 实际 具体 不同 相同 较大 较小 更好
更多 如下 上述 下面 上面 之后 之前 怎样 这种 那种 还有 此外 然而 通常 一般 往往 现在 目前
第一 第二 第三 一步 一定 一样 这时 这里 那里 是否 之间 以上 以下 每个 整个 所有 一些
的 和 与 在 是 了 为 对 有 也 会 就 而 及 等 从 到 把 被 让 使 该 其 这 那 你 我 他 它 们
个 种 次 页 图 表 例 式 时 中 上 下 当 前 后 里 一 二 三 四 五 六 七 八 九 十
指南 漫游 本书 读者 章节 内容 介绍 讨论 描述 说明 注意 表示 进行 存在 拥有 属于 称为
可以看到 因此 由此 接下来 首先 其次 最后 总结 而言 来说 以上 下述 如下 例如""".split())

ZH_BLACK = {"智能 体", "指南", "漫游", "基础", "系统"}  # 书名/目录高频虚词（基础/系统 仅在热力图剔除）

for _w in ["智能体", "大语言模型", "上下文", "强化学习", "检索增强生成", "多智能体", "指令微调",
           "推理模型", "提示词", "注意力", "注意力机制", "微调", "对齐", "幻觉", "可观测性", "轨迹",
           "奖励模型", "评测基准", "工具调用", "上下文窗口", "参数高效微调", "知识蒸馏", "量化",
           "投机解码", "思维链", "专家混合", "分词器", "位置编码", "层归一化", "价值函数", "策略梯度",
           "优势估计", "重放缓冲区", "奖励塑形", "世界模型", "长期记忆", "短期记忆", "工作记忆",
           "智能体安全", "测试时扩展", "推理时计算"]:
    jieba.add_word(_w, freq=20000)


def zh_terms(text):
    c = collections.Counter()
    for w in jieba.cut(text):
        w = w.strip()
        if len(w) >= 2 and re.fullmatch(r"[\u4e00-\u9fff]+", w) and w not in STOP:
            c[w] += 1
    return c

EN_STOP = {"True", "False", "None", "Table", "Figure", "Chapter", "Part", "Section", "arXiv",
           "Preprint", "URL", "http", "https", "PDF", "Eq", "Algorithm", "def", "class", "import",
           "return", "self", "str", "int", "float", "list", "dict", "print", "The", "This", "We",
           "A", "An", "In", "For", "And", "To", "Of", "On", "Is", "As", "It", "By", "With",
           "from", "in", "for", "if", "the", "and", "to", "of", "is", "log", "await", "st", "result",
           "state", "content", "not", "or", "else", "while", "try", "except", "async", "lambda",
           "None", "div", "span", "style", "type", "name", "value", "range", "len", "map",
           "GB", "MB", "TB", "ms", "max", "min", "avg", "std", "tmp", "cmd", "cfg", "vec"}
EN_PAT = re.compile(r"\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*\b")
ACRONYM = re.compile(r"^(?:[A-Z]{2,8}|[A-Z][a-z]?[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)$")

def en_terms(text):
    """只保留技术性英文术语：全大写缩写(LLM/MCP) 或 驼峰/混合大小写专名(LoRA/LangGraph/Transformer 等)"""
    c = collections.Counter()
    for w in EN_PAT.findall(text):
        if len(w) < 2 or w in EN_STOP:
            continue
        if ACRONYM.match(w) or (w[0].isupper() and len(w) >= 4):
            c[w] += 1
    return c

# ---------------------------------------------------------------- 5. 主体
df, toc, meta, n_pages = extract(PDF)
df["clean"], df["dropped_lines"] = zip(*[clean_page(t, p) for t, p in zip(df.text, df.page)])
df["clean_chars"] = df.clean.str.len()
chars_by_page = dict(zip(df.page, df.clean_chars))

# 参考文献区（行首 [n] 占比 > 15%）
ref_flag = {}
for _, r in df.iterrows():
    lines = [l.strip() for l in r.clean.split("\n") if l.strip()]
    ref_flag[r.page] = bool(lines) and np.mean([bool(re.match(r"^\[\d+\]", l)) for l in lines]) > 0.15
ref_pages = [p for p, v in ref_flag.items() if v]
ref_start = min(ref_pages)
df["is_reference"] = df.page >= ref_start

toc = build_span(toc, n_pages, chars_by_page)
parts = toc[toc.level == 1]
MAIN = parts[parts.title.str.match(r"^[IVX]+\s")]
PRE_END = int(MAIN.page.min()) - 1
# 目录页：含大量 ". . . ." 点引导行
df["is_toc"] = (df.page <= 32) & (df.clean.str.count(r"(?:\.\s){4,}") >= 3)
toc_pages = df.loc[df.is_toc, "page"].tolist()
TOC_END = max(toc_pages) if toc_pages else 2
PART_DEF = [("0 目录页", 1, TOC_END), ("0' 前言/缩略语表", TOC_END + 1, PRE_END)]
for _, r in MAIN.iterrows():
    PART_DEF.append((r.title, int(r.page), int(r.end)))
SHORT = {d[0]: (d[0].split(" ", 1)[1] if " " in d[0] else d[0]) for d in PART_DEF}

def part_of(p):
    if p <= PRE_END:
        return PART_DEF[0][0]
    for name, s, e in PART_DEF[1:]:
        if s <= p <= e:
            return name
    return "其他"

df["part"] = df.page.map(part_of)
df["code_lines"] = df.clean.apply(lambda t: len(CODE_LINE.findall(t)))
df["code_block"] = df.clean.apply(lambda t: bool(CODE_BLOCK.search(t)))

# Part 级汇总（正文口径）
rows = []
for name, s, e in PART_DEF:
    sub = df[df.page.between(s, e)]
    body = sub[(~sub.is_reference) & (~sub.is_toc)]
    rows.append(dict(part=name, start=s, end=e, pages=len(sub), body_pages=len(body),
                     toc_pages=int(sub.is_toc.sum()),
                     chars=int(body.clean_chars.sum()),
                     chapters=int(((toc.level == 2) & toc.page.between(s, e)).sum()),
                     sections=int(((toc.level == 3) & toc.page.between(s, e)).sum()),
                     code_pages=int(body.code_block.sum()), code_lines=int(body.code_lines.sum()),
                     image_pages=int((body.images > 0).sum()),
                     drawing_pages=int((body.drawings > 50).sum()),
                     ref_pages=int(sub.is_reference.sum())))
part_df = pd.DataFrame(rows)
part_df["chars_share"] = (part_df.chars / part_df.chars.sum()).round(4)
part_df["char_per_page"] = (part_df.chars / part_df.body_pages.replace(0, np.nan)).round(0)
part_df.to_csv(f"{OUT_D}/part_summary.csv", index=False, encoding="utf-8-sig")

# 章级汇总（level2）
chapters = toc[toc.level == 2]
rows = []
for _, r in chapters.iterrows():
    sub = df[df.page.between(int(r.page), int(r.end)) & ~df.is_reference & ~df.is_toc]
    rows.append(dict(chapter=r.title, part=part_of(int(r.page)), start=int(r.page), end=int(r.end),
                     pages=int(r.pages_spanned), body_pages=len(sub),
                     chars=int(sub.clean_chars.sum()),
                     sections=int(((toc.level == 3) & toc.page.between(r.page, r.end)).sum()),
                     code_pages=int(sub.code_block.sum()), code_lines=int(sub.code_lines.sum()),
                     image_pages=int((sub.images > 0).sum()),
                     drawing_pages=int((sub.drawings > 50).sum())))
chap_df = pd.DataFrame(rows)
chap_df["char_per_page"] = (chap_df.chars / chap_df.body_pages.replace(0, np.nan)).round(0)
chap_df["code_page_rate"] = (chap_df.code_pages / chap_df.body_pages.replace(0, np.nan)).round(3)
chap_df["ref_inflated"] = chap_df.pages > chap_df.body_pages  # 章跨度含参考文献
chap_df.to_csv(f"{OUT_D}/chapter_summary.csv", index=False, encoding="utf-8-sig")

# 节级（level3）长度分布
s3 = toc[toc.level == 3].copy()
s3["part"] = s3.page.map(part_of)
s3["chars_no_ref"] = s3.apply(
    lambda r: sum(chars_by_page.get(p, 0) for p in range(int(r.page), int(r.end) + 1)
                  if p < ref_start), axis=1)
s3.to_csv(f"{OUT_D}/section_summary.csv", index=False, encoding="utf-8-sig")

# 术语
text_by_part = {name: "\n".join(df.loc[df.page.between(s, e) & ~df.is_reference & ~df.is_toc, "clean"])
                for name, s, e in PART_DEF}
all_text = "\n".join(text_by_part.values())
zh_all, en_all = zh_terms(all_text), en_terms(all_text)
pd.DataFrame(zh_all.most_common(150), columns=["term", "count"]).to_csv(
    f"{OUT_D}/terms_zh.csv", index=False, encoding="utf-8-sig")
pd.DataFrame(en_all.most_common(150), columns=["term", "count"]).to_csv(
    f"{OUT_D}/terms_en.csv", index=False, encoding="utf-8-sig")

top_terms = [w for w, _ in zh_all.most_common(26) if w not in ZH_BLACK][:20]
heat = pd.DataFrame(index=top_terms, columns=[d[0] for d in PART_DEF], dtype=float)
for name, txt in text_by_part.items():
    c = zh_terms(txt)
    kchars = max(len(re.findall(r"[\u4e00-\u9fff]", txt)) / 1000, 1e-6)
    for w in top_terms:
        heat.loc[w, name] = c[w] / kchars
heat.round(2).to_csv(f"{OUT_D}/term_heatmap.csv", encoding="utf-8-sig")

# 质量指标
raw_chars, clean_chars = int(df.chars.sum()), int(df.clean_chars.sum())
cjk = len(re.findall(r"[\u4e00-\u9fff]", all_text))
latin = len(re.findall(r"[A-Za-z]", all_text))

def toc_check(toc_df, df, k=30):
    cand = toc_df[toc_df.level == 2]
    step = max(1, len(cand) // k)
    ok = miss = 0
    bad = []
    for _, r in cand.iloc[::step].iterrows():
        key = re.sub(r"[（(].*?[）)]", "", r.title).strip()[:8].replace(" ", "")
        win = df[df.page.between(int(r.page) - 1, int(r.page) + 1)]
        hit = win.clean.str.replace(r"\s", "", regex=True).str.contains(key, regex=False).any()
        ok += bool(hit)
        miss += (not hit)
        if not hit:
            bad.append((r.title, int(r.page)))
    return ok, miss, bad

ok, miss, bad = toc_check(toc, df)
q = dict(
    pages=n_pages, file_mb=round(os.path.getsize(PDF) / 1024 / 1024, 2),
    pdf_version=meta.get("format"), creator=meta.get("creator"), producer=meta.get("producer"),
    creation_date=meta.get("creationDate"),
    metadata_title=meta.get("title") or "(空)", metadata_author=meta.get("author") or "(空)",
    raw_chars=raw_chars, clean_chars=clean_chars,
    noise_removed_pct=round(1 - clean_chars / raw_chars, 4),
    header_pages=int(df.text.str.contains("H. Roitman").sum()),
    near_empty_pages=int((df.clean_chars <= 60).sum()),
    near_empty_page_list=df.loc[df.clean_chars <= 60, "page"].tolist(),
    cjk_chars=cjk, latin_chars=latin, cjk_share=round(cjk / (cjk + latin), 3),
    ascii_digit_chars=len(re.findall(r"\d", all_text)),
    pdf_outline_entries=len(toc), pdf_outline_levels=toc.level.value_counts().sort_index().to_dict(),
    ref_start_page=int(ref_start), ref_pages_in_outline=bool((toc.page >= ref_start).any()),
    ref_pages=int(df.is_reference.sum()),
    image_pages=int((df.images > 0).sum()), image_total=int(df.images.sum()),
    drawing_heavy_pages=int((df.drawings > 50).sum()),
    code_block_pages=int(df.code_block.sum()),
    code_lines=int(df.code_lines.sum()),
    toc_consistency_checked=ok + miss, toc_consistency_ok=ok, toc_miss=miss,
    toc_miss_examples=bad[:5],
    toc_page_count=len(toc_pages),
    avg_chars_per_page=round(float(df.loc[~df.is_reference, "clean_chars"].mean()), 1),
    page_char_cv=round(float(df.loc[~df.is_reference, "clean_chars"].std() /
                             df.loc[~df.is_reference, "clean_chars"].mean()), 3),
)
pd.Series(q).to_json(f"{OUT_D}/quality.json", force_ascii=False, indent=2)
df.drop(columns=["text"]).to_csv(f"{OUT_D}/page_stats.csv", index=False, encoding="utf-8-sig")
toc.to_csv(f"{OUT_D}/toc_span.csv", index=False, encoding="utf-8-sig")

# ---------------------------------------------------------------- 6. 图表
def save(fig, name, title=None):
    path = f"{OUT_F}/{name}.png"
    fig.savefig(path, dpi=150, bbox_inches="tight")
    try:
        save_chart(path, title or name)
    except Exception:
        pass
    plt.close(fig)

# 图1 部分篇幅
fig, ax = plt.subplots(figsize=(10, 5))
labels = [SHORT[p].replace("（", "\n（") for p in part_df.part]
ax.bar(labels, part_df.body_pages, color="#4C72B0", alpha=.85, label="正文页数（不含参考文献）")
ax2 = ax.twinx()
ax2.plot(labels, part_df.chars / 1000, "o-", color="#C44E52", label="正文字数（千字符）")
ax.set_ylabel("正文页数")
ax2.set_ylabel("正文字数（千字符）")
ax.set_title("图1 各部分篇幅：页数与字符数")
for i, v in enumerate(part_df.body_pages):
    ax.text(i, v + 2, str(int(v)), ha="center", fontsize=8)
h1, l1 = ax.get_legend_handles_labels()
h2, l2 = ax2.get_legend_handles_labels()
ax.legend(h1 + h2, l1 + l2, loc="upper left", fontsize=8)
ax.tick_params(axis="x", labelsize=8)
save(fig, "fig1_part_length", "图1 各部分篇幅")

# 图2 每页密度
fig, ax = plt.subplots(figsize=(11, 4.4))
ax.plot(df.page, df.clean_chars, lw=.7, color="#4C72B0", alpha=.7, label="每页字符数")
ax.plot(df.page, df.clean_chars.rolling(15, min_periods=1).mean(), lw=2, color="#C44E52",
        label="15 页移动平均")
ylim = ax.get_ylim()
for name, s, e in PART_DEF[1:]:
    ax.axvline(s, color="gray", ls=":", lw=.8)
    ax.text(s + 2, ylim[1] * .95, name.split(" ")[0], fontsize=8, color="gray")
ax.axvspan(ref_start, n_pages, color="orange", alpha=.15)
ax.text(ref_start + 2, ylim[1] * .82, "参考文献\n无目录条目", fontsize=7.5, color="#b35c00")
ax.set_xlabel("PDF 页码")
ax.set_ylabel("清洗后字符数")
ax.set_title("图2 每页信息密度、部分边界与未编目区段")
ax.legend(fontsize=8)
save(fig, "fig2_page_density", "图2 每页信息密度")

# 图3 术语热力图
fig, ax = plt.subplots(figsize=(9, 7.2))
data = heat.values.astype(float)
im = ax.imshow(data, aspect="auto", cmap="YlOrRd")
ax.set_xticks(range(len(heat.columns)))
ax.set_xticklabels([SHORT[c].replace("（", "\n（").replace(" ", "\n", 1) for c in heat.columns],
                   fontsize=8)
ax.set_yticks(range(len(heat.index)))
ax.set_yticklabels(heat.index, fontsize=8.5)
for i in range(data.shape[0]):
    for j in range(data.shape[1]):
        v = data[i, j]
        ax.text(j, i, f"{v:.1f}", ha="center", va="center", fontsize=6,
                color="white" if v > np.nanmax(data) * .6 else "black")
ax.set_title("图3 高频中文术语密度（次/千汉字）", fontsize=10)
fig.colorbar(im, ax=ax, shrink=.7, label="次/千汉字")
save(fig, "fig3_term_heatmap", "图3 术语×部分热力图")

# 图4 章：篇幅 vs 代码密度
fig, ax = plt.subplots(figsize=(10, 6))
cc = chap_df.dropna(subset=["char_per_page"]).copy()
sc = ax.scatter(cc.body_pages, cc.code_page_rate * 100, s=cc.chars / 800,
                c=cc.char_per_page, cmap="viridis", alpha=.85, edgecolor="w", lw=.5)
for _, r in cc.nlargest(9, "chars").iterrows():
    ax.annotate(r.chapter[:12], (r.body_pages, r.code_page_rate * 100), fontsize=7,
                xytext=(5, 4), textcoords="offset points")
ax.set_xlabel("章正文页数")
ax.set_ylabel("含 Python 代码页占比（%）")
ax.set_title("图4 各章篇幅 vs 代码密度（气泡=字符数，颜色=每页字符密度）", fontsize=10)
fig.colorbar(sc, ax=ax, shrink=.8, label="字符/页")
ax.grid(alpha=.25)
save(fig, "fig4_chapter_scatter", "图4 章篇幅与代码密度")

# 图5 目录层级分布
fig, ax = plt.subplots(figsize=(9.5, 4.5))
cnt = toc.groupby([toc.level, toc.page.map(part_of)]).size().unstack(fill_value=0)
order = [d[0] for d in PART_DEF if d[0] in cnt.columns]
cnt[order].T.plot(kind="bar", stacked=True, ax=ax,
                  color=["#4C72B0", "#55A868", "#C44E52", "#8172B2"])
ax.set_ylabel("目录条目数")
ax.set_title("图5 各部分目录条目层级分布（level 1–4）", fontsize=10)
ax.set_xticklabels([SHORT[c].replace("（", "\n（") for c in order], fontsize=8, rotation=15)
ax.legend(title="层级", fontsize=8)
save(fig, "fig5_toc_levels", "图5 目录层级分布")

# ---------------------------------------------------------------- 7. 摘要
summary = dict(
    part_summary=part_df.to_dict("records"),
    top_chapters=chap_df.nlargest(10, "chars")[
        ["chapter", "part", "start", "body_pages", "chars", "code_page_rate"]].to_dict("records"),
    longest_sections=s3.nlargest(8, "chars_no_ref")[["title", "page", "chars_no_ref"]].to_dict("records"),
    quality=q,
    top_zh_terms=zh_all.most_common(40),
    top_en_terms=en_all.most_common(40),
    body_pages=int((~df.is_reference).sum()),
    body_chars=int(df.loc[~df.is_reference, "clean_chars"].sum()),
)
with open(f"{OUT_D}/summary.json", "w", encoding="utf-8") as f:
    json.dump(summary, f, ensure_ascii=False, indent=2, default=str)

print("== 页 ==", n_pages, "| 正文", int((~df.is_reference).sum()), "| 参考文献", int(df.is_reference.sum()),
      f"({ref_start}-{n_pages})")
print(f"== 清洗 == {raw_chars:,} -> {clean_chars:,}（去噪 {q['noise_removed_pct']:.2%}，页眉页 {q['header_pages']}）")
print(f"== 字符 == 中文 {cjk:,} / 拉丁 {latin:,}，中文占比 {q['cjk_share']:.1%}，正文均值 {q['avg_chars_per_page']} 字符/页")
print(f"== 目录 == {len(toc)} 条 {q['pdf_outline_levels']}，抽查页码一致 {ok}/{ok+miss}")
print(f"== 代码 == 代码块页 {q['code_block_pages']}，代码行 {q['code_lines']}，图片页 {q['image_pages']}")
print(part_df[["part", "body_pages", "chars", "chars_share", "char_per_page", "code_pages", "ref_pages"]].to_string(index=False))
print("\n术语 top30:", "、".join(f"{w}({c})" for w, c in zh_all.most_common(30)))
print("\n英文 top30:", "、".join(f"{w}({c})" for w, c in en_all.most_common(30)))
print("\n节长度 top8:", s3.nlargest(8, "chars_no_ref")[["title", "page", "chars_no_ref"]].to_string(index=False))
print("\n质量:", json.dumps({k: q[k] for k in ["near_empty_page_list", "toc_miss_examples", "ref_pages",
                                              "ref_pages_in_outline", "metadata_title"]}, ensure_ascii=False))

# ---------------------------------------------------------------- 8. 附加指标
body_text = "\n".join(df.loc[(~df.is_reference) & (~df.is_toc), "clean"])
cjk_space_noise = len(re.findall(r"[\u4e00-\u9fff][ \t][\u4e00-\u9fff]", body_text))
fffd = body_text.count("\ufffd")
pua = len(re.findall(r"[\ue000-\uf8ff]", body_text))

ECO = ["vLLM", "PyTorch", "TensorFlow", "HuggingFace", "Transformers", "LangGraph", "LangChain",
       "LlamaIndex", "TRL", "PEFT", "DeepSpeed", "FSDP", "Ray", "Docker", "Kubernetes", "Redis",
       "Qdrant", "FAISS", "Milvus", "OpenAI", "Anthropic", "Claude", "GPT", "Gemini", "Llama",
       "Qwen", "DeepSeek", "Mistral", "CrewAI", "AutoGen", "AutoGPT", "MCP", "A2A", "Ollama",
       "JSON", "YAML", "SQL", "Streamlit", "FastAPI", "Redis"]
eco = {k: body_text.count(k) for k in ECO}
eco = dict(sorted(((k, v) for k, v in eco.items() if v > 0), key=lambda x: -x[1]))
pd.Series(eco).to_csv(f"{OUT_D}/ecosystem_mentions.csv", header=["mentions"], encoding="utf-8-sig")

zh_chars_body = len(re.findall(r"[\u4e00-\u9fff]", body_text))
en_words_body = len(re.findall(r"[A-Za-z][A-Za-z'-]+", body_text))
read_min = zh_chars_body / 350 + en_words_body / 200
extra = dict(
    body_text_chars=len(body_text), body_zh_chars=zh_chars_body, body_en_words=en_words_body,
    est_reading_hours=round(read_min / 60, 1),
    cjk_inner_space_noise=cjk_space_noise, replacement_char=fffd, private_use_chars=pua,
    ecosystem_mentions=eco,
    chapter_count=len(chap_df), section3_count=int((toc.level == 3).sum()),
    section4_count=int((toc.level == 4).sum()),
    median_section_chars=float(s3.chars_no_ref.median()),
    long_sections_gt8000=int((s3.chars_no_ref > 8000).sum()),
    chapters_with_code=int((chap_df.code_pages > 0).sum()),
)
with open(f"{OUT_D}/extra_metrics.json", "w", encoding="utf-8") as f:
    json.dump(extra, f, ensure_ascii=False, indent=2, default=str)
print("\n== 附加 ==", json.dumps({k: v for k, v in extra.items() if k != "ecosystem_mentions"}, ensure_ascii=False))
print("生态提及 top15:", list(eco.items())[:15])
