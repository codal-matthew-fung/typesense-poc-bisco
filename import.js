import "dotenv/config";
import { ts, PINS_SET, ensurePinsSet } from "./typesense-client.js";

const HASH = process.env.BC_STORE_HASH;
const TOKEN = process.env.BC_ACCESS_TOKEN;
const BC = `https://api.bigcommerce.com/stores/${HASH}/v3/catalog`;

// Fetch every page of a BigCommerce list
async function getAll(path) {
  let page = 1, out = [];
  while (true) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${BC}${path}${sep}limit=250&page=${page}`, {
      headers: { "X-Auth-Token": TOKEN, Accept: "application/json" },
    });
    const json = await res.json();
    out = out.concat(json.data);
    if (page >= json.meta.pagination.total_pages) break;
    page++;
  }
  return out;
}

// Look up names for brand and category IDs
const brands = Object.fromEntries((await getAll("/brands")).map(b => [b.id, b.name]));
const cats = Object.fromEntries((await getAll("/categories")).map(c => [c.id, c.name]));
const products = await getAll("/products?include=images,custom_fields&is_visible=true");

// The image BigCommerce shows on cards is the one marked as the thumbnail, not always the first
const thumbnail = p => (p.images || []).find(i => i.is_thumbnail) || p.images?.[0];
// Custom fields the theme's cards use: product_badge ("Best Seller", "New") and short_description
const customField = (p, name) => (p.custom_fields || []).find(f => f.name === name)?.value;

// Product metafields, all products in one request (same Products read-only scope as above).
// Bisco keeps PDP content in the product_data namespace: benefits, awards, in_the_box, promo_msg, stock_status.
const metafields = {}; // product id -> { "namespace/key": value }
for (const m of await getAll("/products/metafields")) {
  (metafields[m.resource_id] ??= {})[`${m.namespace}/${m.key}`] = m.value;
}
const metafield = (p, key) => metafields[p.id]?.[key];
// benefits and awards are JSON lists of objects, e.g. [{ "name": "Low Film Thickness", "description": "..." }]
const metafieldList = (p, key) => {
  try { const list = JSON.parse(metafield(p, key) || "[]"); return Array.isArray(list) ? list : []; } catch { return []; }
};
console.log(`Metafields: ${Object.keys(metafields).length} products have product metafields`);

// Units sold per product in the last RECENT_DAYS, for the dynamic "Best Selling" order.
// Needs the API account's Orders (read-only) scope; without it every product gets 0 and
// the order falls back to all-time sales. In production Patchworks would keep this number
// up to date from BigCommerce's order webhooks instead of re-reading orders.
const RECENT_DAYS = 90;
async function recentSales() {
  const since = new Date(Date.now() - RECENT_DAYS * 864e5).toUTCString();
  const sold = {};
  const V2 = `https://api.bigcommerce.com/stores/${HASH}/v2`;
  const headers = { "X-Auth-Token": TOKEN, Accept: "application/json" };
  for (let page = 1; page <= 4; page++) { // POC: up to 1,000 recent orders
    const res = await fetch(`${V2}/orders?limit=250&page=${page}&min_date_created=${encodeURIComponent(since)}`, { headers });
    if (res.status === 403) { console.log("No Orders scope: Best Selling uses all-time sales only"); return sold; }
    if (res.status === 204) break;
    const orders = await res.json();
    // Skip incomplete (0), refunded (4), cancelled (5) and declined (6) orders
    for (const order of orders.filter(o => ![0, 4, 5, 6].includes(o.status_id))) {
      const lines = await (await fetch(`${V2}/orders/${order.id}/products?limit=250`, { headers })).json();
      for (const line of lines) sold[line.product_id] = (sold[line.product_id] || 0) + line.quantity;
    }
    if (orders.length < 250) break;
  }
  console.log(`Recent sales: ${Object.keys(sold).length} products sold in the last ${RECENT_DAYS} days`);
  return sold;
}
const recentSold = await recentSales();

// "<p>Great&nbsp;<b>bond</b></p>" -> "Great bond"
const toText = (html, max = 2000) => String(html || "")
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#?\w+;/g, " ")
  .replace(/\s+/g, " ").trim().slice(0, max);

// Regions a product may be shown in, from the "regions" custom field (set by set-regions.js, or
// by hand in the admin): comma separated, e.g. "US,ASIA". No field means available everywhere.
// Fails closed: a field with no valid region (a typo such as "NA") hides the product everywhere
// rather than showing it where it may be restricted for legal reasons.
const REGIONS = ["US", "EU", "ASIA", "ROW"];
const regionsDoc = p => {
  const raw = (p.custom_fields || []).find(f => f.name.toLowerCase() === "regions")?.value;
  if (raw === undefined || !String(raw).trim()) return ["ALL"];
  const tokens = String(raw).split(/[,;]/).map(t => t.trim().toUpperCase()).filter(Boolean);
  const valid = [...new Set(tokens.filter(t => REGIONS.includes(t)))];
  const unknown = tokens.filter(t => !REGIONS.includes(t));
  if (unknown.length) console.log(`WARNING: ${p.custom_url?.url} has unknown region(s) ${unknown.join(", ")} in "${raw}"${valid.length ? "" : ". Hidden everywhere until fixed."}`);
  return valid.length ? valid : ["NONE"];
};

// Only send a field when it has something in it (empty lists and strings are left out)
const present = (field, value) => (Array.isArray(value) ? value.length : value) ? { [field]: value } : {};

// The searchable metafields. Which of them a search looks in, and how much each counts,
// is set in the product_search preset on the cluster, not here.
const metafieldDoc = p => {
  const benefits = metafieldList(p, "product_data/benefits");
  return {
    ...present("benefits", benefits.map(b => toText(b.name, 200)).filter(Boolean)),          // "Low Film Thickness"
    ...present("benefit_details", benefits.map(b => toText(b.description, 500)).filter(Boolean).join(" ")),
    ...present("awards", metafieldList(p, "product_data/awards").map(a => toText(a.award_name, 200)).filter(Boolean)),
    ...present("in_the_box", toText(metafield(p, "product_data/in_the_box"), 1000)),      // "1 Bottle All-Bond Universal (4ml) Instructions"
    ...present("promo_msg", toText(metafield(p, "product_data/promo_msg"), 300)),         // shown, not searched
    ...present("stock_status", toText(metafield(p, "product_data/stock_status") || metafield(p, "ct_metafields/stock_status"), 50)), // "Pre-Order"
  };
};

// Turn each product into a Typesense document
const docs = products.map(p => ({
  id: String(p.id),
  name: p.name,
  sku: p.sku || "",
  brand: brands[p.brand_id] || "",
  brand_id: p.brand_id || 0,
  categories: (p.categories || []).map(id => cats[id]).filter(Boolean),
  category_ids: p.categories || [],          // category pages filter on these
  description: toText(p.description),
  price: p.price,
  calculated_price: p.calculated_price ?? p.price,
  // Only send sale/retail prices that mean something
  ...(p.sale_price > 0 ? { sale_price: p.sale_price } : {}),
  ...(p.retail_price > 0 ? { retail_price: p.retail_price } : {}),
  total_sold: p.total_sold || 0,              // all-time sales (BigCommerce keeps this)
  recent_sold: recentSold[p.id] || 0,         // sales in the last 90 days: "top products"
  is_featured: Boolean(p.is_featured),        // merchandising: featured first
  sort_order: p.sort_order || 0,              // the order set in BigCommerce admin
  inventory_level: p.inventory_level || 0,
  availability: p.availability || "available",
  date_created: Math.floor(Date.parse(p.date_created) / 1000) || 0, // "newest" sort
  reviews_count: p.reviews_count || 0,
  rating: p.reviews_count ? p.reviews_rating_sum / p.reviews_count : 0, // "by review" sort
  ...(customField(p, "product_badge") ? { badge: customField(p, "product_badge") } : {}),
  ...(customField(p, "short_description") ? { short_description: customField(p, "short_description") } : {}),
  regions: regionsDoc(p),                     // geo limits: searches filter on regions:=[ALL,<visitor region>]
  discontinued: customField(p, "discontinued") === "true", // the theme's product page uses the same field
  image: thumbnail(p)?.url_thumbnail || "",
  url: p.custom_url?.url || "",
  ...metafieldDoc(p),
}));

// Make the collection fresh, then load the documents.
// Category pins live outside the collection (in a curation set), so they survive the rebuild;
// the new collection only needs linking to them again (Typesense 30+, skipped on older servers).
const pinsReady = await ensurePinsSet();
try { await ts.collections("products").delete(); } catch {}
await ts.collections().create({
  ...(pinsReady ? { curation_sets: [PINS_SET] } : {}),
  name: "products",
  fields: [
    { name: "name", type: "string", sort: true }, // sort: true allows A to Z
    { name: "sku", type: "string" },
    { name: "brand", type: "string", facet: true },
    { name: "brand_id", type: "int32", facet: true },
    { name: "categories", type: "string[]", facet: true },
    { name: "category_ids", type: "int32[]", facet: true },
    { name: "description", type: "string", optional: true },
    { name: "price", type: "float", facet: true },
    { name: "calculated_price", type: "float" },
    { name: "sale_price", type: "float", optional: true },
    { name: "retail_price", type: "float", optional: true },
    { name: "total_sold", type: "int32" },
    { name: "recent_sold", type: "int32" },
    { name: "is_featured", type: "bool", facet: true },
    { name: "sort_order", type: "int32" },
    { name: "inventory_level", type: "int32" },
    { name: "availability", type: "string", facet: true },
    { name: "date_created", type: "int64" },
    { name: "reviews_count", type: "int32" },
    { name: "rating", type: "float" },
    { name: "badge", type: "string", facet: true, optional: true },
    { name: "short_description", type: "string", optional: true, index: false },
    // From product metafields (see metafieldDoc above)
    { name: "benefits", type: "string[]", facet: true, optional: true },
    { name: "benefit_details", type: "string", optional: true },
    { name: "awards", type: "string[]", facet: true, optional: true },
    { name: "in_the_box", type: "string", optional: true },
    { name: "promo_msg", type: "string", optional: true, index: false },
    { name: "stock_status", type: "string", facet: true, optional: true },
    { name: "regions", type: "string[]", facet: true }, // ALL, or any of US, EU, ASIA, ROW
    { name: "discontinued", type: "bool", facet: true },
    { name: "image", type: "string", optional: true },
    { name: "url", type: "string", optional: true },
  ],
  // Split words on "-" and "/" so "dual s" finds "Dual-Syringe".
  // Matches the search_suggestions collection built by suggestions.js.
  token_separators: ["-", "/"],
});
const result = await ts.collections("products").documents().import(docs, { action: "upsert" });
console.log(`Imported ${docs.length} products`, result.filter(r => !r.success));
