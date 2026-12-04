// Syncs Bisco's content from BigCommerce into Typesense so shoppers can search it.
//
// Content types (the "type" field in Typesense):
//   article    blog posts, including Ask the Experts Q&As   (API scope: Content, read-only)
//   page       web pages                                    (API scope: Content, read-only)
//   document   instructions, SDS sheets, brochures (PDFs)   (API scope: Products, read-only)
//   faq        brand FAQs                                   (API scope: Products, read-only)
// Documents and FAQs are stored on each brand as metafields (namespace "brand_data").
//
// "Sync" means: add new items, update changed ones, remove deleted ones.
// This is the full load (first run, or a rebuild). Day-to-day changes will
// arrive through BigCommerce webhooks instead.
//   node sync-content.js              run once
//   node sync-content.js --reset      delete the collection and start fresh
import "dotenv/config";
import { ts } from "./typesense-client.js";

const BC = `https://api.bigcommerce.com/stores/${process.env.BC_STORE_HASH}`;
const BC_HEADERS = { "X-Auth-Token": process.env.BC_ACCESS_TOKEN, Accept: "application/json" };

const SCHEMA = {
  name: "content",
  fields: [
    { name: "type", type: "string", facet: true },                     // article | page | document | faq
    { name: "subtype", type: "string", facet: true, optional: true },  // instructions | sds | brochure | video | podcast
    { name: "title", type: "string" },
    { name: "summary", type: "string", optional: true },
    { name: "body", type: "string", optional: true },
    { name: "tags", type: "string[]", facet: true, optional: true },
    { name: "brand", type: "string", facet: true, optional: true },
    { name: "language", type: "string", facet: true, optional: true },
    { name: "url", type: "string", index: false, optional: true },
    { name: "date", type: "int64", optional: true },
    { name: "archived", type: "bool" },
    { name: "regions", type: "string[]", facet: true }, // ALL, or any of US, EU, ASIA, ROW (same as products.regions)
    { name: "synced_at", type: "int64" }, // when this sync last saw the item; used to find deleted items
  ],
  token_separators: ["-", "/"], // same as products and search_suggestions
};

// ---------------------------------------------------------------------------
// BigCommerce helpers
// ---------------------------------------------------------------------------
class MissingScopeError extends Error {}

// ---------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------
// Pages and blog posts are limited to regions the same way products are. The content team sets it
// without code by adding "region:us" (or "region:us,asia") to a page's search keywords or a post's
// tags, like "noindex". No region tag means everywhere. The region:* tag is hidden from the item's tags.
const REGIONS = ["US", "EU", "ASIA", "ROW"];
const ALL_EXCEPT = r => REGIONS.filter(x => x !== r);
// Until the tags are set in BigCommerce, these come from the Geotargetly redirect list
// (bisco-page-redirects.md). A region:* tag on the item wins over this list.
const REGION_FALLBACK = {
  "/promotions/": ["US"],
  "/about-bisco/bisco-direct-to-you-promise/": ["US"],
  "/government-non-profit-clinics/": ["US"],
  "/university/": ["US"],
  "/large-group-practices-dso/": ["US"],
  "/shipping-policy/": ["US"],
  "/blog/theracem-ca-whiteboard-discover-our-selfadhesive-resin-cement/": ALL_EXCEPT("US"),
};
// Returns { regions, tags }. Fails closed: a region tag with no valid region hides the item everywhere.
function regionsFor(url, tags) {
  const marked = tags.filter(t => /^region:/i.test(t));
  const rest = tags.filter(t => !/^region:/i.test(t));
  if (!marked.length) {
    const key = String(url || "").toLowerCase().replace(/\/?$/, "/");
    return { regions: REGION_FALLBACK[key] || ["ALL"], tags: rest };
  }
  const tokens = marked.flatMap(t => t.slice(7).split(/[\s,;|+]+/)).map(t => t.trim().toUpperCase()).filter(Boolean);
  const valid = [...new Set(tokens.filter(t => REGIONS.includes(t)))];
  if (valid.length < tokens.length) console.log(`WARNING: ${url} has an unknown region in "${marked.join(", ")}"`);
  return { regions: valid.length ? valid : ["NONE"], tags: rest };
}

async function bcGet(path) {
  const res = await fetch(`${BC}${path}`, { headers: BC_HEADERS });
  if (res.status === 403) throw new MissingScopeError(path);
  if (res.status === 204) return null; // v2 returns "No Content" past the last page
  if (!res.ok) throw new Error(`BigCommerce ${res.status} for ${path}`);
  return res.json();
}

// v3 endpoints report how many pages there are
async function getV3All(path) {
  const sep = path.includes("?") ? "&" : "?";
  let page = 1, out = [];
  while (true) {
    const json = await bcGet(`${path}${sep}limit=250&page=${page}`);
    out = out.concat(json.data);
    if (page >= json.meta.pagination.total_pages) return out;
    page++;
  }
}

// v2 endpoints (blog posts) just stop returning items
async function getV2All(path) {
  let page = 1, out = [];
  while (true) {
    const items = await bcGet(`${path}?limit=250&page=${page}`);
    if (!items || !items.length) return out;
    out = out.concat(items);
    if (items.length < 250) return out;
    page++;
  }
}

// "<p>Hello&nbsp;<b>world</b></p>" -> "Hello world"
const ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', ndash: "-", mdash: "-", hellip: "..." };
function toText(html, maxLength = 8000) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

// v2 dates come back as a string or as { date: "..." }
function toTimestamp(value) {
  const ms = Date.parse(value && typeof value === "object" ? value.date : value);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

// ---------------------------------------------------------------------------
// Sources: each one turns BigCommerce data into Typesense documents
// ---------------------------------------------------------------------------
// Blog tags are typed by hand, so "#Adhesion", "adhesion" and "Adhesion" all appear.
// Strip the "#" and keep one of each, ignoring case.
function cleanTags(tags) {
  const seen = new Map();
  for (const tag of tags || []) {
    const clean = String(tag).replace(/^#/, "").trim();
    if (clean && !seen.has(clean.toLowerCase())) seen.set(clean.toLowerCase(), clean);
  }
  return [...seen.values()];
}

async function fetchArticles() {
  const posts = await getV2All("/v2/blog/posts");
  return posts
    .filter(p => p.is_published)
    .map(p => {
      const tags = cleanTags(p.tags);
      const has = name => tags.some(t => t.toLowerCase() === name);
      const region = regionsFor(p.url, tags);
      return {
        id: `article-${p.id}`,
        type: "article",
        // Bisco tags posts by format: Read, Watch, Listen
        subtype: has("watch") || has("video") ? "video" : has("listen") || has("podcast") ? "podcast" : undefined,
        title: p.title,
        summary: toText(p.summary || p.meta_description, 300),
        body: toText(p.body),
        tags: region.tags,
        regions: region.regions,
        url: p.url,
        date: toTimestamp(p.published_date),
      };
    });
}

// Page Builder widgets keep their text inside settings full of colours, image
// names and IDs. Keep only the strings that read like real text.
function widgetText(value, out = new Set()) {
  if (typeof value === "string") {
    const text = toText(value, 4000);
    const looksLikeText =
      text.length >= 4 &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text) &&             // widget IDs
      !/\.(png|jpe?g|gif|svg|webp|pdf)$/i.test(text) &&        // file names
      !/^(https?:|\/|#|rgba?\()/i.test(text) &&                 // links and colours
      !/\{[^}]*:[^}]*\}|hbspt\.|=>|function\s*\(/.test(text) && // CSS and scripts
      !/^[A-Z_]+$/.test(text) &&                                 // constants like IMAGE_MANAGER
      (/\s/.test(text) || /^[A-Z]/.test(text));                  // a phrase, or a capitalised word
    if (looksLikeText) out.add(text);
  } else if (Array.isArray(value)) {
    value.forEach(v => widgetText(v, out));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach(v => widgetText(v, out));
  }
  return out;
}

// Pages that shouldn't be found by shoppers. Bisco's content team can hide any
// page without a code change by adding "noindex" to its search keywords in BigCommerce.
const INTERNAL_PAGES = ["/search/", "/unsubscribe/", "/homepage-messaging/", "/sandbox-privacy/"];
const hiddenFromSearch = page =>
  /\bnoindex\b/i.test(page.search_keywords || "") ||
  /\btest\b/i.test(`${page.name} ${page.url}`) ||
  INTERNAL_PAGES.includes(page.url);

async function fetchPages() {
  const pages = await getV3All("/v3/content/pages?include=body");
  const placements = await getV3All("/v3/content/placements");

  // Collect the widget text for each page (widgets point at their page via entity_id)
  const widgetTextByPage = new Map();
  for (const placement of placements) {
    if (!/^pages\/(page|custom\/page)/.test(placement.template_file)) continue;
    const id = String(placement.entity_id);
    if (!widgetTextByPage.has(id)) widgetTextByPage.set(id, new Set());
    widgetText(placement.widget && placement.widget.widget_configuration, widgetTextByPage.get(id));
  }

  // A page is public only if it and every parent above it are visible.
  // This drops the B2B Edition account pages, which sit under a hidden parent.
  const byId = new Map(pages.map(p => [p.id, p]));
  const isPublic = page => {
    for (let p = page; p; p = byId.get(p.parent_id)) if (!p.is_visible) return false;
    return true;
  };

  return pages
    .filter(p => ["page", "raw", "contact_form"].includes(p.type) && isPublic(p) && !hiddenFromSearch(p))
    .map(p => {
      const region = regionsFor(p.url, String(p.search_keywords || "").split(",").map(s => s.trim()).filter(Boolean));
      return {
      id: `page-${p.id}`,
      type: "page",
      title: p.name,
      summary: toText(p.meta_description, 300),
      body: [toText(p.body), ...(widgetTextByPage.get(String(p.id)) || [])].filter(Boolean).join(" ").slice(0, 15000),
      tags: region.tags,
      regions: region.regions,
      url: p.url,
      };
    });
}

// Documents and FAQs both live in brand metafields, so one fetch covers both
async function fetchBrandContent() {
  const brands = Object.fromEntries((await getV3All("/v3/catalog/brands")).map(b => [b.id, b]));
  const metafields = await getV3All("/v3/catalog/brands/metafields?namespace=brand_data");
  const docs = [];

  for (const field of metafields) {
    let items;
    try { items = JSON.parse(field.value); } catch { continue; }
    if (!Array.isArray(items)) continue;
    const brand = brands[field.resource_id];

    for (const item of items) {
      const id = `${field.resource_id}-${item.__id}`;
      if (field.key === "faq" && item.question) {
        docs.push({
          id: `faq-${id}`,
          type: "faq",
          title: item.question,
          body: toText(item.answer),
          brand: brand?.name,
          url: brand?.custom_url?.url,
        });
      } else if (["instructions", "sds", "brochure"].includes(field.key) && item.name && item.file_url) {
        // The theme's documents page skips items without a file, so we do too
        docs.push({
          id: `document-${field.key}-${id}`,
          type: "document",
          subtype: field.key,
          title: item.name.replaceAll("_", " "),
          brand: brand?.name,
          language: item.language || undefined,
          url: item.file_url.replace("https://bisco-inc-b2b.mybigcommerce.com", ""),
          archived: item.archived === true || item.archived === "true",
        });
      }
    }
  }
  return docs;
}

const SOURCES = [
  { label: "Blog posts", types: ["article"], fetch: fetchArticles, scope: "Content (read-only)" },
  { label: "Web pages", types: ["page"], fetch: fetchPages, scope: "Content (read-only)" },
  { label: "Brand documents + FAQs", types: ["document", "faq"], fetch: fetchBrandContent, scope: "Products (read-only)" },
];

// ---------------------------------------------------------------------------
// The sync itself
// ---------------------------------------------------------------------------
async function ensureCollection(reset) {
  if (reset) {
    try { await ts.collections("content").delete(); } catch {}
  }
  try {
    await ts.collections("content").retrieve();
  } catch {
    await ts.collections().create(SCHEMA);
  }
}

async function syncOnce() {
  const syncedAt = Date.now();
  console.log(`\nSync started ${new Date(syncedAt).toLocaleTimeString()}`);

  for (const source of SOURCES) {
    let docs;
    try {
      docs = await source.fetch();
    } catch (err) {
      // If we can't read a source, leave its existing items alone rather than deleting them
      const reason = err instanceof MissingScopeError
        ? `the API account needs the "${source.scope}" scope`
        : err.message;
      console.log(`  ${source.label.padEnd(24)} skipped: ${reason}`);
      continue;
    }

    // 1. Add or update everything we just fetched
    if (docs.length) {
      const stamped = docs.map(d => ({ archived: false, regions: ["ALL"], ...d, synced_at: syncedAt }));
      const results = await ts.collections("content").documents().import(stamped, { action: "upsert" });
      const failed = results.filter(r => !r.success);
      if (failed.length) console.log(`  ${source.label}: ${failed.length} failed`, failed.slice(0, 3));
    }

    // 2. Anything of this type we didn't see this time was deleted in BigCommerce
    let removed = 0;
    for (const type of source.types) {
      const res = await ts.collections("content").documents().delete({ filter_by: `type:=${type} && synced_at:<${syncedAt}` });
      removed += res.num_deleted || 0;
    }

    const byType = source.types.map(t => `${docs.filter(d => d.type === t).length} ${t}s`).join(", ");
    console.log(`  ${source.label.padEnd(24)} synced ${byType}${removed ? `, removed ${removed}` : ""}`);
  }

  const { num_documents } = await ts.collections("content").retrieve();
  console.log(`  Typesense "content" now holds ${num_documents} items`);
}

await ensureCollection(process.argv.includes("--reset"));
await syncOnce();
