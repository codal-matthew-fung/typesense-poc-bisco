// Makes the scoped search keys the theme uses, one per region.
//
// A scoped key is the theme's search-only key with a filter locked inside it. Whoever holds the
// key can search, but cannot remove the filter, so a US visitor's key can never return EU-only
// products, whatever the browser sends. They are made offline: no server or secret is needed at
// runtime. The parent key is the search-only key already in the theme (never the admin key).
//
//   node generate-region-keys.js [parent-search-key]   (defaults to TYPESENSE_REGION_PARENT_KEY in .env)
//
// Paste the output into REGION_KEYS in Bisco-BC/assets/js/theme/global/typesense-shared.js.
// Rotating the parent key invalidates all of these: run this again and redeploy the theme.
import Typesense from "typesense";

import "dotenv/config";
const parent = process.argv[2] || process.env.TYPESENSE_REGION_PARENT_KEY;
if (!parent) { console.error("Usage: node generate-region-keys.js [parent-search-key] (or set TYPESENSE_REGION_PARENT_KEY)"); process.exit(1); }

const client = new Typesense.Client({
  nodes: [{ host: process.env.TYPESENSE_HOST || "tbe02d51jy4wpgsxp-1.a1.typesense.net", port: 443, protocol: "https" }],
  apiKey: parent,
});

// Where a region is allowed to see: items for everyone (ALL) plus items for that region.
// UNKNOWN (country not detected) only sees items for everyone.
const FILTERS = {
  US: "regions:=[ALL,US]",
  EU: "regions:=[ALL,EU]",
  ASIA: "regions:=[ALL,ASIA]",
  ROW: "regions:=[ALL,ROW]",
  UNKNOWN: "regions:=[ALL]",
};

const keys = Object.fromEntries(
  Object.entries(FILTERS).map(([region, filter_by]) => [region, client.keys().generateScopedSearchKey(parent, { filter_by })])
);
console.log(JSON.stringify(keys, null, 2));
