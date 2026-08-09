import type { Highlight } from "./api.ts";

export function exportNotes(
  highlights: Highlight[],
  getMessages: (hlId: string) => Array<{ role: string; text: string }>,
  filename: string,
): void {
  if (highlights.length === 0) return;

  let md = `# Highlights — ${filename}\n\n`;

  const sorted = [...highlights].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    return a.start_offset - b.start_offset;
  });

  sorted.forEach((hl, i) => {
    md += `## Highlight ${i + 1} (page ${hl.page})\n\n`;
    md += `> ${hl.text}\n\n`;

    const msgs = getMessages(hl.id).filter((m) => m.role !== "loading");
    for (const m of msgs) {
      md += `**${m.role === "user" ? "You" : "Assistant"}:** ${m.text}\n\n`;
    }
    md += "---\n\n";
  });

  const blob = new Blob([md], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filename.replace(/\.pdf$/i, "")}-highlights.md`;
  a.click();
  URL.revokeObjectURL(url);
}
