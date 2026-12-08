#!/usr/bin/env node
/**
 * TELL SEARCH CONSOLE THE SITEMAP AGAIN.
 *
 * The site has 113 pages, a valid sitemap and 12 days of "Discovered - currently not indexed" in the URL
 * Inspection sample. One thing that costs nothing and is often the difference between "discovered" and
 * "crawled" is an explicit sitemap submission: Google re-reads the declared sitemap, and the last-modified dates
 * in it are the signal that the pages changed.
 *
 * The Sitemaps API is part of the same webmasters scope the other GSC tools already use, so this needs no new
 * credential - GSC_CREDENTIALS, or the base64 form the tools accept.
 *
 *   node tools/gsc-submit-sitemap.mjs
 *   node tools/gsc-submit-sitemap.mjs --dry-run
 *
 * Exit 0 when submitted or when no credential exists: a missing credential must not break a publishing run.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSign } from "node:crypto";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DRY = process.argv.includes("--dry-run");
const SITE = (process.env.GSC_SITE ?? "sc-domain:landedmath.com").trim();
const SITEMAP = (process.env.SITEMAP_URL ?? "https://www.landedmath.com/sitemap-index.xml").trim();

const b64url = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function serviceAccount() {
  const raw = (process.env.GSC_CREDENTIALS ?? process.env.GSC_CREDENTIALS_BASE64 ?? "").trim();
  if (!raw) return null;
  try {
    return raw.startsWith("{") ? JSON.parse(raw) : JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

const creds = serviceAccount();
if (!creds?.client_email) {
  console.log("SITEMAP SUBMIT\n" + "=".repeat(70));
  console.log("  no GSC credentials in this environment - nothing submitted");
  process.exit(0);
}

const now = Math.floor(Date.now() / 1000);
const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
const claim = b64url(JSON.stringify({
  iss: creds.client_email,
  scope: "https://www.googleapis.com/auth/webmasters",
  aud: "https://oauth2.googleapis.com/token",
  iat: now,
  exp: now + 3600,
}));
const signer = createSign("RSA-SHA256");
signer.update(`${header}.${claim}`);
const assertion = `${header}.${claim}.${b64url(signer.sign(creds.private_key))}`;

const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  signal: AbortSignal.timeout(30000),
});
const token = await tokenRes.json();
if (!token.access_token) {
  console.log("SITEMAP SUBMIT\n" + "=".repeat(70));
  console.log("  token exchange failed: " + (token.error ?? tokenRes.status));
  process.exit(0);
}

const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE)}/sitemaps/${encodeURIComponent(SITEMAP)}`;
console.log("SITEMAP SUBMIT\n" + "=".repeat(70));
console.log(`  site   : ${SITE}`);
console.log(`  sitemap: ${SITEMAP}`);
if (DRY) {
  console.log("  dry run: nothing sent");
  process.exit(0);
}
const res = await fetch(endpoint, {
  method: "PUT",
  headers: { authorization: "Bearer " + token.access_token },
  signal: AbortSignal.timeout(30000),
});
console.log(`  response: HTTP ${res.status}`);
if (!res.ok) {
  const body = await res.text();
  console.log("  " + body.slice(0, 200));
  process.exit(1);
}
console.log("  RESULT: sitemap submitted");
