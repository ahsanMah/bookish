import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface ExtractedPdf {
  fingerprint: string;
  pageCount: number;
  /** Extracted text, one entry per page. Empty string for pages without a text layer. */
  pages: string[];
  charCount: number;
}

/** Extract per-page text and the document fingerprint from raw PDF bytes. */
export async function extractPdf(data: Uint8Array): Promise<ExtractedPdf> {
  const loadingTask = getDocument({ data, useSystemFonts: true });
  const doc = await loadingTask.promise;
  const fingerprint = doc.fingerprints[0];
  if (!fingerprint) throw new Error("PDF has no fingerprint");

  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if (!("str" in item)) continue;
      text += item.str;
      if (item.hasEOL) text += "\n";
    }
    pages.push(text.trim());
    page.cleanup();
  }
  await loadingTask.destroy();

  const charCount = pages.reduce((n, p) => n + p.length, 0);
  return { fingerprint, pageCount: pages.length, pages, charCount };
}
