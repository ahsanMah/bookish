/**
 * Builds the front-end into web/dist/:
 *  - bundles web/main.ts -> main.js
 *  - copies web/styles.css
 *  - copies pdfjs worker
 *  - extracts the .textLayer CSS block from pdfjs' pdf_viewer.css so text-layer
 *    styling always matches the installed pdfjs version
 *
 * Usage: bun run scripts/build-web.ts [--watch]
 */
import { watch } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const WEB = join(ROOT, "web");
const DIST = join(WEB, "dist");
const PDFJS = join(ROOT, "node_modules", "pdfjs-dist");

function extractTextLayerCss(viewerCss: string): string {
  const start = viewerCss.indexOf("\n.textLayer{");
  const end = viewerCss.indexOf("\n.textLayerImages{");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("could not locate .textLayer block in pdf_viewer.css — pdfjs layout changed");
  }
  return viewerCss.slice(start, end);
}

async function build(): Promise<void> {
  const started = performance.now();

  const result = await Bun.build({
    entrypoints: [join(WEB, "main.ts")],
    outdir: DIST,
    target: "browser",
    format: "esm",
    minify: true,
    sourcemap: "linked",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("bundle failed");
  }

  const viewerCss = await Bun.file(join(PDFJS, "web", "pdf_viewer.css")).text();
  await Bun.write(join(DIST, "textlayer.css"), extractTextLayerCss(viewerCss));
  await Bun.write(
    join(DIST, "pdf.worker.min.mjs"),
    Bun.file(join(PDFJS, "build", "pdf.worker.min.mjs")),
  );
  await Bun.write(join(DIST, "styles.css"), Bun.file(join(WEB, "styles.css")));

  console.log(`built web/dist in ${(performance.now() - started).toFixed(0)}ms`);
}

await build();

if (process.argv.includes("--watch")) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  watch(WEB, { recursive: true }, (_event, filename) => {
    if (!filename || filename.startsWith("dist")) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => build().catch((err) => console.error(err)), 100);
  });
  console.log("watching web/ …");
}
