/**
 * DOT's own zone numbers for the timetable's stops, from Movia's stop register (data/stop-zones.json, written
 * by scripts/build-zones.ts). Fares need them because the zone map can't tell which side of a border a stop
 * counts as: a bus stop's sign shows the zone the bus drives into from there (a border stop is two records at
 * one spot, one per direction), and a station on a border has both numbers.
 */
export interface StopZonesJson {
  generatedAt: string;
  source: string;
  /** Bus and local-train stops: Movia's stop number, lat, lon, zone. */
  stops: [string, number, number, string][];
  /** Rail, metro and letbane stations: name, lat, lon, zones (two on a zone border, e.g. Lyngby St. 41 and 51). */
  stations: [string, number, number, string[]][];
}

/** The register's stop numbers are the feed's stop ids without the leading zeros. A few numbers occur in two
 * towns (bus stop 1407 in Copenhagen, Gribsø St. in Gribskov), so the position has to agree as well. */
const SAME_STOP_M = 150;
/** Stations have no shared id, so they match by name and position. */
const SAME_STATION_M = 400;
const M_PER_DEG = 111_320;

const dist = (la1: number, lo1: number, la2: number, lo2: number) =>
  Math.hypot((lo2 - lo1) * Math.cos((la1 * Math.PI) / 180), la2 - la1) * M_PER_DEG;

/** "Peter Bangs Vej St." and "Peter Bangsvej St.", "Vigerslev Allé" and "Vigerslev Alle St.": "peterbangsvej", "vigerslevalle". */
const key = (n: string) =>
  n.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/\(.*?\)/g, "").replace(/\bst(ation)?\b\.?/g, "").replace(/[^a-z0-9æø]/g, "");

/**
 * Each stop's zones, or null where the register doesn't know it (outside DOT's area, or too new). A station
 * matches when the stop's name is the start of the register's ("DR Byen St. (Metro)" is "DR Byen-Universitetet
 * St."), never the other way, which would give a bus stop on "Lyngby Hovedgade" the zones of Lyngby St.
 */
export function matchStopZones(stops: { id: string[]; name: string[]; lat: number[]; lon: number[] }, reg: StopZonesJson): (string[] | null)[] {
  const byNr = new Map<string, [number, number, string][]>();
  for (const [nr, la, lo, z] of reg.stops) {
    if (!byNr.has(nr)) byNr.set(nr, []);
    byNr.get(nr)!.push([la, lo, z]);
  }
  const stations = reg.stations.map(([n, la, lo, zs]) => ({ k: key(n), la, lo, zs }));
  return stops.id.map((id, i) => {
    const la = stops.lat[i], lo = stops.lon[i];
    let best: string[] | null = null, bd = SAME_STOP_M;
    for (const [la2, lo2, z] of byNr.get(/^\d+$/.test(id) ? String(Number(id)) : "") ?? []) {
      const d = dist(la, lo, la2, lo2);
      if (d < bd) [bd, best] = [d, [z]];
    }
    if (best) return best;
    const k = key(stops.name[i]);
    if (k.length < 3) return null;
    bd = SAME_STATION_M;
    for (const s of stations) {
      if (Math.abs(s.la - la) > 0.005 || !s.k.startsWith(k)) continue;
      const d = dist(la, lo, s.la, s.lo);
      if (d < bd) [bd, best] = [d, s.zs];
    }
    return best;
  });
}
