(() => {
  const esc = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  function renderMarkdown(md) {
    const codeBlocks = [];
    const text = String(md || "").replace(/```([\w-]*)\n([\s\S]*?)```/g, (_match, lang, code) => {
      const index = codeBlocks.length;
      codeBlocks.push(`<pre><code class="lang-${esc(lang)}">${esc(code.trimEnd())}</code></pre>`);
      return `@@CODEBLOCK_${index}@@`;
    });
    const lines = text.split(/\r?\n/);
    const output = [];
    let list = false, table = false;
    const inline = (value) => esc(value).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\*([^*]+)\*/g, "<em>$1</em>");
    const closeList = () => { if (list) output.push("</ul>"); list = false; };
    const closeTable = () => { if (table) output.push("</tbody></table></div>"); table = false; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^@@CODEBLOCK_\d+@@$/.test(line.trim())) { closeList(); closeTable(); output.push(line.trim()); continue; }
      if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
        const cells = line.trim().slice(1, -1).split("|");
        if (!table && /^\s*\|[\s:-]+\|/.test(lines[i + 1] || "")) {
          closeList(); output.push(`<div class="table-wrap"><table><thead><tr>${cells.map((cell) => `<th>${inline(cell.trim())}</th>`).join("")}</tr></thead><tbody>`);
          table = true; i++; continue;
        }
        if (table) { output.push(`<tr>${cells.map((cell) => `<td>${inline(cell.trim())}</td>`).join("")}</tr>`); continue; }
      } else closeTable();
      if (/^#{1,3}\s+/.test(line)) { closeList(); const level = line.match(/^(#+)/)[1].length; output.push(`<h${level}>${inline(line.replace(/^#+\s+/, ""))}</h${level}>`); }
      else if (/^\s*[-*]\s+/.test(line)) { if (!list) output.push("<ul>"); list = true; output.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`); }
      else { closeList(); if (line.trim()) output.push(`<p>${inline(line)}</p>`); }
    }
    closeList(); closeTable();
    return output.join("\n").replace(/@@CODEBLOCK_(\d+)@@/g, (_, index) => codeBlocks[index]);
  }
  window.RiskMindAssetMarkdown = { esc, renderMarkdown };
})();
