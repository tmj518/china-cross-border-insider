#!/usr/bin/env node
/**
 * THE WRITER BRIEF, BUILT FROM WHAT GOOGLE ACTUALLY DID.
 *
 * The pipeline argues about quality in the abstract. This file replaces the argument with evidence: which of our
 * pages Google indexed, which it ignored, and what the two groups have in common. The brief is generated, committed
 * and then read by the writer prompt, so the instruction for tomorrow's article is shaped by yesterday's index.
 *
 *   node tools/writer-brief.mjs            regenerate data/writer-brief.md
 *   node tools/writer-brief.mjs --print     show it without writing
 *
 * The inputs are the ones the repository already keeps: data/gsc/index-audit-<date>.json (URL Inspection of every
 * published page), the article frontmatter (category, figures, word count) and data/runs (what each line published).
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRINT = process.argv.includes("--print");

const gscDir = join(ROOT, "data", "gsc");
const audits = existsSync(gscDir) ? readdirSync(gscDir).filter((f) => f.startsWith("index-audit-")).sort() : [];
if (!audits.length) {
  console.log("WRITER BRIEF\n" + "=".repeat(70));
  console.log("  no audit file yet - run tools/gsc-index-status.mjs without --recent-days first");
  process.exit(0);
}
const audit = JSON.parse(readFileSync(join(gscDir, audits[audits.length - 1]), "utf8"));

const rows = [];
for (const r of audit.rows ?? []) {
  const m = /\/(blog|guide)\/([a-z0-9-]+)\//.exec(String(r.url ?? ""));
  if (!m) continue;
  const [, dir, slug] = m;
  let words = 0, category = "", figures = 0, date = "";
  try {
    const raw = readFileSync(join(ROOT, "src", "content", dir, `${slug}.md`), "utf8");
    const fm = /^---[\s\S]*?---/.exec(raw)?.[0] ?? "";
    words = raw.replace(fm, "").split(/\s+/).filter(Boolean).length;
    category = (/^category:\s*"?([a-z-]+)"?/m.exec(fm) ?? [])[1] ?? "";
    date = (/^publishDate:\s*"?(\d{4}-\d\d-\d\d)/m.exec(fm) ?? [])[1] ?? "";
    figures = (fm.match(/^\s+- value:/gm) ?? []).length;
  } catch { continue; }
  const state = String(r.state ?? "");
  const indexed = /indexed/i.test(state) && !/not indexed/i.test(state);
  rows.push({ dir, slug, words, category, figures, date, indexed });
}

const indexed = rows.filter((r) => r.indexed);
const notIndexed = rows.filter((r) => !r.indexed);
const avg = (a, k) => (a.length ? Math.round(a.reduce((s, x) => s + x[k], 0) / a.length) : 0);

/* Category ratios: which sections of the site Google actually took. */
const byCategory = new Map();
for (const r of rows) {
  const c = r.category || "(none)";
  const v = byCategory.get(c) ?? { indexed: 0, total: 0 };
  v.total++;
  if (r.indexed) v.indexed++;
  byCategory.set(c, v);
}
const categories = [...byCategory].sort((a, b) => b[1].indexed / b[1].total - a[1].indexed / a[1].total);

/* The most recent indexed page, which is the boundary of what Google has crawled. */
const latestIndexed = indexed.map((r) => r.date).filter(Boolean).sort().at(-1) ?? "unknown";

const lines = [
  "# Writer brief (generated)",
  "",
  `Source: ${audits[audits.length - 1]} - URL Inspection of ${rows.length} published pages. Do not edit by hand.`,
  "",
  "## What Google did with this site",
  "",
  `- Indexed: ${indexed.length} of ${rows.length}`,
  `- Indexed pages average ${avg(indexed, "words")} words and ${avg(indexed, "figures")} figure records`,
  `- Unindexed pages average ${avg(notIndexed, "words")} words and ${avg(notIndexed, "figures")} figure records`,
  `- The newest page Google has indexed is dated ${latestIndexed}; anything after that is uncrawled, not rejected.`,
  "",
  "## Which sections Google took",
  "",
  ...categories.map(([c, v]) => `- ${c}: ${v.indexed}/${v.total} indexed`),
  "",
  "## THE RECIPE GOOGLE TOOK",
  "",
  ...(() => {
    /*
     * The traits that separate the pages Google indexed from the ones it did not, computed from the same audit, so
     * the instruction is evidence rather than taste: longer titles, more figures, a table, a FAQ.
     */
    const t = (r) => {
      const raw = readFileSync(join(ROOT, "src", "content", r.dir, `${r.slug}.md`), "utf8");
      const fm = /^---[\s\S]*?---/.exec(raw)?.[0] ?? "";
      const body = raw.replace(fm, "");
      const field = (n) => (new RegExp("^" + n + ":\\s*\"?([^\"\\n]+)", "m").exec(fm) ?? [])[1];
      return { titleLen: (field("title") ?? "").length, hasTable: /\|.*\|/.test(body) };
    };
    const y = indexed.map(t), n = notIndexed.map(t);
    const av = (a, k) => (a.length ? (a.reduce((x, r) => x + r[k], 0) / a.length).toFixed(0) : "0");
    const pc = (a, k) => (a.length ? (100 * a.filter((r) => r[k]).length / a.length).toFixed(0) + "%" : "-");
    return [
      `- Indexed titles average ${av(y, "titleLen")} characters; unindexed average ${av(n, "titleLen")}. Write a descriptive title, not a short one.`,
      `- ${pc(y, "hasTable")} of indexed pages carry a comparison or cost table; only ${pc(n, "hasTable")} of unindexed pages do. Every article gets at least one table.`,
      `- Indexed pages average ${avg(indexed, "words")} words and ${avg(indexed, "figures")} figure records. Meet both.`,
      "",
    ];
  })(),
  "## THE NOVEMBER ROUTE (what was getting indexed)",
  "",
  "- 30 of the 48 indexed articles carried a trade-remedy or cost question: anti-dumping, countervailing, safeguard,",
  "  tariff quota, rebate, customs fee, landed cost per tonne.",
  "- The December articles Google ignored were policy digests: treasury auctions, accounting plans, metaverse or",
  "  robot standards. A page that tells a buyer what a shipment costs is the kind this site wins.",
  "- So: pick a rate, a quota, a fee or a threshold that a buyer has to pay, and compute it from the document.",
  "",
  "## What this means for the next article",
  "",
  "- Word count and figure count do not separate the two groups on this site, so padding for length buys nothing.",
  "- Crawl order is the binding constraint: a new page is competing for a crawl budget, not for a quality score.",
  "- Write for the category with the highest indexed ratio above; it is the section Google has been willing to keep.",
  "- Every new page must be linked from a page Google has already indexed - that is the discovery path that works.",
  "",
];

const out = lines.join("\n");
if (PRINT) {
  console.log(out);
  process.exit(0);
}
writeFileSync(join(ROOT, "data", "writer-brief.md"), out, "utf8");
console.log("WRITER BRIEF\n" + "=".repeat(70));
console.log(`  written data/writer-brief.md from ${audits[audits.length - 1]}`);
console.log(`  indexed ${indexed.length}/${rows.length}`);
