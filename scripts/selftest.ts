import { timetable } from "../lib/timetable";
import { buildLeg, plan } from "../lib/raptor";
import { departures, directDepartures, patternGeo, vehicles } from "../lib/schedule";
import { positionAt } from "../lib/vehicle-position";
import { localToMs, toLocal } from "../lib/time";
import { inPolygon } from "../lib/geo";
import { ringsFrom, tripZones, zoneIndex } from "../lib/zones";
import { matchStopZones } from "../lib/stop-zones";
import fs from "node:fs";
import type { NetworkJson } from "../lib/format";
import type { TransitLeg } from "../lib/types";
import { fareFor } from "../lib/fares";
import { ingestSiri, resetSiri, siriRt, siriStore } from "../lib/siri";
import { parseSiriUrl } from "../lib/siri-listen";
import { serviceDayStartMs } from "../lib/time";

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
  const rides = (it: (typeof r)[number]) => it.legs.filter((l): l is TransitLeg => l.type === "transit");
  if (cph) {
    const air = plan(tt, { from: st("Nørreport"), to: st(cph), timeMs: t8 }).map((it) => tripZones(ix, rides(it)));
    check(air.length > 0 && air.every((z) => z?.ticket === 3 && z.start.join() === "1" && z.end.join() === "4"), `Nørreport → ${cph} costs 3 zones (${air.map((z) => `${z?.zones.join(">")}=${z?.ticket}`).join(", ")})`);
  }
  const city = plan(tt, { from: st("Nørreport"), to: st("Kongens Nytorv"), timeMs: t8 }).map((it) => tripZones(ix, rides(it)));
  check(city.length > 0 && city.every((z) => z?.ticket === 2 && z.zones.join() === "1"), `Nørreport → Kongens Nytorv stays in zone 1 and costs the 2-zone minimum (${city.map((z) => z?.ticket).join(", ")})`);
  // DOT's own example of ring zones (dinoffentligetransport.dk/saadan-rejser-du/zonesystemet): by S-tog via
  // København H, Svanemøllen → Friheden is 2 zones and the way back 3; Rejsekort is 2 both ways.
  const byStog = (a: string, b: string) =>
    plan(tt, { from: st(a), to: st(b), timeMs: t8 }).map(rides).filter((rs) => rs.every((x) => x.route.mode === "stog")).map((rs) => tripZones(ix, rs));
  if (st("Svanemøllen") >= 0 && st("Friheden") >= 0) {
    const out = byStog("Svanemøllen", "Friheden"), back = byStog("Friheden", "Svanemøllen");
    const fmt = (zs: typeof out) => zs.map((z) => `${z?.ticket}/${z?.rejsekort}`).join(" ");
    check(out.length > 0 && back.length > 0 && out.every((z) => z?.ticket === 2 && z.rejsekort === 2) && back.every((z) => z?.ticket === 3 && z.rejsekort === 2),
      `DOT's example: Svanemøllen → Friheden 2 zones, back 3, Rejsekort 2 both ways (${fmt(out)} | ${fmt(back)})`);
  }
  // Official stop zones (data/stop-zones.json). Bus 192 leaves Lyngby St. along the zone 41/51 border, which
  // the map counted as zone 51, but all its stops are in 41, 31 and 30: with 1A on to Callisensvej it's 3 zones.
  const s192 = tt.j.stops.id.indexOf("000000056332");
  if (ly >= 0 && s192 >= 0 && tt.stopZones(s192)) {
    const stog = tt.stopZones(tt.j.stops.id.indexOf("000008600675"));
    check(tt.stopZones(s192)?.join() === "41" && stog?.join() === "41,51", `Lyngby St.: the 192's stop is in zone 41, the S-tog in 41 and 51 (${tt.stopZones(s192)} | ${stog})`);
    const ride = (a: string, b: string, line: string) => {
      const o = directDepartures(tt, st(a), st(b), t8, 40).find((x) => x.dep.route.short === line);
      return o && buildLeg(tt, o.p, o.t, o.bi, o.ai, o.dep.serviceDate);
    };
    const a = ride("Lyngby", "Hellerup", "192"), b = ride("Hellerup", "Callisensvej (Strandvejen)", "1A");
    const z = a && b ? tripZones(ix, [a, b]) : null;
    check(z?.ticket === 3 && z.rejsekort === 3 && z.start.join() === "41" && !z.zones.includes("51"),
      `Lyngby St. → Callisensvej by 192 and 1A is 3 zones and never in 51 (${z ? `${z.zones.join(">")}=${z.ticket}, Rejsekort ${z.rejsekort}` : "rides not found"})`);
  }
}

// Stop zones (lib/stop-zones.ts): Movia's register matched to the feed by stop number and position, stations by name.
{
  const m = matchStopZones(
    {
      id: ["000000056332", "000000001407", "000008600675", "000008600765", "000000099999"],
      name: ["Lyngby St. (Jernbanepladsen)", "Gribsø St.", "Lyngby St.", "Peter Bangsvej St.", "Lyngby Hovedgade"],
      lat: [55.76794, 56.0256, 55.76784, 55.67575, 55.7695],
      lon: [12.50518, 12.2348, 12.50373, 12.4984, 12.5043],
    },
    {
      generatedAt: "",
      source: "",
      stops: [["56332", 55.76788, 12.5051, "41"], ["1407", 55.7166, 12.5622, "2"], ["1407", 56.0255, 12.2347, "19"]],
      stations: [["Lyngby St.", 55.76808, 12.5031, ["41", "51"]], ["Peter Bangs Vej St.", 55.67567, 12.49833, ["2"]]],
    },
  );
  check(m[0]?.join() === "41", "a bus stop gets its zone by stop number");
  check(m[1]?.join() === "19", "a stop number used in two towns is told apart by position (Gribsø St., zone 19)");
  check(m[2]?.join() === "41,51", "a station on a zone border gets both zones (Lyngby St., 41 and 51)");
  check(m[3]?.join() === "2", "stations match despite spelling (Peter Bangsvej / Peter Bangs Vej)");
  check(m[4] === null, "a stop named after a station nearby doesn't get its zones (Lyngby Hovedgade)");
}

// Fares (lib/fares.ts): DOT's 2027 adult prices and Rejsekort's 20 % off-peak discount.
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

// SIRI-ET (lib/siri.ts): feed journeys matched to timetable trips, the delay at a stop, predictions scored.
{
  const dayIx = tt.dayIndex(day);
  const P = tt.j.patterns;
  const find = (ok: (p: number) => boolean) => {
    for (let p = 0; p < P.route.length; p++) {
      if (!ok(p)) continue;
      for (let t = 0; t < P.nTrips[p]; t++) if (tt.active(tt.serviceOf(p, t), dayIx)) return { p, t };
    }
    return null;
  };
  const bus = find((p) => tt.j.routes.mode[P.route[p]] === "bus" && P.nStops[p] >= 12);
  const iso = (secs: number) => new Date(serviceDayStartMs(day) + secs * 1000).toISOString();
  const frame = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
  const doc = (journeys: string) => `<Siri xmlns="http://www.siri.org.uk/siri" version="2.0"><ServiceDelivery><ProducerRef>RKRP_RTH</ProducerRef><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>${journeys}</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
  const mk = (x: { p: number; t: number }) => {
    const stop = (i: number) => tt.j.stops.id[tt.stopOf(x.p, i)].replace(/^0+/, "");
    const call = (i: number, delay?: number, tag = "Estimated") => {
      const a = tt.dep(x.p, x.t, i);
      const real = delay === undefined ? "" : tag === "Recorded" ? `<ActualDepartureTime>${iso(a + delay)}</ActualDepartureTime>` : `<ExpectedDepartureTime>${iso(a + delay)}</ExpectedDepartureTime>`;
      return `<${tag}Call><StopPointRef>${stop(i)}</StopPointRef><AimedDepartureTime>${iso(a)}</AimedDepartureTime>${real}</${tag}Call>`;
    };
    const journey = (o: { line: string; published?: string; ref?: string; at: number; est?: string; rec?: string; extra?: string }) =>
      `<EstimatedVehicleJourney><RecordedAtTime>${iso(o.at)}</RecordedAtTime><LineRef>${o.line}</LineRef><FramedVehicleJourneyRef><DataFrameRef>${frame}</DataFrameRef><DatedVehicleJourneyRef>${o.ref ?? "J1"}</DatedVehicleJourneyRef></FramedVehicleJourneyRef><PublishedLineName>${o.published ?? o.line}</PublishedLineName><Monitored>true</Monitored>${o.extra ?? ""}${o.rec ? `<RecordedCalls>${o.rec}</RecordedCalls>` : ""}${o.est ? `<EstimatedCalls>${o.est}</EstimatedCalls>` : ""}<IsCompleteStopSequence>false</IsCompleteStopSequence></EstimatedVehicleJourney>`;
    return { id: tt.j.trips.id[tt.tripGlobal(x.p, x.t)], short: tt.j.routes.short[P.route[x.p]], dep: (i: number) => tt.dep(x.p, x.t, i), stop, call, journey };
  };
  check(!!bus, "found a bus trip running tomorrow for the SIRI-ET checks");
  if (bus) {
    const b = mk(bus);
    const ms = (secs: number) => serviceDayStartMs(day) + secs * 1000;
    const t0 = b.dep(2) - 900;
    resetSiri();
    ingestSiri(doc(b.journey({ line: b.short, at: t0, est: b.call(3, 180) + b.call(4, 180) + b.call(8, 120) })), "t-distribution-788", ms(t0));
    const at5 = siriRt(tt, b.id, day, ms(t0), 5);
    check(at5?.source === "siri" && at5.delay === 180, `a bus is matched to its trip by stop and time, and a stop without a prediction takes the one before it (${at5?.delay})`);
    check(siriRt(tt, b.id, day, ms(t0), 1)?.delay === 180, "a stop before every prediction takes the first one after it");
    ingestSiri(doc(b.journey({ line: b.short, at: t0 + 60, est: b.call(4, 300) + b.call(6, 240) })), "t-distribution-788", ms(t0 + 60));
    check(siriRt(tt, b.id, day, ms(t0 + 60), 5)?.delay === 300 && siriRt(tt, b.id, day, ms(t0 + 60), 6)?.delay === 240, "a later message's calls are merged into what was known");
    ingestSiri(doc(b.journey({ line: b.short, at: b.dep(8) + 200, rec: b.call(8, 180, "Recorded") })), "t-distribution-788", ms(b.dep(8) + 200));
    const acc = siriStore().stats.accuracy["t-distribution-788"];
    check(acc?.p5?.n === 1 && acc.p5.within1 === 1 && acc.timetable?.n === 1 && acc.timetable.within2 === 0, "a passed call scores the prediction made 5 min ahead (+2 min vs +3 min actual) against the timetable");

    resetSiri();
    ingestSiri(doc(b.journey({ line: "999X", at: t0, est: b.call(3, 180) + b.call(4, 180) })), "t", ms(t0));
    check(siriRt(tt, b.id, day, ms(t0), 5) === undefined, "a journey of another line at the same stop and time is not the trip");
    resetSiri();
    ingestSiri(doc(b.journey({ line: b.short, at: t0, est: b.call(3) + b.call(4) })), "t", ms(t0));
    check(siriRt(tt, b.id, day, ms(t0), 5) === undefined, "calls without a predicted time leave the trip scheduled, not on time");
    resetSiri();
    ingestSiri(doc(b.journey({ line: b.short, at: t0, est: b.call(3, 60), extra: "<Cancellation>true</Cancellation>" })), "t", ms(t0));
    check(siriRt(tt, b.id, day, ms(t0), 5)?.cancelled === true, "a cancelled journey cancels the trip");
    resetSiri();
    ingestSiri(doc(b.journey({ line: b.short, at: t0, est: b.call(3, 240), extra: "<PredictionInaccurate>true</PredictionInaccurate>" })), "t", ms(t0));
    check(siriRt(tt, b.id, day, ms(t0), 5)?.uncertain === true, "a prediction the operator marks inaccurate is flagged uncertain");

    // Movia's "999999-" refs, as seen in the feed: the same trip under a new ref every 10-20 s, the old ref
    // withdrawn (no times) at the same RecordedAtTime, before or after the new one arrives.
    const M = "t-distribution-788";
    const est = (d?: number) => b.call(3, d) + b.call(4, d) + b.call(8, d);
    const send = (at: number, ...js: string[]) => ingestSiri(doc(js.join("")), M, ms(at));
    resetSiri();
    send(t0, b.journey({ line: b.short, ref: "999999-1", at: t0, est: est(120) }));
    send(t0 + 15, b.journey({ line: b.short, ref: "999999-1", at: t0 + 15, est: est() }));
    send(t0 + 15, b.journey({ line: b.short, ref: "999999-2", at: t0 + 15, est: est(240) }));
    send(t0 + 30, b.journey({ line: b.short, ref: "999999-3", at: t0 + 30, est: est(300) }), b.journey({ line: b.short, ref: "999999-2", at: t0 + 30, est: est() }));
    check(siriRt(tt, b.id, day, ms(t0 + 30), 5)?.delay === 300 && siriStore().journeys.size === 1, "a trip that changes ref every few seconds stays one journey, with the newest prediction, whichever order the withdrawal comes in");
    send(b.dep(8) + 300, b.journey({ line: b.short, ref: "999999-9", at: b.dep(8) + 300, rec: b.call(3, 290, "Recorded") + b.call(4, 295, "Recorded") + b.call(8, 300, "Recorded") }));
    const acc10 = siriStore().stats.accuracy[M]?.p10;
    check(acc10?.n === 3 && acc10.within1 === 3, `predictions made 10 min ahead under one ref are scored when the calls pass under another (${acc10?.n})`);
    resetSiri();
    send(t0, b.journey({ line: b.short, ref: "999999-1", at: t0, est: est(120) }));
    send(t0 + 15, b.journey({ line: b.short, ref: "999999-1", at: t0 + 15, est: est() }));
    check(siriRt(tt, b.id, day, ms(t0 + 15), 5) === undefined, "a trip whose predictions are withdrawn with no replacement goes back to scheduled");
    resetSiri();
    const before = `<EstimatedCall><StopPointRef>${b.stop(0)}</StopPointRef><AimedArrivalTime>${iso(b.dep(0) - 900)}</AimedArrivalTime><ExpectedArrivalTime>${iso(b.dep(0) - 840)}</ExpectedArrivalTime></EstimatedCall>`;
    send(t0, b.journey({ line: b.short, ref: "prev", at: t0, est: before + b.call(0, 60) }));
    check(siriRt(tt, b.id, day, ms(t0), 0) === undefined, "a journey sharing only one call with the trip (the previous trip ending where it starts) is not the trip");
  }
  const re = find((p) => tt.j.routes.mode[P.route[p]] === "tog" && tt.j.routes.short[P.route[p]] === "RE" && P.nStops[p] >= 4);
  if (re) {
    const r = mk(re);
    const t0 = r.dep(0) - 600, ms = serviceDayStartMs(day) + t0 * 1000;
    resetSiri();
    ingestSiri(doc(r.journey({ line: "1234", published: "Re 1234", at: t0, est: r.call(1, 120) })), "t", ms);
    check(siriRt(tt, r.id, day, ms, 1)?.delay === 120, "a DSB train (line = train number) is matched through its product, Re = RE");
    resetSiri();
    ingestSiri(doc(r.journey({ line: "1234", published: "Tog 1234", at: t0, est: r.call(1, 120) })), "t", ms);
    check(siriRt(tt, r.id, day, ms, 1) === undefined, "a train of an unknown product needs two shared calls");
  }
  resetSiri();
  const u = parseSiriUrl("amqps://sb-duvproddistribution.servicebus.windows.net/t-distribution-788/abc-123");
  const u2 = parseSiriUrl("amqps://sb-duvproddistribution.servicebus.windows.net/t-distribution-801/subscriptions/abc");
  check(u?.host === "sb-duvproddistribution.servicebus.windows.net" && u.topic === "t-distribution-788" && u.subscription === "abc-123" && u2?.subscription === "abc", "AMQP URLs from the portal are split into namespace, topic and subscription");
}

process.exit(fail ? 1 : 0);
