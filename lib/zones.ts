import { inPolygon } from "./geo";

/**
 * DOT's fare zones (public/data/zones.geojson, from scripts/build-zones.ts) and which of them a trip
 * passes through and costs.
 *
 * How DOT prices a journey (dinoffentligetransport.dk/saadan-rejser-du/zonesystemet):
 * - Single and app tickets of 2–8 zones use rings around the start zone: a 2-zone ticket covers the start
 *   zone and its neighbours, a 3-zone ticket one ring further, and so on. The price is set by the farthest
 *   ring the route reaches, including zones it only passes through. Never fewer than 2 zones. A station on
 *   a zone border starts in all its zones.
 * - Rejsekort charges the ring distance between check-in and check-out, wherever the route goes in between.
 *   Taken here as the nearer of the stop's own zone and the zone the ride arrives in, which differ only at
 *   a border stop.
 *
 * Which zones a ride runs in:
 * - Ordinary buses change zone at a stop, whose sign shows the zone the bus drives into from there. So the
 *   ride runs in the zones of the stops it leaves, but not that of the stop you get off at: a border stop can
 *   be reached without a ticket for the next zone. These come from the stops' official numbers (`zones` on
 *   each stop), not the map, where a bus on a border road strays across it (192 from Lyngby St. "entered"
 *   zone 51 by the station, though all its stops are in 41, 31 and 30).
 * - Trains, metro, letbane and R-, S- and E-buses can change zone between stops, so their zones come from
 *   the map: what the route passes through, ignoring the first and last stretch, so that a station on a
 *   border doesn't count the zone on the far side.
 * A ride whose stops have no official numbers is read from the map too. Estimates only.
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

/** Rings from `from`: 0 for the zone itself (every one of them, given several), 1 for its neighbours, and so on. */
export function ringsFrom(ix: ZoneIndex, from: string | string[], extra: [string, string][] = []): Map<string, number> {
  const nb = new Map<string, Set<string>>();
  const link = (a: string, b: string) => { if (!nb.has(a)) nb.set(a, new Set(ix.byZ.get(a)?.nb)); nb.get(a)!.add(b); };
  for (const [a, b] of extra) { link(a, b); link(b, a); }
  const q = typeof from === "string" ? [from] : [...new Set(from)];
  const d = new Map(q.map((z) => [z, 0]));
  for (let i = 0; i < q.length; i++) {
    const x = q[i];
    for (const y of nb.get(x) ?? ix.byZ.get(x)?.nb ?? []) if (!d.has(y)) { d.set(y, d.get(x)! + 1); q.push(y); }
  }
  return d;
}

export interface TripZones {
  /** Every zone the rides pass through, in the order first reached. */
  zones: string[];
  /** Start zones: one, or two or more for a station on a zone border. */
  start: string[];
  /** Where the trip ends: as `start`. */
  end: string[];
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

/** A ride as the planner returns it (TransitLeg); without route or stop zones it is read from the map. */
export type Ride = { shape: Ring; route?: { mode: string; short: string }; stops?: { name?: string; zones?: string[] }[] };

/** Ordinary buses change zone at stops. R-, S- and E-buses, like trains, can change between them. */
const changesAtStops = (r: Ride) => r.route?.mode === "bus" && !/[RSE]$/.test(r.route.short);
/** Rejseplanen's timing points ("Via - Nybrovej"): passed without stopping, so no sign and no zone. */
const isVia = (name?: string) => /^Via - /.test(name ?? "");

/**
 * The zones a trip's rides pass through and what it costs. Walking is free, so only the rides count.
 * Null when the trip has no rides or starts or ends outside DOT's zones (e.g. Odense or Malmö).
 */
export function tripZones(ix: ZoneIndex, rides: Ride[]): TripZones | null {
  const seq: string[] = [];
  const add = (z: string) => seq[seq.length - 1] !== z && seq.push(z);
  let start: string[] = [], end: string[] = [], hint: string | null = null;
  for (let n = 0; n < rides.length; n++) {
    const r = rides[n];
    // Official numbers the map knows (rings need the zone's neighbours), per stop from boarding to alighting.
    const stops = r.stops ?? [];
    const off = stops.map((s) => (s.zones ?? []).filter((z) => ix.byZ.has(z)));
    const map = samples(r.shape).map(([lon, lat]) => {
      const z = zoneAt(ix, lon, lat, hint);
      if (z) hint = z;
      return z; // null over water between zones, or outside DOT's area
    });
    // The zones of the stops the bus leaves from; the last of them is the zone it arrives in.
    const left = off.slice(0, -1).filter((_, i) => !isVia(stops[i].name));
    let arriving: string[];
    if (changesAtStops(r) && left.length && left.every((zs) => zs.length)) {
      left.forEach((zs) => zs.forEach(add));
      arriving = left[left.length - 1];
    } else {
      map.forEach((z) => z && add(z));
      arriving = map[map.length - 1] ? [map[map.length - 1]!] : [];
    }
    if (n === 0) start = off[0]?.length ? off[0] : map[0] ? [map[0]] : [];
    // Getting off at a border stop doesn't need the zone beyond it, so the trip ends in either.
    if (n === rides.length - 1) end = [...new Set([...(off[off.length - 1] ?? []), ...arriving])];
  }
  if (!start.length || !end.length || !seq.length) return null;
  // The route itself shows which zones connect across water (bridges, ferries), which the map can't.
  const hops = seq.slice(1).map((z, i) => [seq[i], z] as [string, string]);
  const rings = ringsFrom(ix, start, hops);
  const zones = [...new Set(seq)];
  const far = Math.max(...zones.map((z) => rings.get(z) ?? Infinity));
  const to = Math.min(...end.map((z) => rings.get(z) ?? Infinity));
  const price = (r: number) => Math.max(2, r + 1);
  return {
    zones,
    start,
    end,
    ticket: Number.isFinite(far) ? price(far) : Math.max(2, zones.length),
    rejsekort: price(Number.isFinite(to) ? to : zones.length - 1),
  };
}
