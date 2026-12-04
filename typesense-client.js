// Which Typesense the POC scripts talk to.
//
// With TYPESENSE_HOST (and the rest) in .env: the Typesense Cloud cluster, the one the theme searches.
// Without them: the local Docker container from docker-compose.yml.
// TYPESENSE_API_KEY is the cluster's admin key. It stays in .env and never goes in the theme;
// the theme has its own search-only key (Bisco-BC: assets/js/theme/global/typesense-shared.js).
import "dotenv/config";
import Typesense from "typesense";

const env = process.env;
const cloud = Boolean(env.TYPESENSE_HOST);

const node = cloud
  ? { host: env.TYPESENSE_HOST, port: Number(env.TYPESENSE_PORT || 443), protocol: env.TYPESENSE_PROTOCOL || "https" }
  : { host: "localhost", port: 8108, protocol: "http" };

export const ts = new Typesense.Client({
  nodes: [node],
  apiKey: cloud ? env.TYPESENSE_API_KEY : "localdevkey",
  connectionTimeoutSeconds: 30, // bulk imports over the internet take longer than to localhost
});

console.log(`Typesense: ${node.protocol}://${node.host}${cloud ? " (cloud)" : " (local Docker)"}`);

// Category pins (merchandising.js) live in this curation set, which the products collection links to.
// Curation sets arrived in Typesense 30; the cloud cluster runs 30.2, the local Docker image 27.1.
export const PINS_SET = "product-pins";

// Make sure the pins set exists. Returns false on servers older than v30, which don't have curation sets.
export async function ensurePinsSet() {
  try {
    await ts.curationSets(PINS_SET).retrieve();
    return true;
  } catch {
    try {
      await ts.curationSets(PINS_SET).upsert({ items: [] });
      return true;
    } catch {
      return false;
    }
  }
}
