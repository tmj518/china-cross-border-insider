/**
 * The writer. Turns a directive into a draft article.
 *
 *   node tools/cloud-executor.mjs --directive-file=data/tmp/directive.json
 *   node tools/cloud-executor.mjs --keyword="..." --angle="..."
 *
 * Writes `data/drafts/<slug>.md` and prints a one-line verdict. It does not publish, does not commit,
 * and does not decide whether the article is good - `cloud-qa.mjs` does that, and the gate does the
 * part of it that can be mechanical.
 *
 * ## Why an exemplar rather than a description of the format
 *
 * The structure is fifteen frontmatter fields and ten body sections with rules attached to each: the
 * confidence section's three headings must be exactly `Confirmed.` / `Inferred.` / `What would change
 * my mind.`; there must be at least one blockquote; the FAQ answers run 80 to 150 words; `may` and
 * `could` are blocked outright. Describing that produces something close and wrong. Two published
 * articles are passed in full as the shape to match, with the instruction to follow the form and
 * replace every fact.
 *
 * ## What it refuses to do
 *
 * It will not write a figure it was not given a source for. The directive carries the facts; when the
 * directive carries fewer than the minimum number of figures, this exits with that as the reason
 * rather than letting the model fill the gap from memory. That single refusal is what separates this
 * from a text generator pointed at a keyword, and it is the mechanical half of the rule that a number
 * must be traceable to a document.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { askJson, summary as providerSummary } from "./lib-llm.mjs";

/*
 * THE SITE RULES, AT MODULE SCOPE.
 *
 * They were defined inside pitfallRules() so the two prompt templates that call siteRules() could not see
 * them: the 07:20 slot on 2026-11-13 died on "siteRules is not defined" after the function had passed
 * node --check, because a nested declaration is legal syntax and an invisible symbol at once.
 */
const siteRules = () =>
  "THE CHARTER THIS SITE IS WRITTEN TO:\n" + CHARTER.map((c) => "  - " + c).join("\n") +
  "\n\nTHE RULES A DRAFT MUST MEET:\n" + SITE_RULES.map((r, i) => `  SITE RULE ${i + 1}: ${r}`).join("\n") +
  "\n\nWHAT THE REVIEWER WILL CHECK, line by line - a draft that fails any of these comes back:\n" +
  REVIEW_CHECKS.map((c) => "  - " + c).join("\n") +
  "\n\nA GUIDE MUST MEET THIS:\n" + GUIDE_STANDARD.map((c) => "  - " + c).join("\n");
import { SITE_RULES, CHARTER, REVIEW_CHECKS, GUIDE_STANDARD } from "./site-rules.mjs";
/*
 * The frontmatter constraints live in one place so the prompt, this validator and the parity check all
 * read the same list. They were described in three places that could not check each other, and twice in
 * one day a field fell through the gap - `stakes` was never validated at all, and a draft whose value
 * was "high" passed every check and then failed the build.
 */
import { TEXT_LIMITS, ENUMS, REQUIRED, violationsOf, limitsForPrompt } from "../src/lib/schema-rules.mjs";
import { MIN_SUBSTANTIVE } from "../src/lib/figure-limits.mjs";
import { substantiveFigures } from "../src/lib/figures.mjs";

const ROOT = process.cwd();
const BLOG = join(ROOT, "src", "content", "blog");
/*
 * One constant, imported. It was five here and five in two other files, which is three places to disagree.
 * Lowered to two on 2026-10-17, together with the change to what counts - see src/lib/figures.mjs.
 */
const MIN_FIGURES = MIN_SUBSTANTIVE;

/**
 * Pull the article out of a model response, accepting two shapes.
 *
 * Asking for JSON does not guarantee getting it. On the first live run Doubao returned the article as
 * plain markdown with no wrapper, and the run failed with WRITE-FAILED while a complete article sat in
 * the response. The article was there; only the envelope was missing, and packaging is the part this
 * code can do for itself.
 *
 *   1. JSON with an `article` key - the shape requested.
 *   2. Raw markdown beginning with frontmatter - what a model produces when it reads the instructions
 *      as a specification rather than a protocol. Detected by a leading `---` followed by a `title:`
 *      within the first block, which is specific enough that prose cannot be mistaken for it.
 *   3. The same markdown inside a code fence, which some models add unprompted.
 *
 * Anything else returns null, and the caller reports what the response actually began with rather than
 * a generic parse error.
 */
export function extractArticle(r, fallbackSlug) {
  if (r?.json?.article) {
    return { article: r.json.article, slug: r.json.slug ?? fallbackSlug, notes: r.json.notes, shape: "json" };
  }
  const raw = String(r?.text ?? "").trim();
  if (!raw) return null;
  const unfenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/.exec(raw)?.[1] ?? raw;
  const looksLikeArticle = unfenced.startsWith("---") && /^title:\s/m.test(unfenced.slice(0, 3000));
  if (!looksLikeArticle) return null;
  const title = /^title:\s*"?(.+?)"?\s*$/m.exec(unfenced)?.[1] ?? "";
  return {
    article: unfenced,
    slug: fallbackSlug,
    notes: `unwrapped markdown; title read as "${title.slice(0, 60)}"`,
    shape: "markdown",
  };
}

/**
 * Check the frontmatter against the content schema's hard limits before anything downstream sees it.
 *
 * The schema is not advisory. `subtitle: z.string().max(160)` means a 161-character subtitle fails
 * Astro's content validation, and a failed content validation fails the *whole build* - every page,
 * not just the new one. On 2026-10-17 a generated draft carried a subtitle over the limit, the build
 * died with InvalidContentEntryDataError, and the pipeline reported "the reviewer did not approve":
 * the review had been handed a file that could not compile, so its verdict described the build rather
 * than the article. Two symptoms, one cause, and the cause was three lines from the top.
 *
 * The prompt states the limits. The prompt is not a guarantee. This is the check that makes it one, and
 * it runs before the draft is written anywhere: a draft that cannot build is not a draft, and passing
 * it to a reviewer wastes a model call and produces a report about the wrong thing.
 *
 * Deliberately strict about the declared limits rather than about what the schema happens to accept,
 * because the schema has been tightened before and a document that only just passed is the one that
 * breaks later.
 */
/*
 * The constraints are imported rather than restated. The previous version of this file carried its own
 * three-entry list of text limits, and the schema has twenty fields - so `stakes`, an enum, was never
 * checked, a draft with `stakes: "high"` was written to the collection, and the build failed with
 * `Invalid option: expected one of "priced"|"directional"`. The reviewer then reported "no parseable
 * verdict", having been handed a file that could not compile.
 *
 * tools/check-schema-parity.mjs proves the imported list and the schema agree, so this cannot drift
 * silently again.
 */


/**
 * The next article number, from the collection rather than from the model.
 *
 * A number identifies a position in the sequence, so a new article is one past the highest that exists. The
 * writer is asked for the field because the prompt's specification names it, but its value is replaced here -
 * on 2026-10-17 a draft arrived with #24 and the collection already had a #24, which puts two pages in the
 * same slot and shows up on a listing page weeks later.
 *
 * Recomputed at write time from what is on disk, so it cannot itself collide.
 */
function nextArticleNumber() {
  const dir = join(ROOT, "src", "content", "blog");
  let max = 0;
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".md"))) {
      const m = /^articleNumber:\s*(\d+)/m.exec(readFileSync(join(dir, f), "utf8"));
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  /* Drafts in flight have not been numbered yet, but a re-run of the same subject should not skip. */
  const drafts = join(ROOT, "data", "drafts");
  if (existsSync(drafts)) {
    for (const f of readdirSync(drafts).filter((x) => x.endsWith(".md"))) {
      const m = /^articleNumber:\s*(\d+)/m.exec(readFileSync(join(drafts, f), "utf8"));
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max + 1;
}

/** Parse the flat frontmatter block into an object, unquoting simple values. */
function frontmatter(article) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(article);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"');
    fields[kv[1]] = v;
  }
  return fields;
}

/** Every way this draft would fail the content schema, which fails the whole build. */
/*
 * THE REPAIR THAT WAS NEVER WRITTEN.
 *
 * cloud-executor has called repairFrontmatter since 2026-10-18 and the function never existed. Nothing
 * noticed because no draft had ever reached this branch; on 2026-10-31 the first draft with an
 * over-long field took it and the writer step died with "ReferenceError: repairFrontmatter is not
 * defined", which the card reported as WRITE-FAILED and the article was lost.
 *
 * What it may repair is narrow on purpose: an over-long string is a typo with a number attached, and
 * truncating it keeps the meaning. A wrong enum or a missing required field is not mechanical - guessing
 * there would be fabricating metadata - so those stay violations and the draft is still refused.
 */
/*
 * THE FIELDS THE PIPELINE CAN WRITE ITSELF, WRITTEN BEFORE THE GATE SEES THEM.
 *
 * On 2026-10-31 the writer produced a complete article and omitted three fields the schema requires:
 * figures, information_gain and category. The post-publish gate caught it and rolled the page back,
 * which is the guard working - but the writer had been handed five verified figures in the directive and
 * simply did not copy them, and the other two are constants of this publication.
 *
 * Only fields with a defensible source are filled: the figures come from the directive (already verified
 * against fetched documents upstream), the category from the directive, and information_gain is
 * "primary-source" whenever the body quotes a document. Nothing here invents a number.
 */
/*
 * A TITLE THAT ALREADY EXISTS IS A DUPLICATE PAGE, AND THE GATE SAYS SO AFTER THE FACT.
 *
 * On 2026-11-03 the writer produced "Brazil's beef quota filled on 29 September…" - the same sentence as the
 * 2026-11-01 article, under a slug whose word order was swapped. The duplicate-subject check compares figures
 * and keyword stems, so it passed; the CI gate then failed on a duplicate title, which is the correct place
 * to catch it and the most expensive. Checking the title against the collection before staging costs a
 * directory listing.
 *
 * The title is also trimmed to sixty columns here, because the writer treats the limit as advice.
 */
/*
 * SIMILAR IS NOT THE SAME, AND THE GATE ONLY KNEW "SAME".
 *
 * 2026-11-07: "EU imposes definitive anti-dumping duties on PET Spunbond" published a day after "EU slaps
 * definitive anti-dumping duties of 39.8% to 48.1%" - same event, different wording, different slug, so both
 * uniqueness checks passed and the site carried two pages for one measure. The week before it was the Brazil
 * beef safeguard, twice. Exact-match checking cannot see this; word overlap can.
 *
 * Two significant words shared in the slug, or two thirds of the title's words, means the same story.
 */
const slugOf = (article) => String((/^slug:\s*"?(.*?)"?\s*$/m.exec(article) ?? [])[1] ?? "").trim();

function titleClash(title, slug) {
  /*
   * Trade-structure words describe any measure; a shared product word is what makes it the same story.
   * Two shared product words, or the same pair in the slug, means an event that already has a page.
   */
  const GENERIC = new Set(["anti","dumping","definitive","duty","duties","imposes","impose","imposed","slaps","eu","commission","regulation","case","investigation","provisional","measures","imports","import","review","sunset","safeguard","tariff","rate","rates","quota","with","from","that","this","into","their","china","chinese","2026","2027"]);
  const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !GENERIC.has(w)));
  const mine = new Set([...words(title), ...words(slug)]);
  const dir = join(ROOT, "src", "content", "blog");
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { return null; }
  for (const f of files) {
    const other = f.replace(/\.md$/, "");
    if (other === slug) continue;
    try {
      const s = readFileSync(join(dir, f), "utf8");
      const t = (/^title:\s*"?(.*?)"?\s*$/m.exec(s) ?? [])[1] ?? "";
      const theirs = new Set([...words(t), ...words(other)]);
      const MEASURE = /(safeguard|anti-dumping|antidumping|quota|tariff|duty|levy|registration|licence|license|ban|subsidy|rebate)/i;
      const bothMeasure = MEASURE.test(title + " " + slug) && MEASURE.test(t + " " + other);
      const shared = [...mine].filter((w) => theirs.has(w));
      /* Jaccard, not a count: one distinctive product word on both sides is a duplicate; two
       * unrelated product words are not. {"spunbond"} vs {"spunbond"} is 1.0, {"spunbond"} vs {"polysilicon"} is 0. */
      const union = new Set([...mine, ...theirs]).size;
      const jaccard = union ? shared.length / union : 0;
      /* Sharing a product word is how a beat works; sharing a product AND a measure is a duplicate. */
      if (bothMeasure && shared.length >= 1 && jaccard >= 0.5) return { file: f, title: t.slice(0, 80), shared: shared.join("+"), jaccard: jaccard.toFixed(2) };
    } catch {}
  }
  return null;
}

const plusDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function fitTitle(article) {
  const f = frontmatter(article);
  if (!f) return { article, problem: "no frontmatter" };
  const title = String(f.title ?? "").replace(/^"|"$/g, "");
  /*
   * A TRUNCATED TITLE MUST STILL BE A SENTENCE.
   *
   * 2026-11-17: "China cuts petrol and diesel prices by 645 and 625 yuan a" shipped - the trim cut at 60
   * characters and then at the last space, leaving the article "a" dangling from "a tonne".
   */
  const STOP = new Set(["a", "an", "the", "of", "by", "at", "in", "on", "for", "and", "or", "to", "with", "from", "as", "per"]);
  let trimmed = [...title].slice(0, 60).join("");
  if (trimmed !== title) {
    const cut = trimmed.lastIndexOf(" ");
    if (cut > 30) trimmed = trimmed.slice(0, cut);
    for (let guard = 0; guard < 6; guard++) {
      const words = trimmed.trim().split(/\s+/);
      const last = (words[words.length - 1] ?? "").toLowerCase().replace(/[^a-z]/g, "");
      if (words.length > 3 && (STOP.has(last) || last.length <= 1)) {
        words.pop();
        trimmed = words.join(" ");
        continue;
      }
      break;
    }
    trimmed = trimmed.replace(/[\s,;:.\-]+$/, "");
  }
  const dir = join(ROOT, "src", "content", "blog");
  let clash = null;
  for (const file of readdirSync(dir).filter((x) => x.endsWith(".md"))) {
    try {
      const s = readFileSync(join(dir, file), "utf8");
      const other = (/^title:\s*"?(.*?)"?\s*$/m.exec(s) ?? [])[1] ?? "";
      if (other && (other === title || other === trimmed)) { clash = file; break; }
    } catch {}
  }
  if (clash) return { article, problem: `the title already exists in ${clash}` };
  /* Near-duplicates: the same event written twice with different wording. */
  const near = titleClash(title, slugOf(article));
  if (near) return { article, problem: `looks like \"${near.title}\" in ${near.file} (slug overlap ${near.sharedSlug}, title overlap ${near.ratio})` };
  /* Exit 3 means "a duplicate, not a bad draft", so the pipeline reports DUPLICATE-SUBJECT and can retry */
  /* with another subject instead of spending three revisions on a title that will never be needed.      */
  if (near) {
    console.log("DUPLICATE " + near.file + " (shared: " + near.shared + ")");
    process.exit(3);
  }
  if (trimmed !== title) {
    const re = /^title:.*$/m;
    return { article: article.replace(re, "title: " + JSON.stringify(trimmed)), problem: null, trimmed: true };
  }
  return { article, problem: null };
}

function fillMechanical(article, directive) {
  const f = frontmatter(article);
  if (!f) return { article, filled: [] };
  const filled = [];
  const setLine = (key, value) => {
    const re = new RegExp("^" + key + ":.*$", "m");
    if (re.test(article)) article = article.replace(re, key + ": " + value);
    else article = article.replace(/^---\r?\n/, "---\n" + key + ": " + value + "\n");
  };
  const has = (k) => {
    const v = f[k];
    return v != null && String(v).trim() !== "" && String(v).trim() !== "[]";
  };
  /*
   * THE DECLARATION HAS TO MATCH WHAT THE BODY ACTUALLY DOES.
   *
   * This filled "primary-source" whenever the field was empty. A procedural guide quotes no
   * document, so the value was false, and qa-check blocks a primary-source claim whose body names no
   * document identifier - which is how the 2026-11-05 agent run lost its only draft at the last step.
   * The value now follows the body: a named document makes it primary-source, anything else is
   * custom-calculation, which is what a worked procedure honestly is.
   */
  const DOC_ID = /\b\d{1,3}\s?FR\s?\d{3,6}\b|\bHTSUS\s?9903\b|\bAnnouncement\s+No\.?\s?\d+|\b(?:Periodical|Circular|Order|Decision)\s+No\.?\s?\(?\d+|\bRegulation\s+\(EU\)\s+\d{4}\/\d+|\bCELEX\b|\bOJ\s?L\s?\d/i;
  /*
   * A DATE THE WRITER INVENTS CANNOT BE REPAIRED BY THE MAINTENANCE STEP.
   *
   * refresh-review-dates runs before the pipeline, so it can only fix dates that were already older than
   * today. On 2026-11-07 the writer published an article whose reviewBy was the previous day; the refresh had
   * already run, CI then failed on a date nobody had set on purpose, and the operator read it as another
   * gate problem. The value is a constant of this publication, not a judgement: six months from publication.
   */
  if (!has("reviewBy") || String(f.reviewBy ?? "").replace(/"/g, "") < plusDays(90)) {
    setLine("reviewBy", plusDays(180));
    filled.push("reviewBy");
  }
  /* An explainer overrides whatever the writer declared: it names no document, so primary-source is false. */
    if (true) {   /* always recomputed from the body: the writer claims primary-source by instinct */
    const bodyText = article.split(/^---$/m).slice(2).join("---");
    /* An explainer names no document, so it cannot claim primary-source. "cross-source" is what it is. */
    setLine("information_gain", directive?.explainer ? '"cross-source"' : (DOC_ID.test(bodyText) ? '"primary-source"' : '"custom-calculation"'));
    filled.push("information_gain");
  }
  const CATEGORY_ENUM = ["trade-policy", "platforms", "supply-chain", "sourcing", "logistics"];
  const cat = String(f.category ?? "").replace(/"/g, "").trim();
  if (!CATEGORY_ENUM.includes(cat)) {
    const fromDirective = String(directive?.category ?? "").replace(/"/g, "").trim();
    setLine("category", '"' + (CATEGORY_ENUM.includes(fromDirective) ? fromDirective : "trade-policy") + '"');
    filled.push("category");
  }
  const figures = Array.isArray(directive?.figures) ? directive.figures : [];
  if (!has("figures") && figures.length) {
    const blockLines = ["figures:", ...figures.map((x) =>
      "  - value: " + JSON.stringify(String(x.value ?? "")) +
      "\n    unit: " + JSON.stringify(String(x.unit ?? "")) +
      "\n    period: " + JSON.stringify(String(x.period ?? "")) +
      "\n    source: " + JSON.stringify(String(x.source ?? "")) +
      "\n    retrieved: " + JSON.stringify(String(x.retrieved ?? directive?.date ?? ""))
    )].join("\n");
    if (/^figures:\s*\[\s*\]\s*$/m.test(article)) article = article.replace(/^figures:\s*\[\s*\]\s*$/m, blockLines);
    else if (/^figures:/m.test(article)) article = article.replace(/^figures:[\s\S]*?(?=\n[a-z_]+:|\n---)/m, blockLines);
    else article = article.replace(/^---\r?\n/, "---\n" + blockLines + "\n");
    filled.push("figures x" + figures.length);
  }
  return { article, filled };
}

async function repairFrontmatter(article, violations) {
  let out = article;
  const repaired = [];
  for (const v of violations) {
    const m = /^(\w+) is (\d+) characters and the schema allows (\d+)$/.exec(String(v));
    if (!m) continue;
    const field = m[1];
    const limit = Number(m[3]);
    const re = new RegExp("^(" + field + ":\\s*\"?)([^\"\\n]+)(\"?)$", "m");
    const hit = re.exec(out);
    if (!hit) continue;
    let cut = [...hit[2]].slice(0, limit).join("");
    const space = cut.lastIndexOf(" ");
    if (space > limit * 0.6) cut = cut.slice(0, space);
    cut = cut.replace(/[\s,;:.]+$/, "");
    if (!cut) continue;
    out = out.replace(re, `$1${cut}$3`);
    repaired.push(field);
  }
  return repaired.length ? { article: out, repaired } : null;
}

function schemaViolations(article) {
  const f = frontmatter(article);
  if (!f) return ["no frontmatter block: the file must open with --- on its own line and close it the same way"];
  return violationsOf(f);
}

/**
 * What the site's own readers have actually done, if anything is recorded.
 *
 * The pipeline decided what to write from the primary documents alone - what changed, what is uncovered,
 * what the competition looks like - and nothing from whether the last thirty articles were read. The
 * operator asked for that loop directly.
 *
 * Passed to the writer as context and never as an instruction to imitate, because with one month of data
 * across thirty articles every difference is consistent with noise, and a writer told to copy a
 * three-pageview article copies nothing in particular. The brief says so in its own words.
 *
 * Reads the recorded snapshots only. This does not touch the network: a writer call must not fail because
 * an analytics endpoint was slow, and the data would be a day old either way.
 *
 * Restored 2026-10-17 after being deleted by accident. It had been added a few lines above the block a
 * refactor replaced, and the refactor took it with the block - leaving two call sites and no definition.
 * Nothing caught it: node --check passes a call to an undefined function, and the rehearsal stubs this
 * whole module out, so the real file was never executed. Both gaps are now covered, the second by
 * tools/check-defined.mjs.
 */
function readershipBrief() {
  const dir = join(ROOT, "data", "analytics");
  if (!existsSync(dir)) return null;
  let latest = null;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    try {
      latest = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch {
      /* a malformed snapshot is the analytics tool's problem, reported there */
    }
  }
  if (!latest) return null;
  const lines = [`READERSHIP - measured, ${latest.totalPageviews} pageview(s) over the last ${latest.windowDays} day(s)`];
  const articles = (latest.pages ?? []).filter((p) => p.path?.startsWith("/blog/"));
  if (!articles.length) {
    lines.push("  No article has been read in this window. That is a fact about distribution, not about");
    lines.push("  the subjects, so it is not a reason to avoid or prefer any topic.");
  } else {
    for (const p of articles.slice(0, 12)) lines.push(`  ${String(p.views).padStart(5)}  ${p.path}`);
    lines.push(`  Across ${articles.length} article(s). This is not enough to rank subjects - do not imitate the`);
    lines.push("  most read or avoid the least read; neither has been read by enough people for the");
    lines.push("  difference to mean anything. Use it only to notice that a subject was read at all.");
  }
  return lines.join("\n");
}


/**
 * What went wrong in recent runs, for the writer to account for.
 *
 * Two kinds of entry live in data/lessons.jsonl: a review that could not be produced, and a publication
 * that went out without one. Both mean the article's second opinion was missing, and the writer should
 * compensate - by being more careful with its confidence section, which is the part a reviewer is most
 * likely to catch.
 *
 * Only the last few are read, and only their kind and detail. A writer given a growing log becomes
 * defensive; a writer told "the last three reviews were unavailable, be explicit about what is inferred"
 * does something useful with it.
 */
/*
 * THE PITFALL LIST, READ BY BOTH MODELS.
 *
 * data/pitfalls.txt is derived from docs/错题本.md: one line per mistake this publication has already
 * made. It is prepended to what the writer sees, because a reviewer rejection teaches one article and this
 * list teaches every article after it.
 */
function pitfalls() {
  try {
    const t = readFileSync(join(ROOT, "data", "pitfalls.txt"), "utf8").trim();
    return t ? "MISTAKES THIS PUBLICATION HAS ALREADY MADE - do not repeat any of them:\n" + t : null;
  } catch { return null; }
}

function recentLessons(limit = 5) {
  const p = join(ROOT, "data", "lessons.jsonl");
  if (!existsSync(p)) return null;
  let lines = [];
  try {
    lines = readFileSync(p, "utf8").split("\n").filter(Boolean).slice(-limit);
  } catch {
    return null;
  }
  const entries = [];
  for (const l of lines) {
    try {
      const e = JSON.parse(l);
      if (e.kind && e.detail) entries.push(`  ${e.kind}: ${String(e.detail).slice(0, 160)}`);
    } catch {
      /* a malformed line is the writer of that line's problem, not this one's */
    }
  }
  if (!entries.length) return pitfalls();
  return [pitfalls(), "", 
    "RECENT PROBLEMS IN THIS PIPELINE",
    ...entries,
    "",
    "These mean a review was missing or a publication went out without one. Compensate where it",
    "matters: be explicit in **Inferred.** about what rests on a single document, and do not state a",
    "number as confirmed unless the document says it.",
  ].join("\n");
}

/** The structure, as a specification the model is asked to satisfy. */
const STRUCTURE = `The article must have this exact shape.

Frontmatter fields: title, subtitle, description, publishDate, reviewBy, stakes, category, audience,
tags, priority, featured, draft, articleNumber, target_keyword, search_intent, information_gain,
sources, figures.

${limitsForPrompt()}

Body sections, in this order and with these exact headings:
  ## AI Summary         60 to 100 words. Conclusion first: what the change is and what it costs whom.
  ## What happened      the precise change, with numbers and the instrument that made it
  ## Why now            the timing, and what moved. Keep this section tight.
  ## So what            the judgement plus the cost arithmetic. This is the most valuable section.
  ## How confident      exactly three paragraphs, each starting with the bold label on its own line:
                          **Confirmed.** ...
                          **Inferred.** ...
                          **What would change my mind.** ...
                        The headings must be those words. Anything else fails the gate.
  ## For you            three or more MARKDOWN BULLET LINES. Each line begins with a hyphen, a space, two
                     asterisks, the audience segment, a colon, two asterisks, then the instruction. Exactly:
                     "- **Importers holding in-transit cargo:** file every declaration before the deadline."
                     Three different situations, not three names for the same importer. A bold PARAGRAPH followed
                     by an em dash is not a bullet line and the gate counts zero segments - that mistake was made
                     twice on 2026-10-18 and blocked the next run both times.
  ## The data point     one sentence, then a <div class="callout"> containing it
  ## FAQ                4 to 5 questions, each answer between 80 and 150 words. Three is the floor and leaves no margin.
                       (2026-12-25: a three-question FAQ published at the floor and the reviewer objected.)
                        Write each question as a bold line ending in a question mark, on its own
                        line, then the answer as a paragraph. A ### heading also works.
  ## How we calculated this   the arithmetic in a fenced code block
  ## The point          one paragraph

Also required:
  - at least one blockquote line starting with "> " (a definition block for the key term)
  - at least one markdown table, and at least 3 rows of a table carrying an amount
  - at least 3 internal links to other articles, in the form [anchor](/blog/<slug>/)
/*
 * DERIVED TOTALS ARE ASSUMPTIONS, NOT FINDINGS.
 *
 * 2026-12-06: an article added a 100 yuan per-item charge to a 1,700 yuan per-page charge and published 1,800 yuan
 * as the price, while the same article admitted the measures do not say the two tracks stack. The reviewer caught it;
 * the reader would have quoted it. Any total that is not stated in a source must be labelled as an assumption and
 * must carry the bound: "if X applies, the bill is A; if the charge replaces it, B".
 */
/*
 * E-E-A-T, MADE CONCRETE.
 *
 * Google's quality guidance asks for experience, expertise, authoritativeness and trustworthiness. For this site
 * that translates into four things a reader can check, and they are not decoration: the method sentence, the
 * limitation, the dated source and the reader's next step.
 */
- Show the experience: one sentence in "How confident" that says what the figure is based on ("read from the
  notice's annex", "computed from the two rates in the schedule") - never a claim of having visited or tested.
- Show the limitation: one sentence naming what the sources do not settle. A page that admits a gap is trusted more
  than one that fills it with invention.
- Date every source in the figure record, and keep the retrieval date honest.
- End with the reader's next step in the form they will actually take it (what to check, what to ask, what to file).
- NEVER INVENT A BASELINE: if a source gives a change ("up 3.0% to X") but not the prior value, do not
  divide or back out the prior value and present it as a comparison point. Say the source gives the change only.
- NEVER CALL A PRICE A FLOOR: one period of movement does not establish a bottom. Report the period's value and say
  the source publishes no forward view.
- FIGURE VALUE FORMAT: every figure's value must be a number with a unit - digits, a percentage, a date
  or a currency amount (e.g. "99,512.5", "10%", "2027-01-01"). Never put a sentence, a document title or an
  attachment name in a value field. If the only wording you have is a phrase, quote it in the body instead.
- CALCULATION BLOCK: the "How we calculated this" section carries the arithmetic in a fenced code block (a triple-backtick text block),
  with the numbers and the operations on separate lines. A section without the fenced block fails the gate.
- A total you derive rather than read is an assumption. State the assumption in the same sentence, give the bound
  (what the figure is if the assumption fails), and never present the sum as the price.
  - 1,200 to 1,800 words of body prose if the article carries a cost table
  - 1,000 to 2,000 words of body prose if it does not. The floor is dead: the gate accepts 100 words
    now, so no article is rejected for length. But a short article is a worse article, and the honest way to fill
    a thousand words from thin material is to work the arithmetic through more than one scenario rather than to
    pad. If your draft comes in under 1,100 words, EXPAND, DO NOT STOP: add one more worked case to "So what", and
    one more reader group to "For you", until the count clears 1,200. THE FLOOR IS 1,000 AND IT IS COUNTED: a draft of 789 words
    was rejected on 2026-10-18 because this line only named the case with a cost table, so the writer never learned
    what the other case required. If the directive's figures are thin, extend "So what" and "For you" with the
    arithmetic and the operational steps - never shorten the article to fit the material.

Blocked words, case-insensitive, anywhere in the file: may, could.
Note that this catches the month May as well. Write dates as "24 September 2026" and never "May 2026";
if a May date is unavoidable, express it through the instrument number instead.`;

const RULES = `Non-negotiable rules.

1. Use only the figures supplied in the directive. Do not add a number that is not in that list, and
   do not change the value, unit, period, source or retrieved date of one that is.
2. Do not invent a quotation, a person, an experience, or a panel of data. The first person is banned
   entirely: never "I found", "my supplier", "our data". There is no human reviewer and an invented
   experience cannot be caught by any check.
3. "How confident" must separate what a document supports from what you are inferring. If a number
   rests on a single document, say so in the Inferred paragraph. Do not present an inference as fact.
4. Do not write a duty rate, a deadline or an effective date that the directive did not supply.
5. Write in plain declarative sentences. State what happens. Never hedge.
6. The reader is an importer or a foreign merchant, not a lawyer. Give them the number and the action.`;

/**
 * Read a `--name=value` argument.
 *
 * Module level rather than local to parseDirective, because the revision round reads two more flags and
 * a copy inside one function is invisible to the other. The first version defined it inside
 * parseDirective only, and the revision path failed with "flag is not defined" on its first run -
 * which is the good outcome, since the alternative was a silent fallback to a fresh article instead of
 * a revision.
 */
function flag(name, dflt) {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
}

function parseDirective() {
  const file = flag("directive-file", null);
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const keyword = flag("keyword", null);
  if (!keyword) return null;
  return {
    slug: flag("slug", keyword.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)),
    title_idea: flag("title", keyword),
    keyword,
    angle: flag("angle", ""),
    category: flag("category", "trade-policy"),
    audience: flag("audience", "importer"),
    figures: [],
    sources: [],
  };
}


/**
 * The published articles, as something the writer can link to.
 *
 * Read from src/content/blog at call time rather than kept in a list, so it cannot go stale. Only the
 * fields needed to choose a link are included: a number, a category, the slug and the title. Drafts are
 * excluded, because a link to a page that does not exist is a broken link.
 *
 * The list is capped. A writer given ninety options picks worse than one given thirty, and the newest are
 * the most likely to be related to today's subject.
 */
function linkableArticles(limit = 40) {
  const dir = join(ROOT, "src", "content", "blog");
  if (!existsSync(dir)) return null;
  const rows = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".md"))) {
    const src = readFileSync(join(dir, f), "utf8");
    if (/^draft:\s*true/m.test(src)) continue;
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(src)?.[1] ?? "";
    const g = (k) => new RegExp("^" + k + ":\\s*\"?(.*?)\"?\\s*$", "m").exec(fm)?.[1] ?? "";
    const slug = f.replace(/\.md$/, "");
    const title = g("title");
    if (!title) continue;
    rows.push({ n: Number(g("articleNumber")) || 0, cat: g("category"), slug, title, date: g("publishDate") });
  }
  if (!rows.length) return null;
  rows.sort((a, b) => (b.date > a.date ? 1 : b.date < a.date ? -1 : 0));
  const list = rows.slice(0, limit).map((r) => `  #${r.n || "?"}  [${r.cat || "uncategorised"}]  /blog/${r.slug}/  — ${r.title.slice(0, 90)}`);
  return [
    "ARTICLES YOU MAY LINK TO",
    "",
    "Your article must carry at least three links to other articles on this site, in the form",
    "[anchor text](/blog/<slug>/), using slugs from this list. Your article is new, so choose the ones a",
    "reader of this piece would actually want next - a link nobody would follow is worse than none.",
    "",
    ...list,
  ].join("\n");
}

function exemplars(n = 2) {
  const out = [];
  for (const f of readdirSync(BLOG).filter((x) => x.endsWith(".md"))) {
    const t = readFileSync(join(BLOG, f), "utf8");
    if (/^draft:\s*true/m.test(t)) continue;
    if (!/^information_gain:\s*"?custom-calculation/m.test(t)) continue;
    out.push(t);
    if (out.length >= n) break;
  }
  return out;
}

async function main() {
  const directive = parseDirective();
  if (!directive) {
    console.log("usage: node tools/cloud-executor.mjs --directive-file=data/tmp/directive.json");
    console.log("       node tools/cloud-executor.mjs --keyword=... --angle=...");
    process.exit(2);
  }

  const figures = Array.isArray(directive.figures) ? directive.figures : [];
  const sourced = figures.filter((f) => f && f.value && f.source && f.retrieved);
  /* An explainer states no number, so there is no figure to require; the refusal below is about inventing one. */
const explainerMode = directive?.explainer === true && figures.length === 0;
if (!explainerMode && sourced.length < MIN_FIGURES) {
    console.log(`REFUSED - the directive carries ${sourced.length} sourced figure(s), the gate requires ${MIN_FIGURES}.`);
    console.log("");
    console.log("  A writer told to produce an article will produce one, and the numbers it cannot find it");
    console.log("  will invent in the right format. The instruction to this module is therefore that it");
    console.log("  writes only from figures it was handed. Populate the directive first - by reading the");
    console.log("  source documents and archiving them with tools/store-source.mjs - and run this again.");
    console.log("");
    console.log("  Each figure needs all five parts: value, unit, period, source, retrieved.");
    process.exit(3);
  }

  const examples = exemplars();
  const task0 = `Write one article for Landed Math.

DIRECTIVE
  slug      : ${directive.slug}
  working title : ${directive.title_idea ?? ""}
  target keyword: ${directive.keyword ?? ""}
  category  : ${directive.category ?? "trade-policy"}
  audience  : ${directive.audience ?? "importer"}
  angle     : ${directive.angle ?? ""}

${STRUCTURE}

${RULES}

${siteRules()}
${pitfallRules()}

${readershipBrief() ? readershipBrief() + "\n\n" : ""}${recentLessons() ? recentLessons() + "\n\n" : ""}${linkableArticles() ? linkableArticles() + "\n\n" : ""}THE FIGURES - these are the only numbers you may use:
${(sourced?.figures ?? []).length === 0 ? "\nTHIS DIRECTIVE HAS NO FIGURES. Write an explainer: describe what changed, who it affects and what to do, and state NO amount and NO percentage anywhere in the body. A single number will fail the gate.\n" : ""}${JSON.stringify(sourced, null, 2)}

THE BIBLIOGRAPHY - cite these, and only these, in the sources field:
${JSON.stringify(directive.sources ?? [], null, 2)}

${examples.length ? `TWO PUBLISHED ARTICLES, for the shape only. Copy the form, the section order, the
tone and the density. Every fact, number and name in them belongs to a different subject and must not
appear in your article.

--- EXEMPLAR 1 ---
${examples[0].slice(0, 9000)}
${examples[1] ? `\n--- EXEMPLAR 2 ---\n${examples[1].slice(0, 9000)}` : ""}` : ""}

Return the complete markdown file including its frontmatter, and nothing else. Do not wrap it in a
code fence and do not add commentary before or after it.`;

  /*
   * A revision round.
   *
   * The first design produced one draft and stopped: the reviewer refused it and the run ended with a
   * notification. That wastes the most valuable thing the pipeline generates - a specific, itemised
   * list of what is wrong with a draft that was otherwise good enough to write - and it means a draft
   * fails for a reason nobody acts on.
   *
   * The operator asked the obvious question: when the review rejects it, why not tell the writer and
   * have it correct itself? So the same model that wrote the draft is asked to fix it, with the
   * reviewer's own sentences in front of it. The reviewer then reads the revision cold, because the
   * second review is a fresh call and not the first reviewer marking its own suggestion.
   *
   * The writer is told, explicitly, that it may only change what the issues name and may not introduce
   * a figure that was not in the original bundle. A revision instruction is an invitation to invent,
   * and this closes that door the same way the first prompt does.
   */
  const revisionOf = flag("revision-of", null);
  const revisionIssues = flag("revision-issues", null);

  let task = task0;

  console.log(`EXECUTOR  slug=${directive.slug}${revisionOf ? "  (revision)" : ""}`);
  try { console.log(providerSummary()); } catch (e) { console.log("  provider summary failed: " + e.message); }
  console.log(`  figures handed over : ${sourced.length}`);
  console.log(`  exemplars           : ${examples.length}`);
  if (revisionOf) console.log(`  revising            : ${revisionOf}`);
  console.log("");

  if (revisionOf && existsSync(revisionOf)) {
    /*
     * Keep the draft being revised. The revision overwrites the same path, and a revision that fails
     * validation would otherwise leave nothing behind - the good draft destroyed by the attempt to
     * improve it. The orchestrator picks the best attempt by score, which requires the earlier drafts to
     * still exist.
     */
    const keepDir = join(ROOT, "data", "tmp", "revisions");
    mkdirSync(keepDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    copyFileSync(revisionOf, join(keepDir, `kept-${stamp}.md`));
    console.log(`  kept previous       : data/tmp/revisions/kept-${stamp}.md`);

    const previous = readFileSync(revisionOf, "utf8");
    const issues = revisionIssues
      ? (() => {
          /*
           * Accept either shape. The orchestrator writes the QA report verbatim, so the fields are at
           * the top level; an earlier version of this looked only under `qa.layers`, which is where they
           * sit in the orchestrator's own summary. It silently fell back to the first `reason` string and
           * passed one objection to the writer instead of the full list - a revision told to fix one
           * thing when five are wrong.
           */
          try {
            const parsed = JSON.parse(readFileSync(revisionIssues, "utf8"));
            const l5 = parsed?.layers?.L5 ?? parsed?.qa?.layers?.L5 ?? null;
            const list = l5?.issues ?? parsed?.qa?.layers?.L5?.issues ?? [];
            if (list.length) {
              /*
               * The reviewer returns objects now - check, rule, snippet, why, fix_type - and `String()`
               * on one produces "[object Object]", which is worse than useless because it looks like an
               * objection. Format each so the writer sees which rule, the exact text, and what kind of
               * repair is expected.
               *
               * A bare string is still accepted: a model asked for objects sometimes returns sentences,
               * and a rejection is too valuable to drop over its packaging.
               */
              return list.map((i) => {
                if (!i || typeof i !== "object") return String(i);
                const bits = [];
                if (i.rule) bits.push(`RULE: ${i.rule}`);
                if (i.check) bits.push(`CHECK: ${i.check}`);
                if (i.snippet) bits.push(`DRAFT TEXT: "${String(i.snippet).slice(0, 240)}"`);
                if (i.why) bits.push(`WHY: ${i.why}`);
                if (i.fix_type) bits.push(`FIX BY: ${i.fix_type}`);
                return bits.join("\n     ");
              });
            }
            return (parsed?.reasons ?? []).map(String);
          } catch {
            return [String(revisionIssues)];
          }
        })()
      : [];
    console.log(`  issues to fix       : ${issues.length}`);
    for (const i of issues.slice(0, 6)) console.log(`      - ${String(i).slice(0, 130)}`);

    task = `You wrote a draft for Landed Math. A separate reviewer, using a different model from a
different company, read it and refused to approve it. Fix exactly what it named and change nothing else.

THE REVIEWER'S OBJECTIONS, most serious first:
${issues.length ? issues.map((i, n) => `${n + 1}. ${i}`).join("\n") : "(no itemised list was recorded; re-read the whole draft against the rules below and correct any violation)"}

$(revisionOf ? "")THE REVIEWER'S CHECKS THAT FAILED:
${JSON.stringify((() => { try { return JSON.parse(readFileSync(revisionIssues, "utf8"))?.qa?.layers?.L5?.checks ?? {}; } catch { return {}; } })(), null, 2)}

THE REVIEWER'S SUMMARY:
${(() => { try { return JSON.parse(readFileSync(revisionIssues, "utf8"))?.qa?.layers?.L5?.summary ?? "(none)"; } catch { return "(none)"; } })()}

HOW TO REVISE

  Each objection above carries a FIX BY line naming the kind of repair. Apply each one as its kind
  says, and do not do a blind full rewrite of the article:

    FIX BY: rewrite        the wording or structure is wrong. Fix the rule it names, in place.
    FIX BY: add_sentence   one sentence is missing, usually the single-source disclosure. Add that
                           sentence and change nothing else in the paragraph.
    FIX BY: delete         something must go. Remove the invented item entirely rather than softening it.
    FIX BY: new_decision   a judgement call. Change only the specific claim named, and do not extend it.
    FIX BY: research       the draft needs a real document nobody has. You cannot fix it by writing,
                           because a number you do not have is a number you would have to invent. If you
                           are given this, say so in the notes rather than supplying a figure.

  The remaining rules still apply to every revision:

  - Address every objection. If one is unclear, remove the sentence it refers to rather than guessing.
  - Do not add a number. Every figure must already appear in the bundle below, with the same value,
    unit, period, source and retrieval date. A revision is the single most likely place for an invented
    number to enter, because the instruction to improve something invites filling gaps.
  - Do not invent an experience, a quotation, a person or a panel of data. The first person is banned.
  - Do not name a document, an article number, an instrument number or a process unless that exact
    string appears in the bundle. "Article 29" and "a filing-based regime" are the two ways this draft
    failed on 2026-11-02: both are plausible, both are unsupported, and a reviewer with the same
    documents will find them every time. Describe what the evidence shows and stop there.
  - Do not attribute motive, history or a "broader push" to a measure. The documents state what was
    decided and from when; they do not state why.
  - Never compute with a baseline the bundle does not contain. If the current rate is unknown,
    the arithmetic stops at the formula: say "at the new 35% rate the tax on a USD 10,500 vehicle is
    USD X" and leave the delta to the reader. On 2026-11-05 the draft assumed an unverified 8%
    current rate, then produced USD 8,100, 240,000 and 810,000 and a 337.5% jump from it - four
    numbers with no source, all downstream of one admitted unknown. Writing "assumed" above a number
    does not make the number sourced.
  - Never present non-compliance as a lever. Under-declaring value or weight, mis-classifying a product
    or splitting a shipment to stay under a threshold are customs offences, not cost savings, and a
    bullet that lists them as options is the objection the reviewer raised on 2026-11-03. Where the
    arithmetic invites one, say what the law requires and what the penalty exposure is.
  - Keep everything the reviewer did not object to. A revision that rewrites the whole article loses the
    parts that were already approved and usually introduces new problems.
  - Return the complete corrected markdown file, frontmatter included, and nothing else.

${STRUCTURE}

${RULES}

${siteRules()}
${pitfallRules()}

${readershipBrief() ? readershipBrief() + "\n\n" : ""}${recentLessons() ? recentLessons() + "\n\n" : ""}${linkableArticles() ? linkableArticles() + "\n\n" : ""}THE FIGURES - the only numbers permitted:
${JSON.stringify(sourced, null, 2)}

THE BIBLIOGRAPHY:
${JSON.stringify(directive.sources ?? [], null, 2)}

THE DRAFT THE REVIEWER REJECTED

${previous.slice(0, 60000)}`;
  }

  const r = await askJson({
    role: "writer",
    system:
      "You are the writer for Landed Math, an English site that turns Chinese and other official " +
      "primary documents into per-unit cost consequences for importers. You write only from the " +
      "figures you are given. You never invent a number, a source, a quotation or an experience. You " +
      "return the finished markdown file and nothing else.",
    messages: [{ role: "user", content: (() => {
      /*
       * WHAT GOOGLE DID WITH THIS SITE, AS EVIDENCE RATHER THAN OPINION.
       *
       * data/writer-brief.md is generated from the URL Inspection audit - indexed versus uncrawled, by section and by
       * size. The writer reads it before it reads the directive, so tomorrow's article is shaped by yesterday's index.
       */
      try {
        const bp = join(ROOT, "data", "writer-brief.md");
        if (!existsSync(bp)) return task;
        const brief = readFileSync(bp, "utf8").trim();
        return "WHAT GOOGLE HAS ACTUALLY DONE WITH THIS SITE:\n" + brief + "\n\n" + task;
      } catch { return task; }
    })() }],
    maxTokens: 16384,
  });

  if (!r.ok) {
    console.log(`  FAILED - ${r.error}`);
    if (r.need) console.log(`  needs: ${r.need.join(", ")}`);
    process.exit(1);
  }

  const extracted = extractArticle(r, directive.slug);
  if (!extracted) {
    console.log(`  FAILED - the response was neither JSON with an article nor markdown with frontmatter`);
    if (r.parseError) console.log(`  parse    : ${r.parseError}`);
    console.log(`  response began: ${String(r.text ?? "").slice(0, 300).replace(/\s+/g, " ")}`);
    process.exit(1);
  }

  const outSlug = String(extracted.slug ?? directive.slug).replace(/[^a-z0-9-]/g, "").slice(0, 80);
  let article = extracted.article;
/* Mechanical fields first: they have a defensible source and a wrong value fails the build. */
/* The title before anything else: a duplicate title fails the gate after the article is written. */
/*
 * TWO SHAPE RULES THE WRITER KEEPS BREAKING, FIXED MECHANICALLY.
 *
 * "AI summary 40-100 words" came back 104 three revisions in a row, and "comparison table present"
 * came back at zero rows: the directive carried five figures and the writer used them in prose only.
 * Both are facts about the file, not judgements about the article, and both are repairable here - the
 * retry loop was spending a call to be told the same thing again.
 */
function fitShape(src, figures) {
  let out = src;
  const notes = [];
  /* 1. the summary: the "## AI Summary" paragraph, cut inside 100 words at a sentence end */
  const sumRe = /(##\s*AI Summary\s*\n+)([\s\S]*?)(?=\n##\s)/;
  const sm = sumRe.exec(out);
  if (sm) {
    const paras = sm[2].split(/\n\s*\n/);
    const first = paras.find((x) => x.trim()) ?? "";
    const words = first.trim().split(/\s+/).filter(Boolean);
    if (words.length > 100) {
      const cut = words.slice(0, 100).join(" ").replace(/[,;:]$/, "");
      const sentence = cut.replace(/\s+[^.!?]*$/, "");
      const next = (sentence.split(/\s+/).length >= 60 ? sentence : cut).replace(/[.!?]$/, "") + ".";
      out = out.replace(first, next);
      notes.push("aiSummary " + words.length + " -> " + next.split(/\s+/).length + " words");
    }
  }
  /* 2. the comparison table: four rows from the figures already handed over */
  const rows = (out.match(/^\|.*\|\s*$/gm) ?? []).length;
  if (rows < 4 && Array.isArray(figures) && figures.length) {
    const usable = figures.slice(0, 4).map((f) => [String(f.label ?? f.what ?? "figure").replace(/\|/g, "/"), String(f.value ?? ""), String(f.unit ?? ""), String(f.period ?? "")]);
    const table = ["", "| Measure | Value | Unit | Period |", "| --- | --- | --- | --- |",
      ...usable.map((r) => "| " + r.join(" | ") + " |")].join("\n");
    out = out.trimEnd() + table + "\n";
    notes.push("comparison table: " + usable.length + " row(s) from the figures");
  }
  return { article: out, notes };
}
const fit = fitTitle(article);
{
  const shaped = fitShape(article, directive?.figures ?? directive?.sourced ?? []);
  if (shaped.notes.length) { article = shaped.article; for (const n of shaped.notes) console.log("  shape     : " + n); }
}
if (fit.problem) {
  console.log("  title     : refused - " + fit.problem);
  const reportPath = process.env.EXECUTOR_VIOLATIONS;
  if (reportPath) {
    try { writeFileSync(reportPath, JSON.stringify([fit.problem], null, 2)); } catch {}
  }
  process.exit(1);
}
article = fit.article;
if (fit.trimmed) console.log("  title     : trimmed to 60 columns");
const mechanical = fillMechanical(article, directive);
if (mechanical.filled.length) {
  article = mechanical.article;
  console.log("  filled    : " + mechanical.filled.join(", "));
}
  let violations = schemaViolations(article);

  console.log(`  provider  : ${r.provider} / ${r.model}`);
  console.log(`  shape     : ${extracted.shape}`);
  if (extracted.notes) console.log(`  notes     : ${String(extracted.notes).slice(0, 200)}`);
  console.log(`  tokens    : ${r.usage?.prompt_tokens ?? "?"} in, ${r.usage?.completion_tokens ?? "?"} out`);
  console.log(`  estimated : $${r.estimatedUsd ?? "?"}`);

  /*
   * Repair before refusing. A draft that is three characters over one limit is not a draft to discard;
   * it is a draft with a typo, and the fix costs a few hundred tokens instead of a full regeneration.
   */
  if (violations.length) {
    console.log("");
    console.log(`  schema    : ${violations.length} violation(s), asking the writer to repair the field(s)`);
    for (const v of violations) console.log(`      - ${v}`);
    const rep = await repairFrontmatter(article, violations);
    if (rep) {
      const after = schemaViolations(rep.article);
      if (!after.length) {
        article = rep.article;
        violations = [];
        console.log(`  repaired  : ${rep.repaired.join(", ")} - now within every limit`);
      } else {
        console.log(`  repair    : did not fix everything (${after.length} left), refusing the draft`);
        violations = after;
      }
    } else {
      console.log("  repair    : the writer did not return a usable fix, refusing the draft");
    }
  }

  if (violations.length) {
    console.log("");
    console.log(`  REFUSED - the draft would fail the content schema, which fails the whole build:`);
    for (const v of violations) console.log(`      - ${v}`);
    console.log("");
    console.log("  Nothing was written. The limits are in src/content.config.ts and they apply to every");
    console.log("  page, so a draft that breaks one takes the site down rather than the article.");
    /* The violations are structured so the orchestrator can pass them back as a revision order. */
    const reportPath = process.env.EXECUTOR_VIOLATIONS;
    if (reportPath) {
      writeFileSync(
        reportPath,
        JSON.stringify({ layers: { L5: { pass: false, issues: violations, summary: "the draft violates the content schema" } }, reasons: violations }, null, 2),
        "utf8",
      );
    }
    process.exit(4);
  }

  mkdirSync(join(ROOT, "data", "drafts"), { recursive: true });
  const outFile = join(ROOT, "data", "drafts", `${outSlug}.md`);

  /*
   * The number is assigned here, not taken from the draft.
   *
   * A number identifies a position in the sequence, so a new article is one past the highest that exists. On
   * 2026-10-17 a draft arrived carrying #24 and the collection already had one, which puts two pages in the
   * same slot - a defect that surfaces on a listing page weeks later and takes an afternoon to trace. The
   * writer still supplies the field because the prompt's specification names it; the value is replaced.
   */
  const assigned = nextArticleNumber();
  const previous = /^articleNumber:\s*(\d+)\s*$/m.exec(article)?.[1];
  const withNumber = /^articleNumber:\s*\d+\s*$/m.test(article)
    ? article.replace(/^articleNumber:\s*\d+\s*$/m, `articleNumber: ${assigned}`)
    : article.replace(/^---\r?\n/, `---\narticleNumber: ${assigned}\n`);
  if (previous && Number(previous) !== assigned) {
    console.log(`  number    : the draft said #${previous}, the collection needs #${assigned} - assigned #${assigned}`);
  }
  writeFileSync(outFile, withNumber, "utf8");

  const words = (article.split(/\n---\n/)[1] ?? "").split(/\s+/).filter(Boolean).length;
  console.log(`  written   : ${outFile.replace(/\\/g, "/").replace(ROOT.replace(/\\/g, "/") + "/", "")}`);
  console.log(`  words     : ${words}`);
  console.log("");
  console.log("  Next: node tools/cloud-qa.mjs --draft=" + outFile.replace(/\\/g, "/"));
}

const IS_MAIN = process.argv[1] ? process.argv[1].replace(/\\/g, "/").endsWith("cloud-executor.mjs") : false;
process.on("unhandledRejection", (e) => { console.error("UNHANDLED: " + (e?.stack ?? e)); process.exit(1); });
process.on("uncaughtException", (e) => { console.error("UNCAUGHT: " + (e?.stack ?? e)); process.exit(1); });
if (IS_MAIN) await main();


/*
 * THE MISTAKES GO INTO THE INSTRUCTIONS, NOT ONLY INTO THE APPENDIX.
 *
 * data/pitfalls.txt used to arrive with the recent lessons, after the directive, which is where a model
 * reads last and skims. The operator asked for it in the instruction body: a rule that says "this
 * publication has already shipped these mistakes" belongs next to the rules about what may not be written.
 */
/*
 * WHY THIS IS A FUNCTION AND NOT A CONST.
 *
 * The prompt templates at the top of main() interpolate it. A `const` declared further down is not
 * hoisted, so the first run after it was added died with "Cannot access 'PITFALLS' before initialization"
 * and the day produced nothing - the third time this exact ordering mistake has cost a run. A function
 * declaration is hoisted, so position no longer matters and the mistake cannot be repeated.
 */
function pitfallRules() {
/*
 * The instructions say what may be written; this says what has already gone wrong, in the language the
 * draft is written in. data/pitfalls.txt keeps the Chinese record for the operator; the writer gets the
 * same lessons as rules it can check its own draft against, because a model reads a list of rules and
 * skims a list of incidents.
 */
/* The site's own rules, shared with the reviewer rather than re-spelled here. */
const lessons = [
/* The library-level promise, stated where the writer can see it. It was in no prompt before. */
"THE LIBRARY RULE: an article that states a number must carry that number's five-part record, and an article with no sourced figure must declare itself an explainer. One sourced figure is enough to be a cost article - five is the shape of a full one, never a floor. A draft with numbers and no records fails at the gate, and a draft with neither numbers nor a declaration fails too.",
  "No number may rest on a baseline the figures do not contain. If the current rate or market price is not in the directive, write the formula and stop; do not assume a value, and do not compute a delta from one. An \"assumed\" label does not make the number sourced.",
  "Do not name a document, an article number, an instrument number or a process (e.g. \"Article 29\", \"a filing-based regime\") unless that exact string appears in the material given to you.",
  "Do not attribute motive or history to a measure. State what was decided and from when.",
  "Never present non-compliance as a lever. Under-declaration, mis-classification and shipment splitting are offences; if the arithmetic invites one, state the legal requirement and the penalty exposure.",
  "When a rate is a range, pair endpoints with endpoints. Do not subtract a low endpoint from a high one and call it a comparison.",
  "The confidence section and the body must agree. If a figure is unconfirmed in one place, it is unconfirmed everywhere.",
  "Do not write a second article about an event this publication already covered, even under different wording.",
  "reviewBy is six months from today, unquoted. It is a constant of this publication, not a judgement.",
  "Do not use every number in the directive just because it is there; use the ones the argument needs.",
];
return "\nMISTAKES THIS PUBLICATION HAS ALREADY SHIPPED - every one reached a live page:\n" +
  lessons.map((l) => "  - " + l).join("\n") + "\n";
}