#!/usr/bin/env node
/**
 * SCARCITY: which topics can this site answer better than anyone else.
 *
 * The site cannot win a topic that a hundred pages already answer. What it can win is a question where the answer
 * requires arithmetic on a primary document - a landed cost, a duty stack, a fee schedule - because most pages on
 * the internet describe the rule and stop there.
 *
 * Scores come from three signals the repository already holds:
 *   demand      Google Suggest harvests (data/demand/suggest-*.json) - what people type
 *   gap         Search Console queries with impressions but no page (data/blue-ocean/*.json)
 *   capability  whether the question needs a number we can compute from a document
 *
 *   node tools/scarcity-topics.mjs             score and write data/scarce-topics.json
 *   node tools/scarcity-topics.mjs --top=10    print the top ten
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOP = Number((process.argv.find((a) => a.startsWith("--top=")) ?? "--top=10").split("=")[1]);

const published = new Set();
for (const d of ["blog", "guide"]) {
  try {
    for (const f of readdirSync(join(ROOT, "src", "content", d))) {
      if (f.endsWith(".md")) published.add(f.replace(/\.md$/, ""));
    }
  } catch {}
}

/* demand: the newest autocomplete harvest */
const demandDir = join(ROOT, "data", "demand");
const harvests = existsSync(demandDir) ? readdirSync(demandDir).filter((f) => f.startsWith("suggest-")).sort() : [];
const demand = new Map();
if (harvests.length) {
  try {
    const j = JSON.parse(readFileSync(join(demandDir, harvests[harvests.length - 1]), "utf8"));
    /* The harvest shape is { rows: [{ query, engines, seeds }] }; older files used a bare list. */
    const rows = Array.isArray(j) ? j : j.rows ?? j.queries ?? j.suggestions ?? [];
    for (const row of rows) {
      const q = String(typeof row === "string" ? row : row.query ?? row.q ?? "").trim().toLowerCase();
      if (q.length > 8) demand.set(q, (demand.get(q) ?? 0) + 1);
    }
  } catch {}
}

/* gap: queries Search Console showed us but we have no page for */
const boDir = join(ROOT, "data", "blue-ocean");
const bos = existsSync(boDir) ? readdirSync(boDir).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort() : [];
const gap = new Map();
if (bos.length) {
  try {
    const j = JSON.parse(readFileSync(join(boDir, bos[bos.length - 1]), "utf8"));
    for (const k of [...(j.keywords ?? []), ...(j.topSeen ?? [])]) {
      const q = String(k.query ?? "").trim().toLowerCase();
      if (q) gap.set(q, Number(k.impressions ?? 1));
    }
  } catch {}
}

/* capability: the question needs a number that a document can supply */
const CAPABILITY = /\b(cost|fee|duty|tariff|price|rate|how much|charge|refund|deposit|commission|penalty|fine|tax|budget|calculate|per (?:kg|tonne|unit|page|day)|vs\.?|cheaper|expensive)\b/i;
const slugify = (q) => q.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70);

const scored = [];
for (const q of new Set([...demand.keys(), ...gap.keys()])) {
  if (!CAPABILITY.test(q)) continue;
  const slug = slugify(q);
  if (!slug || published.has(slug)) continue;
  const d = demand.get(q) ?? 0;
  const g = Math.min(gap.get(q) ?? 0, 100);
  /*
   * A HEAD TERM IS NOT A SCARCE TOPIC.
   *
   * "china import duty" has demand, and a hundred established sites answer it. What a small site can win is the
   * long tail where the answer needs arithmetic: a specific HS line, a specific route, a specific year, a
   * comparison. The modifiers below are the difference between the two.
   */
  const words = q.split(/\s+/).length;
  const MODIFIER = /\b(by hs code|hs code|calculator|per (?:kg|tonne|unit|page|day)|2026|2027|vs\.?|versus|compared|for (?:importers|sellers|foreigners|students|freelancers)|under \d|step by step|checklist|cost breakdown|how much|refund|fee schedule|duty rate)\b/;
  const longTail = Math.min(words, 8);
  const rare = MODIFIER.test(q) ? 12 : 0;
  const headPenalty = words <= 3 ? -10 : 0;
  /*
   * WHAT THE INDEX SHOWED.
   *
   * On 2026-12-21 the 49 indexed articles were classified: 30 of 48 carried a trade-remedy or cost question
   * (anti-dumping, countervailing, safeguard, tariff quota, rebate, customs fee). The December articles Google
   * ignored were policy digests - treasury auctions, accounting plans, metaverse standards. A page that tells a
   * buyer what something costs is the kind this site can win; a page that summarises a plan is not.
   */
  const COMMERCIAL = /\b(anti-?dumping|countervailing|safeguard|tariff|duty|duties|quota|rebate|refund|customs fee|per tonne|per kg|surcharge|deposit|vat|export tax|import tax|landed cost)\b/;
  const POLICY_DIGEST = /\b(five-year|15th|treasury|auction|metaverse|standard|guideline|opinion|strategy|accounting plan|disclosure|digital human|robot standard)\b/;
  const intent = COMMERCIAL.test(q) ? 10 : POLICY_DIGEST.test(q) ? -8 : 0;
  const score = d * 2 + g + intent + (/(china|import|export|customs)/.test(q) ? 3 : 0) + longTail + rare + headPenalty;
  scored.push({ query: q, slug, demand: d, impressions: g, score });
}
scored.sort((a, b) => b.score - a.score);

const out = {
  at: new Date().toISOString(),
  sources: { demand: harvests.at(-1) ?? null, gap: bos.at(-1) ?? null },
  note: "Scarcity = demand signal x arithmetic capability. A topic scores high when people type it and the answer needs a number from a document.",
  topics: scored.slice(0, 50),
};
writeFileSync(join(ROOT, "data", "scarcity-topics.json"), JSON.stringify(out, null, 2), "utf8");

console.log("SCARCITY TOPICS\n" + "=".repeat(70));
console.log(`  candidates: ${scored.length} (demand ${demand.size}, gap ${gap.size})`);
for (const t of scored.slice(0, TOP)) {
  console.log(`  ${String(t.score).padStart(4)}  d=${String(t.demand).padStart(2)} imp=${String(t.impressions).padStart(3)}  ${t.query.slice(0, 62)}`);
}
console.log("\n  written data/scarcity-topics.json");
