/**
 * Research fetch for the Pattaya launch: Outscraper Maps Search, several query
 * variants per category, merged + deduped by place_id → data/pattaya_<cat>_raw.json.
 * Wellness has its own script (fetch-wellness-pattaya.ts).
 *
 * Usage: npx tsx --env-file=.env.local scripts/fetch-pattaya.ts <dental|physio|cosmetic>
 */
import fs from "fs";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const QUERIES: Record<string, string[]> = {
  dental: ["dental clinic Pattaya", "dentist Pattaya", "dental clinic Jomtien", "dental implants Pattaya", "dental hospital Pattaya"],
  physio: ["physiotherapy clinic Pattaya", "physical therapy Pattaya", "physiotherapy Jomtien", "rehabilitation clinic Pattaya", "sports injury clinic Pattaya"],
  cosmetic: ["aesthetic clinic Pattaya", "skin clinic Pattaya", "cosmetic surgery Pattaya", "botox filler clinic Pattaya", "laser clinic Jomtien"],
};

const cat = process.argv[2];
if (!cat || !QUERIES[cat]) { console.error("Usage: fetch-pattaya.ts <dental|physio|cosmetic>"); process.exit(1); }
const OUT = `data/pattaya_${cat}_raw.json`;

async function runQuery(apiKey: string, query: string): Promise<any[]> {
  const params = new URLSearchParams();
  params.append("query", query);
  params.set("limit", "200");
  params.set("language", "en");
  params.set("region", "TH");
  params.set("async", "true");
  const startRes = await fetch(`https://api.app.outscraper.com/maps/search-v3?${params}`, { headers: { "X-API-KEY": apiKey } });
  if (startRes.status !== 202 && !startRes.ok) { console.error(`  HTTP ${startRes.status}`); return []; }
  const start = (await startRes.json()) as { id?: string; results_location?: string };
  const loc = start.results_location;
  if (!loc) { console.error("  no results_location"); return []; }
  console.log(`  "${query}" → job ${start.id} polling…`);
  for (let attempt = 1; attempt <= 120; attempt++) {
    await sleep(5000);
    let r: Response;
    try { r = await fetch(loc, { headers: { "X-API-KEY": apiKey } }); } catch { continue; }
    if (!r.ok) continue;
    const j = (await r.json()) as { status?: string; data?: any[][] };
    if (j.status === "Success") { const data = (j.data ?? []).flat(); console.log(`  ✓ ${data.length} results`); return data; }
  }
  console.error("  timed out"); return [];
}

async function main() {
  const apiKey = process.env.OUTSCRAPER_API_KEY;
  if (!apiKey) { console.error("OUTSCRAPER_API_KEY not set"); process.exit(1); }
  const byPlaceId = new Map<string, any>();
  for (const q of QUERIES[cat]) {
    for (const row of await runQuery(apiKey, q)) if (row.place_id) byPlaceId.set(row.place_id, row);
    fs.writeFileSync(OUT, JSON.stringify([...byPlaceId.values()], null, 2)); // save as we go
  }
  console.log(`\n${byPlaceId.size} unique places → ${OUT}`);
}
main();
