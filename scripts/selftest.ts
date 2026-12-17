import { timetable } from "../lib/timetable";
import { plan } from "../lib/raptor";
import { departures, patternGeo, vehicles } from "../lib/schedule";
import { positionAt } from "../lib/vehicle-position";
import { localToMs, toLocal } from "../lib/time";
import { inPolygon } from "../lib/geo";
import { ringsFrom, tripZones, zoneIndex } from "../lib/zones";
import fs from "node:fs";
import type { NetworkJson } from "../lib/format";
import { fareFor } from "../lib/fares";

const tt = timetable();
// The sample feed says "Lyngby", the real one "Lyngby St.".
const st = (...names: string[]) => {
  for (const n of names) for (const v of [n, n + " St."]) { const i = tt.j.stations.name.indexOf(v); if (i >= 0) return i; }
  return -1;
};
let fail = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) fail++; };

const day = toLocal(Date.now() + 864e5).ymd;
const t8 = localToMs(day, 8 * 3600);
const r = plan(tt, { from: st("Lyngby"), to: st("Lufthavnen", "CPH Lufthavn", "Københavns Lufthavn"), timeMs: t8 });
check(r.length >= 3, `plan Lyngby→Lufthavnen returns ${r.length} options`);
check(r.every((i) => i.dep >= t8 - 60e3), "all options depart after requested time");
const ra = plan(tt, { from: st("Holte"), to: st("Kongens Nytorv"), timeMs: t8, arriveBy: true });
check(ra.length > 0 && ra.every((i) => i.arr <= t8) && t8 - ra[ra.length - 1].arr < 20 * 60e3, "arrive-by results arrive just before 08:00");
const d = departures(tt, st("Nørreport"), t8, 30);
check(d.length > 10 && d.every((x, i) => i === 0 || x.time >= d[i - 1].time), `departures sorted (${d.length})`);

// Hubs: the parts of one interchange are one station (only meaningful on the real feed).
const ly = tt.j.stations.name.indexOf("Lyngby St.");
if (ly >= 0) {
  check(!tt.j.stations.name.some((n) => /^Lyngby St\. \((Letbane|Jernbanepladsen)\)$/.test(n)), "Lyngby St. (Letbane)/(Jernbanepladsen) are merged into Lyngby St.");
  const modes = new Set(departures(tt, ly, t8, 120, 400).map((x) => x.route.mode));
  check(["stog", "letbane", "bus"].every((m) => modes.has(m as any)), `Lyngby St. departures include S-tog, Letbane and bus (${[...modes].join(", ")})`);
  const where = departures(tt, ly, t8, 120, 400).find((x) => x.route.mode === "bus")?.where;
  check(where === "Jernbanepladsen", `bus departures say where in the hub they leave from (${where})`);
  check(tt.j.stations.name.filter((n) => n.startsWith("Hovedgaden")).length > 1, "bus-only stops with similar names are not merged");
  const cph = new Set(departures(tt, st("CPH Lufthavn", "Københavns Lufthavn"), t8, 120, 400).map((x) => x.route.mode));
  check(cph.has("tog") && cph.has("metro"), `CPH Lufthavn joins the train station and the Metro (${[...cph].join(", ")})`);
  // Merging rail stations by distance (the feed renames them) must not swallow neighbours 330 m+ apart.
  const apart = ["Lyngby Centrum", "Lyngby Lokal St.", "Herlev Bymidte", "Vesterport St."].filter((n) => !tt.j.stations.name.includes(n));
  check(!apart.length, `nearby but separate rail stations stay apart (${apart.length ? `missing: ${apart.join(", ")}` : "Lyngby Centrum, Lyngby Lokal St., Herlev Bymidte, Vesterport St."})`);
}

const vs = vehicles(tt, [12.5, 55.64, 12.62, 55.72], t8);
check(vs.length > 20, `vehicles in central bbox at 08:00: ${vs.length}`);
let onRoute = 0, moved = 0;
for (const v of vs) {
  const g = patternGeo(tt, v.pattern);
  const a = positionAt(v, g, t8), b = positionAt(v, g, t8 + 30e3);
  if (!a || !b) continue;
  const near = g.coords.some(([x, y], i) => {
    if (i === 0) return false;
    const [x0, y0] = g.coords[i - 1], dx = x - x0, dy = y - y0, L = dx * dx + dy * dy || 1e-12;
    const u = Math.max(0, Math.min(1, ((a.lon - x0) * dx + (a.lat - y0) * dy) / L));
    return Math.hypot(a.lon - (x0 + u * dx), a.lat - (y0 + u * dy)) < 0.0005;
  });
  if (near) onRoute++;
  if (a.state === "moving" && (a.lon !== b.lon || a.lat !== b.lat)) moved++;
}
check(onRoute > 0.9 * vs.filter((v) => positionAt(v, patternGeo(tt, v.pattern), t8)).length, `vehicle positions lie on their routes (${onRoute})`);
check(moved > 5, `moving vehicles advance over 30 s (${moved})`);
const v0 = vs.find((v) => positionAt(v, patternGeo(tt, v.pattern), t8)?.state === "moving")!;
const g0 = patternGeo(tt, v0.pattern);
const p0 = positionAt(v0, g0, t8)!, pd = positionAt({ ...v0, rt: { delay: 180, live: true, at: Date.now(), source: "mock" } }, g0, t8)!;
check(p0.lon !== pd.lon || p0.lat !== pd.lat, "a 3-minute delay moves the vehicle back along its route");
check(pd.nextTime - p0.nextTime === 180e3 || pd.next !== p0.next, "delay shifts the expected arrival at the next stop");
// Stop positions: a station sits on one of its own stops, never on their average (which put
// Lundtofteparken (Helsingørmotorvejen) on the motorway between its two stops), and the map gets a dot
// within 15 m of every stop.
{
  const S = tt.j.stations, P = tt.j.stops;
  const metres = (a: number, o: number, b: number, q: number) => Math.hypot((b - a) * 111320, (q - o) * 111320 * Math.cos((a * Math.PI) / 180));
  const off = S.id.map((_, k) => k).filter((k) => !S.stops[k].some((i) => P.lat[i] === S.lat[k] && P.lon[i] === S.lon[k]));
  check(!off.length, `every station sits on one of its own stops (${off.length} don't${off.length ? `, e.g. ${S.name[off[0]]}` : ""})`);
  const netFile = "public/data/network.json";
  if (fs.existsSync(netFile)) {
    const net: NetworkJson = JSON.parse(fs.readFileSync(netFile, "utf8"));
    const missed = net.stations.filter((s) => S.stops[s.i].some((i) => !(s.p ?? [[s.la, s.lo]]).some(([la, lo]) => metres(la, lo, P.lat[i], P.lon[i]) < 16)));
    check(!missed.length, `the map has a dot within 15 m of every stop (${missed.length} stations miss one${missed.length ? `, e.g. ${missed[0].n}` : ""})`);
  }
}
// Fare zones (public/data/zones.geojson, from scripts/build-zones.ts; skipped when the download wasn't possible).
const zonesFile = "public/data/zones.geojson";
if (fs.existsSync(zonesFile)) {
  type Ring = [number, number][];
  const feats: any[] = JSON.parse(fs.readFileSync(zonesFile, "utf8")).features;
  const areas = feats.filter((f) => f.geometry.type !== "Point");
  const labels = feats.filter((f) => f.geometry.type === "Point");
  const parts = (f: any): Ring[][] => (f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates);
  const zoneAt = (la: number, lo: number) => areas.find((f) => parts(f).some((p) => inPolygon(lo, la, p)))?.properties.z;
  check(areas.length > 100 && areas.every((f) => f.properties.z && Array.isArray(f.properties.nb)), `${areas.length} fare zones, each with a number and its neighbours`);
  check(labels.length === areas.length && labels.every((l) => zoneAt(l.geometry.coordinates[1], l.geometry.coordinates[0]) === l.properties.z), "every zone label lies inside its own zone");
  const nb = new Map<string, string[]>(areas.map((f) => [f.properties.z, f.properties.nb]));
  check([...nb].every(([a, l]) => l.every((b) => nb.get(b)?.includes(a))), "zone neighbours are mutual");
  const ix = zoneIndex({ type: "FeatureCollection", features: feats });
  check(ringsFrom(ix, "1").get("4") === 2, `zone 4 (airport) is two rings from zone 1 (${ringsFrom(ix, "1").get("4")})`);
  const at = (n: string) => { const i = st(n); return i >= 0 ? zoneAt(tt.j.stations.lat[i], tt.j.stations.lon[i]) : undefined; };
  check(at("København H") === "1", `København H is in zone 1, "København, City" (${at("København H")})`);
  const cph = ["Københavns Lufthavn", "CPH Lufthavn"].find((n) => st(n) >= 0);
  if (cph) check(at(cph) === "4", `${cph} is in zone 4, "Lufthavnen, Tårnby og Dragør" (${at(cph)})`);
  // A trip's zones and price: city centre to the airport is the well-known 3-zone fare; within zone 1 it's the 2-zone minimum.
  const rides = (it: (typeof r)[number]) => it.legs.filter((l) => l.type === "transit") as { shape: [number, number][] }[];
  if (cph) {
    const air = plan(tt, { from: st("Nørreport"), to: st(cph), timeMs: t8 }).map((it) => tripZones(ix, rides(it)));
    check(air.length > 0 && air.every((z) => z?.ticket === 3 && z.start === "1" && z.end === "4"), `Nørreport → ${cph} costs 3 zones (${air.map((z) => `${z?.zones.join(">")}=${z?.ticket}`).join(", ")})`);
  }
  const city = plan(tt, { from: st("Nørreport"), to: st("Kongens Nytorv"), timeMs: t8 }).map((it) => tripZones(ix, rides(it)));
  check(city.length > 0 && city.every((z) => z?.ticket === 2 && z.zones.join() === "1"), `Nørreport → Kongens Nytorv stays in zone 1 and costs the 2-zone minimum (${city.map((z) => z?.ticket).join(", ")})`);
}

// Fares (lib/fares.ts): DOT's 2026 adult prices and Rejsekort's 20 % off-peak discount.
{
  const f = (z: number, ymd: string, h: number) => fareFor(z, z, localToMs(ymd, h * 3600));
  const wed = f(3, "20261216", 8);
  check(wed.single === 30 && wed.rejsekort === 28 && !wed.offPeak, `3 zones on a weekday morning: ticket 30 kr, Rejsekort 28 kr (${wed.single}, ${wed.rejsekort})`);
  const noon = f(2, "20261216", 12);
  check(noon.offPeak && noon.rejsekort === 17.6, `Rejsekort is 20 % off at midday: 2 zones 17,60 kr (${noon.rejsekort})`);
  check(f(2, "20261219", 8).offPeak && f(2, "20261216", 6.9).offPeak && !f(2, "20261216", 7.5).offPeak && !f(2, "20261216", 16).offPeak, "off-peak: Saturdays, and weekdays before 07, not 07:30 or 16:00");
  check(f(2, "20261225", 8).offPeak && f(2, "20270325", 8).offPeak && f(2, "20270517", 8).offPeak && !f(2, "20270323", 8).offPeak, "public holidays are off-peak (Christmas, Maundy Thursday and Whit Monday 2027)");
  check(f(1, "20261216", 8).single === 24 && f(40, "20261216", 8).single === 172, "fewer than 2 zones costs 2, more than 30 costs 30");
}

process.exit(fail ? 1 : 0);
