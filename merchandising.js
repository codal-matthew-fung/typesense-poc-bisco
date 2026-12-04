// Pin products to the top of a category page (POC merchandising).
//
// The idea: a merchandiser says "on Direct Restorations, show TheraCal LC first".
// We save that in Typesense as a curation rule tagged category-<id>, one rule per category,
// kept in the "product-pins" curation set that the products collection is linked to.
// The category page sends that tag (curation_tags) when it's on its default order,
// so pinned products lead the page. If a shopper filters (e.g. by brand), a pinned
// product only stays if it matches. Choosing another sort (price, newest) ignores pins.
//
// Curation sets need Typesense 30 or later: the cloud cluster, not the local Docker 27.1.
//
//   node merchandising.js list
//   node merchandising.js pin <categoryId> <productId> [position]   position defaults to 1
//   node merchandising.js unpin <categoryId> <productId>
//   node merchandising.js clear <categoryId>
import { ts, PINS_SET, ensurePinsSet } from "./typesense-client.js";

const products = ts.collections("products");
const pins = ts.curationSets(PINS_SET);
const ruleId = categoryId => `category-${categoryId}-pins`;

async function getRule(categoryId) {
  try { return await pins.items(ruleId(categoryId)).retrieve(); } catch { return null; }
}

async function productName(id) {
  try { return (await products.documents(String(id)).retrieve()).name; } catch { return null; }
}

async function list() {
  const rules = (await pins.items().retrieve()).filter(rule => rule.id.endsWith("-pins"));
  if (!rules.length) return console.log("No pinned products.");
  for (const rule of rules) {
    console.log(`${rule.id} (tag ${rule.rule.tags.join(", ")})`);
    for (const inc of [...rule.includes].sort((a, b) => a.position - b.position)) {
      console.log(`  position ${inc.position}: ${inc.id} ${(await productName(inc.id)) || "(product not found)"}`);
    }
  }
}

async function save(categoryId, includes) {
  if (!includes.length) {
    await pins.items(ruleId(categoryId)).delete();
    return console.log(`No pins left on category ${categoryId}, rule removed.`);
  }
  await pins.items(ruleId(categoryId)).upsert({
    rule: { tags: [`category-${categoryId}`] },
    includes,
    filter_curated_hits: true, // pinned products still obey the shopper's filters
  });
}

async function pin(categoryId, productId, position = 1) {
  const product = await products.documents(String(productId)).retrieve().catch(() => null);
  if (!product) return console.log(`Product ${productId} isn't in Typesense.`);
  if (!product.category_ids.includes(Number(categoryId))) {
    console.log(`Note: ${product.name} isn't assigned to category ${categoryId}. It will only show there if the page includes its subcategory.`);
  }
  const rule = await getRule(categoryId);
  const includes = (rule ? rule.includes : []).filter(inc => inc.id !== String(productId));
  includes.push({ id: String(productId), position: Number(position) });
  await save(categoryId, includes);
  console.log(`Pinned ${product.name} to position ${position} on category ${categoryId}.`);
}

async function unpin(categoryId, productId) {
  const rule = await getRule(categoryId);
  if (!rule) return console.log(`Category ${categoryId} has no pins.`);
  await save(categoryId, rule.includes.filter(inc => inc.id !== String(productId)));
  console.log(`Unpinned ${productId} from category ${categoryId}.`);
}

async function clear(categoryId) {
  if (!(await getRule(categoryId))) return console.log(`Category ${categoryId} has no pins.`);
  await save(categoryId, []);
}

const [command, a, b, c] = process.argv.slice(2);
const commands = { list: () => list(), pin: () => pin(a, b, c), unpin: () => unpin(a, b), clear: () => clear(a) };
if (!commands[command] || (command !== "list" && !a) || ((command === "pin" || command === "unpin") && !b)) {
  console.log("Usage:\n  node merchandising.js list\n  node merchandising.js pin <categoryId> <productId> [position]\n  node merchandising.js unpin <categoryId> <productId>\n  node merchandising.js clear <categoryId>");
} else if (!(await ensurePinsSet())) {
  console.log("This Typesense has no curation sets (they need v30+). Point .env at the cloud cluster.");
} else {
  await commands[command]();
}
