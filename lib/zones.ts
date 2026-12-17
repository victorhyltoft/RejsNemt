import { inPolygon } from "./geo";

/**
 * DOT's fare zones (public/data/zones.geojson, from scripts/build-zones.ts) and which of them a trip
 * passes through and costs.
 *
 * How DOT prices a journey (dinoffentligetransport.dk, "the zone system"):
 * - Single and app tickets of 2–8 zones use rings around the start zone: a 2-zone ticket covers the start
 *   zone and its neighbours, a 3-zone ticket one ring further, and so on. The price is set by the farthest
 *   ring the route reaches, including zones it only passes through. Never fewer than 2 zones.
 * - Rejsekort charges the ring distance between check-in and check-out, wherever the route goes in between.
 * Estimates only: a stop right on a zone border can count as either zone ("border stops"), handled here by
 * ignoring the first and last stretch of each ride.
 */

type Ring = [number, number][];
export type ZonesJson = { type: "FeatureCollection"; features: any[] };
type Zone = { z: string; nb: string[]; parts: Ring[][]; box: [number, number, number, number] };
export type ZoneIndex = { list: Zone[]; byZ: Map<string, Zone> };

export function zoneIndex(fc: ZonesJson): ZoneIndex {
  const list: Zone[] = [];
  for (const f of fc.features) {
    const g = f.geometry;
    if (!g || g.type === "Point") continue;
    const parts: Ring[][] = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    const box: Zone["box"] = [180, 90, -180, -90];
    for (const p of parts) for (const [x, y] of p[0]) {
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
    }
    list.push({ z: String(f.properties.z), nb: f.properties.nb || [], parts, box });
  }
  return { list, byZ: new Map(list.map((z) => [z.z, z])) };
}

const inside = (zn: Zone, lon: number, lat: number) =>
  lon >= zn.box[0] && lon <= zn.box[2] && lat >= zn.box[1] && lat <= zn.box[3] && zn.parts.some((p) => inPolygon(lon, lat, p));

/** The zone a point lies in; `hint` (the last zone found) is tried first. */
export function zoneAt(ix: ZoneIndex, lon: number, lat: number, hint?: string | null): string | null {
  const h = hint ? ix.byZ.get(hint) : undefined;
  if (h && inside(h, lon, lat)) return h.z;
  return ix.list.find((zn) => inside(zn, lon, lat))?.z ?? null;
}

/** Rings from `from`: 0 for the zone itself, 1 for its neighbours, and so on. */
export function ringsFrom(ix: ZoneIndex, from: string, extra: [string, string][] = []): Map<string, number> {
  const nb = new Map<string, Set<string>>();
  const link = (a: string, b: string) => { if (!nb.has(a)) nb.set(a, new Set(ix.byZ.get(a)?.nb)); nb.get(a)!.add(b); };
  for (const [a, b] of extra) { link(a, b); link(b, a); }
  const d = new Map([[from, 0]]);
  const q = [from];
  for (let i = 0; i < q.length; i++) {
    const x = q[i];
    for (const y of nb.get(x) ?? ix.byZ.get(x)?.nb ?? []) if (!d.has(y)) { d.set(y, d.get(x)! + 1); q.push(y); }
  }
  return d;
}

export interface TripZones {
  /** Every zone the rides pass through, in the order first reached. */
  zones: string[];
  start: string;
  end: string;
  /** Price of a single or app ticket, in zones. */
  ticket: number;
  /** Price on Rejsekort (check-in zone to check-out zone), in zones. */
  rejsekort: number;
}

const TRIM_M = 150;
const STEP_M = 100;
const M_PER_DEG = 111_320;

/** Points every STEP_M metres along a [lon, lat] line, leaving out TRIM_M at both ends (all of it if shorter). */
function samples(line: Ring): Ring {
  if (line.length < 2) return line;
  const k = Math.cos((line[0][1] * Math.PI) / 180);
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot((line[i][0] - line[i - 1][0]) * k, line[i][1] - line[i - 1][1]) * M_PER_DEG);
  const total = cum[cum.length - 1];
  const at = (m: number): [number, number] => {
    let i = 1;
    while (i < cum.length - 1 && cum[i] < m) i++;
    const u = cum[i] > cum[i - 1] ? (m - cum[i - 1]) / (cum[i] - cum[i - 1]) : 0;
    return [line[i - 1][0] + u * (line[i][0] - line[i - 1][0]), line[i - 1][1] + u * (line[i][1] - line[i - 1][1])];
  };
  if (total <= 2 * TRIM_M) return [at(total / 2)];
  const out: Ring = [];
  for (let m = TRIM_M; m < total - TRIM_M; m += STEP_M) out.push(at(m));
  out.push(at(total - TRIM_M));
  return out;
}

/**
 * The zones a trip's rides pass through and what it costs. Walking is free, so only the rides count.
 * Null when the trip has no rides or starts or ends outside DOT's zones (e.g. Odense or Malmö).
 */
export function tripZones(ix: ZoneIndex, rides: { shape: Ring }[]): TripZones | null {
  const seq: string[] = [];
  let first: string | null = null, last: string | null = null, hint: string | null = null;
  for (let n = 0; n < rides.length; n++) {
    const pts = samples(rides[n].shape);
    for (let i = 0; i < pts.length; i++) {
      const z = zoneAt(ix, pts[i][0], pts[i][1], hint);
      if (n === 0 && i === 0) first = z;
      if (n === rides.length - 1 && i === pts.length - 1) last = z;
      if (!z) continue; // over water between zones, or outside DOT's area
      hint = z;
      if (seq[seq.length - 1] !== z) seq.push(z);
    }
  }
  if (!first || !last || !seq.length) return null;
  // The route itself shows which zones connect across water (bridges, ferries), which the map can't.
  const hops = seq.slice(1).map((z, i) => [seq[i], z] as [string, string]);
  const rings = ringsFrom(ix, first, hops);
  const zones = [...new Set(seq)];
  const far = Math.max(...zones.map((z) => rings.get(z) ?? Infinity));
  const price = (r: number) => Math.max(2, r + 1);
  return {
    zones,
    start: first,
    end: last,
    ticket: Number.isFinite(far) ? price(far) : Math.max(2, zones.length),
    rejsekort: price(rings.get(last) ?? zones.length - 1),
  };
}
