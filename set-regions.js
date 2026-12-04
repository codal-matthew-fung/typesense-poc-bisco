import "dotenv/config";
import { readFileSync } from "node:fs";

// Sets regions in BigCommerce from the Geotargetly redirect list. Dry run by default:
// nothing is written without --apply.
//
//   node set-regions.js [path-to-redirects.md]                  show what would change
//   node set-regions.js [path-to-redirects.md] --apply          write everything
//   node set-regions.js [path-to-redirects.md] --apply --only /promotions/   write one URL only
//
// Products: the "regions" custom field, e.g. "US,ASIA". No field = available everywhere.
// Pages:    a "region:us" entry in the page's search keywords (other keywords are kept).
// Blog posts: a "region:us" entry in the post's tags (other tags are kept).
// Several regions in one tag are joined with + : region:EU+ASIA (search keywords and tags are
// comma separated, so a comma can't be used). sync-content.js reads these and hides the tag.
// Writing needs the API account's Products (modify) and Content (modify) scopes.

const APPLY = process.argv.includes("--apply");
const onlyAt = process.argv.indexOf("--only");
const norm = url => String(url || "").toLowerCase().replace(/\/?$/, "/");
const ONLY = onlyAt > -1 ? norm(process.argv[onlyAt + 1]) : null;
const FILE = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--only")[0]
  || `${process.env.HOME}/Downloads/bisco-page-redirects.md`;
const HASH = process.env.BC_STORE_HASH;
const headers = { "X-Auth-Token": process.env.BC_ACCESS_TOKEN, Accept: "application/json", "Content-Type": "application/json" };
const STORE = `https://api.bigcommerce.com/stores/${HASH}`;
const BC = `${STORE}/v3/catalog`;

// The regions visitors are grouped into. ROW = every country not in the other three.
const ALL_REGIONS = ["US", "EU", "ASIA", "ROW"];
const except = r => ALL_REGIONS.filter(x => x !== r);

// Each section of the redirect file says who may SEE the page (everyone else is redirected away)
const SECTIONS = [
  { match: /only to EU/i, allowed: ["EU"] },
  { match: /only to Asia/i, allowed: ["ASIA"] },
  { match: /only to US/i, allowed: ["US"] },
  { match: /except to US/i, allowed: except("US") },
  { match: /except to EU/i, allowed: except("EU") },
];

// slug -> allowed regions. A URL in several sections is redirected by each rule, so it is
// only visible to the regions every rule allows (the overlap).
const rules = new Map();
let current = null;
for (const line of readFileSync(FILE, "utf8").split("\n")) {
  if (line.startsWith("## ")) {
    current = SECTIONS.find(s => s.match.test(line));
    if (!current) console.log(`WARNING: section not recognised, skipped: ${line}`);
    continue;
  }
  const url = current && line.match(/^\|\s*\d+\s*\|\s*(\S+)\s*\|/)?.[1];
  if (!url) continue;
  const slug = norm(new URL(url).pathname);
  const prev = rules.get(slug);
  rules.set(slug, prev ? prev.filter(r => current.allowed.includes(r)) : [...current.allowed]);
}

// ---------------------------------------------------------------------------
// Read everything we might need to change
// ---------------------------------------------------------------------------
async function getJson(url) {
  const res = await fetch(url, { headers });
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`${res.status} ${url.replace(STORE, "")} ${(await res.text()).slice(0, 150)}`);
  return res.json();
}
async function allV3(path) {
  let out = [];
  for (let page = 1; ; page++) {
    const json = await getJson(`${STORE}${path}${path.includes("?") ? "&" : "?"}limit=250&page=${page}`);
    out = out.concat(json.data);
    if (page >= json.meta.pagination.total_pages) return out;
  }
}
async function allV2(path) {
  let out = [];
  for (let page = 1; ; page++) {
    const batch = await getJson(`${STORE}${path}?limit=250&page=${page}`);
    if (!batch?.length) return out;
    out = out.concat(batch);
    if (batch.length < 250) return out;
  }
}

const products = await allV3("/v3/catalog/products?include=custom_fields");
const pages = await allV3("/v3/content/pages");
const posts = await allV2("/v2/blog/posts");
const productBySlug = new Map(products.map(p => [norm(p.custom_url?.url), p]));
const pageBySlug = new Map(pages.map(p => [norm(p.url), p]));
const postBySlug = new Map(posts.map(p => [norm(p.url), p]));

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------
const REGION_TAG = /^region:/i;
const tagValue = regions => `region:${regions.join("+")}`;
const sameRegions = (tag, regions) => {
  const have = tag.slice(7).split(/[\s,;|+]+/).map(t => t.trim().toUpperCase()).filter(Boolean).sort().join();
  return have === [...regions].sort().join();
};

const plan = [];     // { kind, slug, regions, item, status, ... }
const missing = [];  // in the redirect file but not found as product, page or post
for (const [slug, regions] of rules) {
  if (ONLY && slug !== ONLY) continue;
  if (productBySlug.has(slug)) {
    const p = productBySlug.get(slug);
    const field = (p.custom_fields || []).find(f => f.name.toLowerCase() === "regions");
    const value = regions.join(",");
    plan.push({ kind: "product", slug, regions, item: p, field, value, was: field?.value, same: field?.value === value });
  } else if (pageBySlug.has(slug)) {
    const p = pageBySlug.get(slug);
    const words = String(p.search_keywords || "").split(",").map(s => s.trim()).filter(Boolean);
    const old = words.find(w => REGION_TAG.test(w));
    plan.push({ kind: "page", slug, regions, item: p, words, was: old, same: old ? sameRegions(old, regions) && words.filter(w => REGION_TAG.test(w)).length === 1 : false });
  } else if (postBySlug.has(slug)) {
    const p = postBySlug.get(slug);
    const tags = (p.tags || []).map(String);
    const old = tags.find(t => REGION_TAG.test(t));
    plan.push({ kind: "post", slug, regions, item: p, tags, was: old, same: old ? sameRegions(old, regions) && tags.filter(t => REGION_TAG.test(t)).length === 1 : false });
  } else {
    missing.push(slug);
  }
}

const shown = x => x.kind === "product" ? `regions=${x.value}` : tagValue(x.regions);
console.log(`\n${rules.size} unique URLs in the redirect file${ONLY ? ` (limited to ${ONLY})` : ""}: ` +
  ["product", "page", "post"].map(k => `${plan.filter(x => x.kind === k).length} ${k}s`).join(", ") + `, ${missing.length} not found in this store.\n`);
for (const x of plan) {
  const action = x.same ? "unchanged" : x.was ? "update   " : "add      ";
  console.log(`${action}  ${x.kind.padEnd(7)} ${x.slug.padEnd(60)} ${shown(x)}${x.was && !x.same ? `   (was "${x.was}")` : ""}`);
}
if (missing.length) console.log(`\nNot found in this store (products, pages or posts that don't exist here):\n  ${missing.join("\n  ")}`);

// Existing values the redirect file doesn't cover, so nothing is silently surprising
const planned = new Set(plan.filter(x => x.kind === "product").map(x => x.item.id));
for (const p of products) {
  const f = (p.custom_fields || []).find(f => f.name.toLowerCase() === "regions");
  if (f && !planned.has(p.id)) console.log(`\nNOTE: product ${p.custom_url?.url} already has regions="${f.value}" and is not in the redirect file. Left alone.`);
}

const todo = plan.filter(x => !x.same);
if (!APPLY) { console.log(`\nDry run. ${todo.length} change(s) pending. Add --apply to write them (add --only <url> to try one first).`); process.exit(0); }

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------
async function write(x) {
  if (x.kind === "product") {
    const url = x.field ? `${BC}/products/${x.item.id}/custom-fields/${x.field.id}` : `${BC}/products/${x.item.id}/custom-fields`;
    return fetch(url, { method: x.field ? "PUT" : "POST", headers, body: JSON.stringify({ name: x.field?.name || "regions", value: x.value }) });
  }
  if (x.kind === "page") {
    // keep every other keyword, replace any region tag
    const keywords = [...x.words.filter(w => !REGION_TAG.test(w)), tagValue(x.regions)].join(",");
    return fetch(`${STORE}/v3/content/pages/${x.item.id}`, { method: "PUT", headers, body: JSON.stringify({ name: x.item.name, type: x.item.type, search_keywords: keywords }) });
  }
  const tags = [...x.tags.filter(t => !REGION_TAG.test(t)), tagValue(x.regions)];
  return fetch(`${STORE}/v2/blog/posts/${x.item.id}`, { method: "PUT", headers, body: JSON.stringify({ tags }) });
}

const needs = { product: "Products (modify)", page: "Content (modify)", post: "Content (modify)" };
let ok = 0, failed = 0;
const blocked = new Set();
for (const x of todo) {
  if (blocked.has(needs[x.kind])) continue;
  const res = await write(x);
  if (res.ok) { ok++; console.log(`wrote     ${x.kind.padEnd(7)} ${x.slug}`); continue; }
  failed++;
  console.log(`FAILED    ${x.kind.padEnd(7)} ${x.slug}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  if (res.status === 403) { blocked.add(needs[x.kind]); console.log(`  The API account needs the ${needs[x.kind]} scope. Skipping other ${x.kind}s.`); }
}
console.log(`\nWrote ${ok}, failed ${failed}. Now run: node import.js && node suggestions.js && node sync-content.js`);
