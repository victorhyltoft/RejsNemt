import fs from "node:fs";
import path from "node:path";
import polylabel from "polylabel";
import { simplify } from "../lib/geo";

/**
 * Fetches DOT's fare zones east of Storebælt from Movia's public ArcGIS layer and writes
 * public/data/zones.geojson for the map's zone view: one (Multi)Polygon per zone carrying its number,
 * name and a colour index that differs from every neighbour's, plus one label point per zone. Zones whose
 * validity dates (existsfrom/existsupto, yyyymmdd) don't cover today are left out.
 *
 *   tsx scripts/build-zones.ts               # download and rebuild
 *   tsx scripts/build-zones.ts --if-missing  # only when the file is missing or older than 30 days
 *   tsx scripts/build-zones.ts --file x.geojson
 *
 * A failed download only warns, so the app still builds: the map then says the zones are missing.
 */

const OUT = path.join(process.cwd(), "public", "data", "zones.geojson");
const DEFAULT_URL =
  "https://geoservices.moviatrafik.dk/arcgis/rest/services/Hosted/Takstzoner/FeatureServer/0/query" +
  "?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson";
const MAX_AGE_DAYS = 30;
/** Douglas–Peucker tolerance in degrees (~5–9 m), the same as the rail lines on the map. */
const TOLERANCE = 0.00008;
/** Zones sharing vertices in at least this many ~40 m cells are neighbours. */
const MIN_SHARED_CELLS = 2;
const COLORS = 5;

type Ring = [number, number][];
type Poly = Ring[];
type Feature = { type: "Feature"; properties: Record<string, unknown>; geometry: { type: string; coordinates: any } | null };

const args = process.argv.slice(2);
const argVal = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};

async function download(url: string): Promise<Feature[]> {
  const out: Feature[] = [];
  // ArcGIS caps one answer at its maxRecordCount and says so; page on with resultOffset.
  for (let page = 0; page < 50; page++) {
    const u = out.length ? `${url}&resultOffset=${out.length}` : url;
    console.log(`Downloading ${u}`);
    const res = await fetch(u);
    if (!res.ok) throw new Error(`Download failed: ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`ArcGIS error: ${JSON.stringify(j.error)}`);
    const feats = (j.features || []) as Feature[];
    out.push(...feats);
    if (!feats.length || !(j.exceededTransferLimit || j.properties?.exceededTransferLimit)) break;
  }
  return out;
}

/** The zone number, whichever name the layer gives the field (Movia's is "businesske"). */
function zoneOf(p: Record<string, unknown>): string {
  for (const k of ["businesske", "businesskey", "zone", "zoneid", "zone_id", "zonenr", "shortname"]) {
    const hit = Object.keys(p).find((x) => x.toLowerCase() === k);
    const v = hit ? String(p[hit] ?? "").trim() : "";
    if (v) return v.replace(/^0+(?=\d)/, "");
  }
  return "";
}

/** Whether today lies within the feature's validity dates, when it has them. */
function current(p: Record<string, unknown>, today: number) {
  const from = Number(p.existsfrom), upto = Number(p.existsupto);
  return !(from > 19000000 && today < from) && !(upto > 19000000 && today > upto);
}

const polysOf = (g: Feature["geometry"]): Poly[] => (!g ? [] : g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : []);

function ringArea(r: Ring) {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
  return Math.abs(a / 2);
}

function simplifyPoly(p: Poly): Poly | null {
  const rings = p
    .map((r) => simplify(r.map(([x, y]) => [x, y] as [number, number]), TOLERANCE).map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)] as [number, number]))
    .filter((r) => r.length >= 4);
  return rings.length && rings[0].length >= 4 ? rings : null;
}

/** Inside the zone's largest part and as far from its edges as possible, measured in metres rather than degrees. */
function labelPoint(parts: Poly[]): [number, number] {
  const big = parts.reduce((a, b) => (ringArea(b[0]) > ringArea(a[0]) ? b : a));
  const k = Math.cos((big[0][0][1] * Math.PI) / 180);
  const p = polylabel(big.map((r) => r.map(([x, y]) => [x * k, y])), 0.0003);
  return [+(p[0] / k).toFixed(5), +p[1].toFixed(5)];
}

/** Neighbours share boundary vertices, so bucket every vertex into a small grid cell and count shared cells. */
function neighbours(zones: { z: string; parts: Poly[] }[]) {
  const cells = new Map<string, Set<number>>();
  zones.forEach((zn, i) => {
    for (const p of zn.parts) for (const r of p) for (const [x, y] of r) {
      const key = `${Math.round(y / 0.0004)}:${Math.round(x / 0.0007)}`;
      let s = cells.get(key);
      if (!s) { s = new Set(); cells.set(key, s); }
      s.add(i);
    }
  });
  const shared = new Map<string, number>();
  for (const s of cells.values()) {
    if (s.size < 2) continue;
    const a = [...s];
    for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) {
      const k = a[i] < a[j] ? `${a[i]}:${a[j]}` : `${a[j]}:${a[i]}`;
      shared.set(k, (shared.get(k) || 0) + 1);
    }
  }
  const adj = zones.map(() => new Set<number>());
  for (const [k, n] of shared) {
    if (n < MIN_SHARED_CELLS) continue;
    const [a, b] = k.split(":").map(Number);
    adj[a].add(b);
    adj[b].add(a);
  }
  return adj;
}

/** Greedy colouring, busiest zones first, so no two neighbours get the same tint. */
function colour(adj: Set<number>[]) {
  const c = new Array<number>(adj.length).fill(-1);
  const order = adj.map((_, i) => i).sort((a, b) => adj[b].size - adj[a].size);
  for (const i of order) {
    const used = new Set([...adj[i]].map((j) => c[j]));
    let k = 0;
    while (used.has(k)) k++;
    c[i] = k % COLORS;
  }
  return c;
}

async function main() {
  if (args.includes("--if-missing") && fs.existsSync(OUT)) {
    const age = (Date.now() - fs.statSync(OUT).mtimeMs) / 864e5;
    if (age < MAX_AGE_DAYS || process.env.ZONES_SKIP === "1") {
      console.log(`Zones are ${age.toFixed(1)} days old, keeping them.`);
      return;
    }
  }
  const file = argVal("--file");
  const source = file ? path.basename(file) : process.env.ZONES_URL || DEFAULT_URL;
  let raw: Feature[];
  try {
    raw = file ? JSON.parse(fs.readFileSync(file, "utf8")).features : await download(source);
  } catch (e) {
    console.warn(`warning: could not get the fare zones (${(e as Error).message}). ${fs.existsSync(OUT) ? "Keeping the old file." : "The map's zone view will be unavailable."}`);
    return;
  }

  const byZone = new Map<string, { z: string; n: string; s: string; parts: Poly[] }>();
  const today = +new Date().toISOString().slice(0, 10).replace(/-/g, "");
  let skipped = 0, expired = 0;
  for (const f of raw) {
    if (!current(f.properties || {}, today)) { expired++; continue; }
    const z = zoneOf(f.properties || {});
    const parts = polysOf(f.geometry);
    if (!z || !parts.length) { skipped++; continue; }
    let zn = byZone.get(z);
    if (!zn) {
      const n = String(f.properties?.name ?? "").trim();
      zn = { z, n, s: String(f.properties?.shortname ?? "").trim() || n, parts: [] };
      byZone.set(z, zn);
    }
    zn.parts.push(...parts);
  }
  if (skipped) console.warn(`warning: skipped ${skipped} features without a zone number or polygon`);
  if (expired) console.log(`left out ${expired} zones that are not valid today`);
  if (!byZone.size) {
    console.warn(`warning: the zone layer returned no usable zones. ${fs.existsSync(OUT) ? "Keeping the old file." : "The map's zone view will be unavailable."}`);
    return;
  }

  const zones = [...byZone.values()].sort((a, b) => a.z.localeCompare(b.z, "da", { numeric: true }));
  const colors = colour(neighbours(zones));
  const areas: Feature[] = [];
  const labels: Feature[] = [];
  zones.forEach((zn, i) => {
    const parts = zn.parts.map(simplifyPoly).filter((p): p is Poly => !!p);
    if (!parts.length) return;
    const props = { z: zn.z, n: zn.n, s: zn.s };
    areas.push({ type: "Feature", properties: { ...props, c: colors[i] }, geometry: parts.length === 1 ? { type: "Polygon", coordinates: parts[0] } : { type: "MultiPolygon", coordinates: parts } });
    labels.push({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: labelPoint(parts) } });
  });

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ type: "FeatureCollection", source, generatedAt: new Date().toISOString(), features: [...areas, ...labels] }));
  console.log(`Wrote ${areas.length} fare zones (${(fs.statSync(OUT).size / 1e6).toFixed(2)} MB), ${Math.max(...colors) + 1} tints`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
