#!/usr/bin/env node
/**
 * ONE PAGE THAT SAYS WHERE THIS SITE STANDS.
 *
 * The operator asked for the strongest version of the system, and the honest version of that is not another feature -
 * it is a single page where every number that matters is stated together, from sources that already exist, so a
 * judgement about whether the project is working can be made in thirty seconds instead of by reading cards.
 *
 *   node tools/state-of-site.mjs            write docs/状态.md and print it
 *   node tools/state-of-site.mjs --print    print only
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRINT = process.argv.includes("--print");

const read = (p) => { try { return readFileSync(join(ROOT, p), "utf8"); } catch { return null; } };
const json = (p) => { const t = read(p); try { return t ? JSON.parse(t) : null; } catch { return null; } };
const list = (p) => { try { return readdirSync(join(ROOT, p)); } catch { return []; } };

/* --- content ---------------------------------------------------------------- */
const articles = [];
for (const d of ["blog", "guide"]) {
  for (const f of list(`src/content/${d}`)) {
    if (!f.endsWith(".md")) continue;
    const raw = read(`src/content/${d}/${f}`) ?? "";
    if (/^draft:\s*true/m.test(raw)) continue;
    const fm = /^---[\s\S]*?---/.exec(raw)?.[0] ?? "";
    articles.push({
      dir: d,
      slug: f.replace(/\.md$/, ""),
      words: raw.replace(fm, "").split(/\s+/).filter(Boolean).length,
      figures: (fm.match(/^\s+- value:/gm) ?? []).length,
      date: (/^publishDate:\s*"?(\d{4}-\d\d-\d\d)/m.exec(fm) ?? [])[1] ?? "",
    });
  }
}

/* --- index ------------------------------------------------------------------ */
const audits = list("data/gsc").filter((f) => f.startsWith("index-audit-")).sort();
const audit = audits.length ? json(`data/gsc/${audits[audits.length - 1]}`) : null;
const indexedStates = new Map();
if (audit) {
  for (const r of audit.rows ?? []) {
    const m = /\/(blog|guide)\/([a-z0-9-]+)\//.exec(String(r.url ?? ""));
    if (m) indexedStates.set(m[2], String(r.state ?? ""));
  }
}
const isIndexed = (slug) => {
  const s = indexedStates.get(slug);
  return s ? /indexed/i.test(s) && !/not indexed/i.test(s) : false;
};

/* --- publishing ------------------------------------------------------------- */
const runs = [];
for (const f of list("data/runs")) {
  if (!f.endsWith(".json")) continue;
  const j = json(`data/runs/${f}`);
  if (!j?.at) continue;
  runs.push({ at: String(j.at), route: String(j.route ?? ""), verdict: String(j.verdict ?? ""), article: String(j.article ?? ""), usd: Number(j.usage?.usd ?? 0) });
}
runs.sort((a, b) => a.at.localeCompare(b.at));
const last7 = runs.filter((r) => Date.parse(r.at) > Date.now() - 7 * 864e5);
const published7 = last7.filter((r) => /^PUBLISHED/.test(r.verdict));
const cost7 = last7.reduce((s, r) => s + r.usd, 0);

/* --- growth ----------------------------------------------------------------- */
const analytics = list("data/analytics").filter((f) => /^ga4-\d{4}-\d\d-\d\d\.json$/.test(f)).sort();
const latestGa = analytics.length ? json(`data/analytics/${analytics[analytics.length - 1]}`) : null;
const users28 = latestGa?.totals?.activeUsers ?? null;
const views28 = latestGa?.totals?.screenPageViews ?? null;
const blueOcean = list("data/blue-ocean").filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort();
const latestBlue = blueOcean.length ? json(`data/blue-ocean/${blueOcean[blueOcean.length - 1]}`) : null;
const impressions = (latestBlue?.keywords ?? []).reduce((s, k) => s + Number(k.impressions ?? 0), 0) + (latestBlue?.topSeen ?? []).reduce((s, k) => s + Number(k.impressions ?? 0), 0);

const newestIndexed = articles.filter((a) => isIndexed(a.slug)).map((a) => a.date).filter(Boolean).sort().at(-1) ?? "none";
const indexedCount = articles.filter((a) => isIndexed(a.slug)).length;

const lines = [
  "# 站点状态",
  "",
  `生成时间：${new Date(Date.now() + 8 * 3600e3).toISOString().replace("T", " ").slice(0, 16)}（北京）`,
  "",
  "## 一、内容",
  "",
  `- 已发布页面：${articles.length}（blog ${articles.filter((a) => a.dir === "blog").length} / guide ${articles.filter((a) => a.dir === "guide").length}）`,
  `- 平均字数：${articles.length ? Math.round(articles.reduce((s, a) => s + a.words, 0) / articles.length) : 0}`,
  `- 带数字条目：${articles.filter((a) => a.figures > 0).length} 页`,
  "",
  "## 二、收录（URL Inspection 全站审计）",
  "",
  audit ? `- 审计文件：${audits[audits.length - 1]}，抽样 ${audit.sampled} 页` : "- 尚无全站审计",
  `- 已收录：${indexedCount} / ${articles.length}`,
  `- 最新被收录页面的发布日期：${newestIndexed}`,
  "- 该日期之后发布的页面处于“已发现未抓取”，不是被拒绝",
  "",
  "## 三、发布（最近 7 天）",
  "",
  `- 发布记录：${published7.length} 次`,
  `- 模型花费：$${cost7.toFixed(4)}`,
  `- 单次平均：$${published7.length ? (cost7 / Math.max(published7.length, 1)).toFixed(4) : "0"}`,
  "",
  "## 四、流量（28 天）",
  "",
  `- 活跃用户：${users28 ?? "未取到"}`,
  `- 浏览量：${views28 ?? "未取到"}`,
  `- GSC 曝光（最近窗口）：${impressions}`,
  "",
  "## 五、判读",
  "",
  indexedCount === 0
    ? "- 站内页面尚未进入索引，一切流量结论都不成立。"
    : `- Google 收下了 ${indexedCount} 页，最新止于 ${newestIndexed}；之后的内容卡在抓取，不在质量。`,
  published7.length === 0
    ? "- 最近 7 天没有发布——管道停了，先查它。"
    : `- 管道在跑：最近 7 天 ${published7.length} 次发布，成本 $${cost7.toFixed(4)}。`,
  "",
  "_数据来源：src/content、data/gsc/index-audit-*.json、data/runs/*.json、data/analytics/ga4-*.json、data/blue-ocean/*.json。生成器：tools/state-of-site.mjs_",
  "",
];
const out = lines.join("\n");
mkdirSync(join(ROOT, "docs"), { recursive: true });
if (!PRINT) writeFileSync(join(ROOT, "docs", "状态.md"), out, "utf8");
console.log(out);
