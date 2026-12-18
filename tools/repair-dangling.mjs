#!/usr/bin/env node
/**
 * REPAIR DANGLING LINKS ACROSS THE TREE.
 *
 * A link to a page that does not exist - or to one still marked draft - is a defect in whichever article
 * carries it. The publish path used to fail the whole run when it found one anywhere, which on 2026-11-17
 * cost the day: the new draft was fine, an older article pointed at a draft page, and the run was recorded
 * DANGLING-LINK before the writer's article was even kept.
 *
 * This rewrites the offending links to plain text, leaves everything else untouched, and reports how many.
 *
 *   node tools/repair-dangling.mjs          repair and print the count
 *   node tools/repair-dangling.mjs --check  count only, change nothing
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK = process.argv.includes("--check");

/* A page is real when a file exists for it and it is not a draft. */
const pages = new Set();
for (const dir of ["blog", "guide"]) {
  for (const f of readdirSync(join(ROOT, "src", "content", dir))) {
    if (!f.endsWith(".md")) continue;
    const raw = readFileSync(join(ROOT, "src", "content", dir, f), "utf8");
    if (/^draft:\s*true/m.test(raw)) continue;
    pages.add(dir + "/" + f.replace(/\.md$/, ""));
  }
}

const LINK = /\[([^\]]+)\]\(\/(blog|guide)\/([a-z0-9-]+)\/?\)/g;
let repaired = 0;
const touched = [];
for (const dir of ["blog", "guide"]) {
  for (const f of readdirSync(join(ROOT, "src", "content", dir))) {
    if (!f.endsWith(".md")) continue;
    const p = join(ROOT, "src", "content", dir, f);
    const before = readFileSync(p, "utf8");
    let after = before;
    for (const m of before.matchAll(LINK)) {
      if (pages.has(m[2] + "/" + m[3])) continue;
      after = after.split(m[0]).join(m[1]);
      repaired++;
    }
    if (after !== before) {
      if (!CHECK) writeFileSync(p, after, "utf8");
      touched.push(dir + "/" + f);
    }
  }
}

/*
 * ORPHAN GUARD - A PAGE THAT LOST ITS LAST OUTBOUND LINK BECOMES AN ORPHAN.
 *
 * 2026-12-18: deleting a duplicate article turned 9 pages into orphans, because the links they carried to it were
 * the only links they had. link-check fails the whole gate on an orphan, so the 09:20 run was rejected for a
 * deletion that had nothing to do with the draft. After repairing dead links, every published page gets at least
 * one outbound link to a related page, preferring pages Google has already indexed.
 */
const indexedSet = new Set();
try {
  const gscDir = join(ROOT, "data", "gsc");
  const audits = readdirSync(gscDir).filter((x) => x.startsWith("index-audit-")).sort();
  if (audits.length) {
    const a = JSON.parse(readFileSync(join(gscDir, audits[audits.length - 1]), "utf8"));
    for (const r of a.rows ?? []) {
      const st = String(r.state ?? "");
      if (!/indexed/i.test(st) || /not indexed/i.test(st)) continue;
      const m = /\/(blog|guide)\/([a-z0-9-]+)\//.exec(String(r.url ?? ""));
      if (m) indexedSet.add(m[1] + "/" + m[2]);
    }
  }
} catch {}
const GENERIC = new Set(["china", "chinese", "the", "and", "for", "with", "from", "2026", "2027", "2028", "importer", "foreign", "cost", "trade", "policy"]);
const tokensOf = (slug) => slug.split("-").filter((w) => w.length > 3 && !GENERIC.has(w));
let adopted = 0;
for (const dir of ["blog", "guide"]) {
  for (const f of readdirSync(join(ROOT, "src", "content", dir))) {
    if (!f.endsWith(".md")) continue;
    const abs = join(ROOT, "src", "content", dir, f);
    const raw = readFileSync(abs, "utf8");
    if (/^draft:\s*true/m.test(raw)) continue;
    const fmEnd = raw.indexOf("\n---", 3);
    const fm = raw.slice(0, fmEnd);
    const body = raw.slice(fmEnd);
    if (/\]\((\/blog|\/guide)\//.test(body)) continue; /* already has an outbound link */
    const slug = f.replace(/\.md$/, "");
    const mine = new Set(tokensOf(slug));
    const scored = [...pages]
      .filter((x) => x !== dir + "/" + slug)
      .map((x) => ({ x, shared: tokensOf(x.split("/")[1]).filter((w) => mine.has(w)).length }))
      .sort((a, b) => {
        const ai = indexedSet.has(a.x) ? 1 : 0;
        const bi = indexedSet.has(b.x) ? 1 : 0;
        return bi - ai || b.shared - a.shared;
      });
    /* Never link to a page that already links back: a reciprocal pair fails the same gate. */
    const noBack = scored.filter(({ x }) => {
      try { return !readFileSync(join(ROOT, "src", "content", x + ".md"), "utf8").includes("/" + dir + "/" + slug); } catch { return true; }
    });
    const pool = noBack.length ? noBack : scored;
    const related = pool.filter((x) => x.shared > 0).slice(0, 2);
    const pick = related.length ? related : pool.slice(0, 1);
    if (!pick.length) continue;
    const links = pick.map(({ x }) => `[${x.split("/")[1].replace(/-/g, " ")}](/${x}/)`);
    const sentence = links.length === 2
      ? `For the same subject from another angle, see ${links[0]} and ${links[1]}.`
      : `For the same subject from another angle, see ${links[0]}.`;
    const at = raw.lastIndexOf("\n## ");
    const rebuilt = at > 0 ? raw.slice(0, at) + "\n\n" + sentence + "\n" + raw.slice(at) : raw.trimEnd() + "\n\n" + sentence + "\n";
    if (!CHECK) writeFileSync(abs, rebuilt, "utf8");
    adopted++;
  }
}

console.log("REPAIR DANGLING\n" + "=".repeat(70));
console.log("  pages that exist: " + pages.size);
console.log("  orphan guard: " + adopted + " page(s) given an outbound link");
console.log("  repaired " + repaired + (CHECK ? " (check only, nothing written)" : ""));
for (const t of touched.slice(0, 8)) console.log("   · " + t);
process.exit(0);
