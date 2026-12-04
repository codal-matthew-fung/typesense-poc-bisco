// Builds the "Searches" list for quick search.
//
// There is no search history yet, so we make suggestions from the catalogue:
// short phrases taken from product names, plus category names. Each phrase
// gets a "count" (how many products use it) so popular phrases rank first.
//
// Run after import.js:  node suggestions.js
import { ts } from "./typesense-client.js";

// Words that make a phrase look broken if it starts or ends with them
const STOP = new Set(["a", "an", "and", "the", "of", "for", "with", "in", "on", "to", "or"]);

// "All-Bond Universal® Kit w/BAC" -> ["all-bond", "universal", "kit", "with", "bac"]
function words(text) {
  return String(text)
    .toLowerCase()
    .replace(/[™®©]/g, " ")
    .replace(/\bw\//g, "with ")
    .replace(/[^a-z0-9\-\/ ]+/g, " ")
    .split(/\s+/)
    .map(w => w.replace(/^[-/]+|[-/]+$/g, ""))
    .filter(Boolean);
}

const isGoodWord = w => !STOP.has(w) && !/^\d+$/.test(w) && w.length > 1;

// phrase -> the product ids that contain it, and the regions those products may be shown in.
// A suggestion is only offered where at least one product behind it can be shown, so autocomplete
// never reveals the name of a product that is hidden in the visitor's region.
const phrases = new Map();
const add = (phrase, product) => {
  if (!phrases.has(phrase)) phrases.set(phrase, { ids: new Set(), regions: new Set() });
  const entry = phrases.get(phrase);
  entry.ids.add(product.id);
  for (const r of product.regions || ["ALL"]) entry.regions.add(r);
};

// Pull the products we already loaded into Typesense
const exported = await ts.collections("products").documents().export();
const products = exported.split("\n").filter(Boolean).map(line => JSON.parse(line));

for (const p of products) {
  // 1, 2 and 3 word phrases from the product name.
  // Punctuation like "&", "," or " - " ends a phrase, so
  // "Mixing & Root Canal Tips" never becomes "mixing root".
  for (const part of p.name.split(/[&+,()[\]:;]| - /)) {
    const w = words(part);
    for (let start = 0; start < w.length; start++) {
      for (let len = 1; len <= 3 && start + len <= w.length; len++) {
        const chunk = w.slice(start, start + len);
        if (chunk.every(isGoodWord)) add(chunk.join(" "), p);
      }
    }
  }
  // Whole category names, skipping the sandbox's housekeeping categories
  for (const c of p.categories || []) {
    if (/test|shop all|merchandising/i.test(c)) continue;
    add(words(c).join(" "), p);
  }
}

const docs = [...phrases].map(([q, { ids, regions }]) => ({
  id: q.replace(/[^a-z0-9]+/g, "_"),
  q,
  count: ids.size,
  word_count: q.split(" ").length,
  regions: regions.has("ALL") ? ["ALL"] : [...regions], // ALL, or the union of the products' regions
}));

try { await ts.collections("search_suggestions").delete(); } catch {}
await ts.collections().create({
  name: "search_suggestions",
  fields: [
    { name: "q", type: "string" },
    { name: "count", type: "int32" },
    { name: "word_count", type: "int32" },
    { name: "regions", type: "string[]", facet: true }, // same values as products.regions
  ],
  default_sorting_field: "count",
  // so "dual" and "syringe" both find "dual-syringe"
  token_separators: ["-", "/"],
});
const result = await ts.collections("search_suggestions").documents().import(docs, { action: "upsert" });
console.log(`Imported ${docs.length} suggestions`, result.filter(r => !r.success));
