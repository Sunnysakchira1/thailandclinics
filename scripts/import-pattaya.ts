/**
 * Import curated Pattaya clinics (dental / physio / cosmetic) → Turso.
 * Reads data/pattaya_<cat>_raw.json (scripts/fetch-pattaya.ts).
 * Wellness uses import-wellness-pattaya.ts.
 *
 * Bar per category: OPERATIONAL · in Pattaya/Jomtien/Bang Lamung · category
 * signal matches · no junk (shops, spas, salons) · min reviews + rating.
 * Idempotent: dedup by place_id + slug.
 *
 * Usage: npx tsx --env-file=.env.local scripts/import-pattaya.ts <dental|physio|cosmetic> [--dry-run]
 */
import fs from "fs";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { eq } from "drizzle-orm";
import { cities, categories, clinics } from "../src/lib/db/schema";
import { extractEnglishName, generateSlug, deduplicateSlug } from "../src/lib/utils/slugify";

const key = process.argv[2];
const DRY = process.argv.includes("--dry-run");

type Bar = { slug: string; minReviews: number; minRating: number; signal: RegExp };
const BARS: Record<string, Bar> = {
  dental:   { slug: "dental-clinics", minReviews: 20, minRating: 4.4,
              signal: /dent|ทันต|orthodont|implant/i },
  physio:   { slug: "physiotherapy-clinics", minReviews: 5, minRating: 4.2,
              signal: /physio|physical therap|กายภาพ|rehabilit|ฟื้นฟู|sports (injury|medicine)|chiropract|office ?syndrome/i },
  cosmetic: { slug: "cosmetic-clinics", minReviews: 25, minRating: 4.3,
              signal: /aesthetic|cosmetic|plastic surg|skin|dermatolog|ผิว|ความงาม|ศัลยกรรม|laser|botox|filler|beauty clinic/i },
};
const bar = BARS[key];
if (!bar) { console.error("Usage: import-pattaya.ts <dental|physio|cosmetic> [--dry-run]"); process.exit(1); }

const IN_PATTAYA = /pattaya|jomtien|bang lamung|nong prue|na kluea|บางละมุง|พัทยา|จอมเทียน|หนองปรือ|นาเกลือ/i;
// Shops, spas, salons, massage, vets, pharmacies — never clinics.
const JUNK = /ร้านขาย|wholesal|ผู้ค้าส่ง|\bshop\b|\bstore\b|nail|ร้านทำเล็บ|\bspa\b|massage|นวด|hair salon|beauty salon|barber|veterinar|สัตว์|pharmacy|ร้านขายยา|optical|แว่น|gym|fitness|yoga|cannabis|กัญชา/i;

// Hand-curated after reviewing the dry runs (2026-12-11).
const EXCLUDE = new Set<string>([
  // physio: nursing homes, drug rehab, unnamed listing, neuro clinic
  "ChIJV-rVq7-VAjERTX6JVzPVzNA", "ChIJdXgZxvOVAjERXsIwzilW6lE", "ChIJxW_r3a6XAjERbshsTd6Ga5M",
  "ChIJV8lMEJKVAjERc8xiF0k5LZ8", "ChIJbSiAUhkfHTERZTFjW9sut_c", "ChIJvRm_jgO-AjERVWbDuo9WYSs",
  "ChIJt6oVMzG_AjERjCDgDiOiS70",
  // cosmetic: dental clinics (belong in dental), LASIK eye centre, no reliable English name
  "ChIJpRlvbf69AjERk6oa7t-2OFI", "ChIJu9I-7VW-AjERtsoeaiQmE2Q", "ChIJJ1BpPv2VAjERPPdtNWCnijk",
  "ChIJL_YLhAWWAjERdENl39Fu0IU", "ChIJk1PWnxKWAjERoZHs6SIbjYQ", "ChIJL_0N3iW_AjERrfeCESp4hSo",
  "ChIJQe4RZfYhxyQRgqr-7a1Q_mg",
]);
// Readable slugs where Thai transliteration or truncation made a mess. Set once, never change after indexing.
const SLUG_OVERRIDES: Record<string, string> = {
  "ChIJS0KEjCWVAjERzMUC9bLSAiE": "arunroj-dental-clinic",
  "ChIJt7jgmQWVAjERuh7aiP0_gJM": "arunroj-dental-clinic-raiwanasin",
  "ChIJ-Y3TphOVAjERAwmFo71L7nY": "arunroj-dental-clinic-chaiyaphruek",
  "ChIJOQbDFA-WAjERXNk6hFyhLKg": "dental-design-center-pattaya",
  "ChIJc5mwHP2VAjERnwYnMayzJHA": "dio-dental-clinic-pattaya",
  "ChIJ_cAsO_CVAjERkrlzb87FFgY": "gangnam-clinic-central-pattaya",
  "ChIJJVEAwAWWAjER03S2oaZ9j2g": "nitipon-clinic-central-festival-pattaya",
  "ChIJF2Wy4k6VAjERJN8Qa0FmL7A": "jirakorn-clinic-pattaya",
  "ChIJcSBPU_m_AjERP10K9nhYKFM": "siam-physiotherapy-clinic-north-pattaya",
  "ChIJSTxyJ2y-AjERNS06DQu71gE": "naklua-physiotherapy-clinic",
  "ChIJ5T3Yg9e_AjER9wt8S7P-IS4": "hcs-knee-clinic-north-pattaya",
  "ChIJh1A09cu_AjER689Yk0PrNsw": "charnx-clinic-pattaya",
};

const client = createClient({ url: process.env.TURSO_URL!, authToken: process.env.TURSO_AUTH_TOKEN! });
const db = drizzle(client, { schema: { cities, categories, clinics } });

const clean = (v: unknown): string | null => {
  if (v == null) return null;
  const s = String(v).trim();
  return s === "" || s.toLowerCase() === "none" ? null : s;
};
const jsonOrNull = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === "string") { try { JSON.parse(v); return v; } catch { return null; } }
  if (typeof v === "object") { try { return JSON.stringify(v); } catch { return null; } }
  return null;
};
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const normalizeHours = (v: unknown): string | null => {
  let obj: Record<string, unknown>;
  if (v == null) return null;
  if (typeof v === "string") { try { obj = JSON.parse(v); } catch { return null; } }
  else if (typeof v === "object") obj = v as Record<string, unknown>;
  else return null;
  const out: Record<string, string> = {};
  for (const day of DAYS) {
    const raw = obj[day];
    if (Array.isArray(raw)) out[day] = raw.filter(Boolean).join(", ") || "Closed";
    else if (typeof raw === "string" && raw.trim()) out[day] = raw.trim();
    else out[day] = "Closed";
  }
  return JSON.stringify(out);
};

async function main() {
  const raw: Record<string, unknown>[] = JSON.parse(fs.readFileSync(`data/pattaya_${key}_raw.json`, "utf8"));
  console.log(`Loaded ${raw.length} raw places`);

  const catOf = (r: Record<string, unknown>) => `${clean(r.category) ?? ""} ${clean(r.subtypes) ?? ""} ${clean(r.type) ?? ""}`;
  const filtered = raw.filter((r) => {
    if (clean(r.business_status) !== "OPERATIONAL") return false;
    if (EXCLUDE.has(String(r.place_id))) return false;
    if (!IN_PATTAYA.test(`${clean(r.city) ?? ""} ${clean(r.address) ?? ""}`)) return false;
    if (JUNK.test(`${clean(r.name) ?? ""} ${clean(r.category) ?? ""}`)) return false;
    if (!bar.signal.test(`${catOf(r)} ${clean(r.name) ?? ""}`)) return false;
    const reviews = parseInt(String(r.reviews ?? 0), 10) || 0;
    const rating = parseFloat(String(r.rating ?? 0)) || 0;
    return reviews >= bar.minReviews && rating >= bar.minRating;
  });
  console.log(`Passed ${key} bar (rev>=${bar.minReviews}, rating>=${bar.minRating}): ${filtered.length}`);

  const [city] = await db.select().from(cities).where(eq(cities.slug, "pattaya"));
  const [cat] = await db.select().from(categories).where(eq(categories.slug, bar.slug));
  if (!city || !cat) { console.error(`Missing pattaya / ${bar.slug}`); process.exit(1); }

  const existing = await db.select({ slug: clinics.slug, placeId: clinics.googlePlaceId }).from(clinics);
  const usedSlugs = new Set(existing.map((r) => r.slug));
  const usedPlaceIds = new Set(existing.map((r) => r.placeId).filter(Boolean) as string[]);

  const wr = (R: number, v: number) => (v * R + 100 * 4.6) / (v + 100);
  filtered.sort((a, b) =>
    wr(parseFloat(String(b.rating)) || 0, parseInt(String(b.reviews), 10) || 0) -
    wr(parseFloat(String(a.rating)) || 0, parseInt(String(a.reviews), 10) || 0));

  const toInsert: (typeof clinics.$inferInsert)[] = [];
  let skipDupe = 0;
  for (const row of filtered) {
    const placeId = clean(row.place_id);
    if (placeId && usedPlaceIds.has(placeId)) { skipDupe++; continue; }
    const rawName = clean(row.name) ?? "";
    const nameEn = extractEnglishName(rawName);
    const slug = deduplicateSlug((placeId && SLUG_OVERRIDES[placeId]) || generateSlug(rawName, nameEn, placeId ?? rawName), usedSlugs, "pattaya");
    usedSlugs.add(slug);
    if (placeId) usedPlaceIds.add(placeId);
    toInsert.push({
      name: rawName, slug, cityId: city.id, categoryId: cat.id, nameEn,
      nameTh: /[฀-๿]/.test(rawName) ? rawName : null,
      district: clean(row.city), address: clean(row.address), postalCode: clean(row.postal_code),
      lat: parseFloat(String(row.latitude ?? 0)), lng: parseFloat(String(row.longitude ?? 0)),
      phone: clean(row.phone), website: clean(row.website), email: clean(row.email),
      googlePlaceId: placeId,
      googleRating: row.rating == null ? null : Math.round(parseFloat(String(row.rating)) * 10) / 10,
      googleReviewsCount: row.reviews == null ? null : parseInt(String(row.reviews), 10),
      openingHours: normalizeHours(row.working_hours), about: jsonOrNull(row.about), photoUrl: clean(row.photo),
      englishSpeaking: false, nearBts: false, nearMrt: false, openWeekends: false, verified: false, featured: false,
    });
  }

  console.log(`Ready to insert: ${toInsert.length} | skipped (dupe): ${skipDupe}`);
  if (DRY) {
    toInsert.forEach((c) => console.log(`  ${(c.googleRating + "★").padEnd(6)} ${String(c.googleReviewsCount).padEnd(5)} ${c.slug}`));
    console.log("(dry run)"); return;
  }
  for (let i = 0; i < toInsert.length; i += 50) await db.insert(clinics).values(toInsert.slice(i, i + 50)).onConflictDoNothing();
  const cnt = await client.execute({ sql: "SELECT COUNT(*) FROM clinics WHERE city_id = ?", args: [city.id] });
  await db.update(cities).set({ clinicCount: Number(cnt.rows[0][0]) }).where(eq(cities.id, city.id));
  console.log(`✓ inserted ${toInsert.length}; Pattaya clinics now: ${cnt.rows[0][0]}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
