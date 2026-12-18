import { XMLParser } from "fast-xml-parser";
import type { Timetable } from "./timetable";
import type { Realtime } from "./types";
import { serviceDayStartMs } from "./time";

/**
 * Live delays and cancellations from Rejseplanen's SIRI-ET feed (Estimated Timetable), which Vejdirektoratet's
 * Dataudveksleren publishes per operator over AMQP. lib/siri-listen.ts holds the connection; this module only
 * parses messages, keeps each journey's latest state, finds the journey of a timetable trip and measures how
 * good the predictions were.
 *
 * What the feed looks like (measured by others and in the SIRI 2.0 schema):
 * - A message holds one or more EstimatedVehicleJourney elements. Movia batches about 35 a message.
 * - IsCompleteStopSequence is false: a message carries only the calls that changed or are near, so a journey's
 *   calls are merged across messages.
 * - StopPointRef is the GTFS stop_id without its leading zeros (Movia's stop number, or 86xxxxx for rail).
 * - LineRef is the public line name ("5C", "C") except on DSB trains, where it is the train number and
 *   PublishedLineName reads "Re 2727" or "IC 4128".
 * - DatedVehicleJourneyRef ("2727-8600351300000") is not a GTFS trip_id, so a trip is found by its calls:
 *   the journey that calls at the trip's stops at the trip's own scheduled seconds, on the same line.
 * - A call can come without any expected time (about half the S-tog's, reportedly). That is "no prediction",
 *   never "on time": a trip only gets a delay from a call whose time was predicted or recorded.
 * - Movia buses not tied to a vehicle journey come as "999999-<n>" and get a new ref every 10-20 seconds
 *   (measured 18 Dec 2026: up to eight refs per trip in two minutes). The old ref is withdrawn at the same
 *   RecordedAtTime, Monitored false and no expected times, sometimes in the message before the new one. So a
 *   ref is not a journey: a new ref with the same line and two calls at the same stops and scheduled seconds
 *   is the journey already held, and a message without times from a ref that has been replaced is ignored.
 *   Without this a trip froze on whichever copy was seen first, often one with no predictions, and the
 *   predictions made 10 minutes ahead were never there to score once the call passed.
 *
 * State lives on globalThis because Next.js may load this module twice in one process (once for
 * instrumentation.ts, which starts the listener, and once for the route handlers that read it).
 */

interface Call {
  stop: number;
  /** Aimed time at this call, seconds from the start of the service day, as GTFS counts them. */
  aimed: number;
  /** Expected (or actual, once passed) minus aimed, seconds. Only meaningful when `known`. */
  delay: number;
  known: boolean;
  cancelled: boolean;
  passed: boolean;
  /** The latest predicted delay made at least 10, 5 and 2 minutes before the expected time. */
  p10?: number;
  p5?: number;
  p2?: number;
  scored?: boolean;
}

interface Journey {
  key: string;
  day: string;
  topic: string;
  line: string;
  published: string;
  cancelled: boolean;
  monitored: boolean;
  inaccurate: boolean;
  /** When the producer recorded the latest update, ms. */
  at: number;
  /** The ref whose message last carried a predicted time or a cancellation, and when it was recorded. */
  liveRef?: string;
  liveAt: number;
  calls: Map<number, Call>;
  /** Latest aimed time of any call seen, to tell when the journey is over. */
  last: number;
  gone?: boolean;
}

/** Prediction errors: how many calls, how many within 1 and 2 minutes of the actual time, and the summed error. */
export interface Accuracy {
  n: number;
  within1: number;
  within2: number;
  absSum: number;
}
const HORIZONS = ["p10", "p5", "p2"] as const;
type Horizon = (typeof HORIZONS)[number] | "timetable";

export interface SiriStats {
  started: number;
  messages: number;
  bytes: number;
  journeyUpdates: number;
  skippedOld: number;
  parseErrors: number;
  errors: number;
  lastError?: string;
  lastMessageAt?: number;
  perTopic: Record<string, { messages: number; lastAt: number }>;
  /** New refs recognised as a journey already held, and messages without times from replaced refs, ignored. */
  mergedRefs: number;
  ignoredReplaced: number;
  /** Per topic, then per horizon: predictions 10, 5 and 2 minutes ahead, and the timetable on the same calls. */
  accuracy: Record<string, Partial<Record<Horizon, Accuracy>>>;
  connected: string[];
}

interface Store {
  /** One entry per journey, under the first ref it came with. */
  journeys: Map<string, Journey>;
  /** "day|ref" -> the journey that ref belongs to, and when the ref was last seen. */
  refs: Map<string, { j: Journey; ref: string; seen: number }>;
  /** Per service day: stop * 2e5 + aimed seconds -> journeys calling there then. */
  byCall: Map<string, Map<number, Journey[]>>;
  /** GTFS "tripId|ymd" -> its journey, or null with when it was last looked for. */
  tripCache: Map<string, { j: Journey | null; at: number }>;
  stats: SiriStats;
  sweptAt: number;
}

const g = globalThis as unknown as { __rejsnemtSiri?: Store };
export function siriStore(): Store {
  return (g.__rejsnemtSiri ??= {
    journeys: new Map(),
    refs: new Map(),
    byCall: new Map(),
    tripCache: new Map(),
    stats: { started: Date.now(), messages: 0, bytes: 0, journeyUpdates: 0, skippedOld: 0, parseErrors: 0, errors: 0, perTopic: {}, mergedRefs: 0, ignoredReplaced: 0, accuracy: {}, connected: [] },
    sweptAt: Date.now(),
  });
}

/** Empties the store (for tests). */
export function resetSiri() {
  delete g.__rejsnemtSiri;
}

/** The listener runs only where a process stays up (next dev / next start), never on Vercel's functions. */
export function siriConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!(env.SIRI_TENANT_ID && env.SIRI_CLIENT_ID && env.SIRI_CLIENT_SECRET && env.SIRI_URLS) && !env.VERCEL;
}

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  // Keep every value a string: LineRef "068" and stop numbers must not turn into numbers.
  parseTagValue: false,
  isArray: (name) => name === "EstimatedVehicleJourney" || name === "EstimatedCall" || name === "RecordedCall",
});

const CALL_KEY = 2e5;
/** A call's identity: the stop and its scheduled second of the service day. */
export const callKey = (stop: number, aimed: number) => stop * CALL_KEY + aimed;
export const stopNumber = (ref: unknown) => {
  const s = String(ref ?? "").trim();
  return /^\d+$/.test(s) ? Number(s) : NaN;
};
const bool = (v: unknown) => String(v ?? "").trim() === "true";
const ymdOf = (date: string) => date.replace(/-/g, "").slice(0, 8);

/** Every EstimatedVehicleJourney in a parsed document, wherever the delivery nests it. */
function journeysIn(node: any, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) journeysIn(n, out);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "EstimatedVehicleJourney") out.push(...(v as any[]));
    else if (typeof v === "object") journeysIn(v, out);
  }
  return out;
}

function readCall(c: any, recorded: boolean, dayStart: number): Call | null {
  const stop = stopNumber(c.StopPointRef);
  const aimedS = c.AimedDepartureTime || c.AimedArrivalTime;
  if (!Number.isFinite(stop) || !aimedS) return null;
  const aimedMs = Date.parse(aimedS);
  if (!Number.isFinite(aimedMs)) return null;
  // Compare like with like: a departure with a departure, else an arrival with an arrival.
  const pairs = [
    ...(recorded ? [[c.ActualDepartureTime, c.AimedDepartureTime], [c.ActualArrivalTime, c.AimedArrivalTime]] : []),
    [c.ExpectedDepartureTime, c.AimedDepartureTime],
    [c.ExpectedArrivalTime, c.AimedArrivalTime],
  ];
  const pair = pairs.find(([real, aimed]) => real && aimed);
  const delay = pair ? Math.round((Date.parse(pair[0]) - Date.parse(pair[1])) / 1000) : NaN;
  const known = Number.isFinite(delay);
  // A recorded call with only an aimed time says the vehicle passed, not when.
  return { stop, aimed: Math.round((aimedMs - dayStart) / 1000), delay: known ? delay : 0, known, cancelled: bool(c.Cancellation), passed: recorded && known };
}

function score(s: Store, topic: string, prev: Call, actual: number) {
  const per = (s.stats.accuracy[topic] ??= {});
  const add = (h: Horizon, predicted: number) => {
    const a = (per[h] ??= { n: 0, within1: 0, within2: 0, absSum: 0 });
    const err = Math.abs(actual - predicted);
    a.n++;
    a.absSum += err;
    if (err <= 60) a.within1++;
    if (err <= 120) a.within2++;
  };
  for (const h of HORIZONS) if (prev[h] !== undefined) add(h, prev[h]!);
  // The timetable, scored on the same calls as the 5-minute prediction, is the bar to beat.
  if (prev.p5 !== undefined) add("timetable", 0);
}

/** Merges a fresh reading of a call into what was known, keeping the predictions made ahead of time. */
function merge(s: Store, j: Journey, prev: Call | undefined, c: Call, nowSecs: number): Call {
  if (prev?.passed && !c.passed) return prev;
  const out: Call = { ...c, p10: prev?.p10, p5: prev?.p5, p2: prev?.p2, scored: prev?.scored };
  if (!c.passed && c.known) {
    const lead = c.aimed + c.delay - nowSecs;
    if (lead >= 600) out.p10 = c.delay;
    if (lead >= 300) out.p5 = c.delay;
    if (lead >= 120) out.p2 = c.delay;
  }
  if (c.passed && !out.scored) {
    score(s, j.topic, out, c.delay);
    out.scored = true;
  }
  return out;
}

/**
 * Parses one AMQP message body and merges its journeys into the store. Returns how many journeys it updated.
 * `topic` labels the statistics.
 */
export function ingestSiri(xml: string, topic = "", receivedAt = Date.now()): number {
  const s = siriStore();
  s.stats.messages++;
  s.stats.bytes += xml.length;
  s.stats.lastMessageAt = receivedAt;
  const t = (s.stats.perTopic[topic] ??= { messages: 0, lastAt: 0 });
  t.messages++;
  t.lastAt = receivedAt;
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch {
    s.stats.parseErrors++;
    return 0;
  }
  let n = 0;
  for (const ev of journeysIn(doc)) {
    const fr = ev.FramedVehicleJourneyRef || {};
    const ref = String(fr.DatedVehicleJourneyRef || ev.DatedVehicleJourneyRef || "");
    const date = String(fr.DataFrameRef || "");
    if (!ref || !/^\d{4}-?\d{2}-?\d{2}/.test(date)) continue;
    const day = ymdOf(date);
    const key = `${day}|${ref}`;
    const dayStart = serviceDayStartMs(day);
    const line = String(ev.LineRef ?? "").trim();
    const calls = [
      ...(ev.RecordedCalls?.RecordedCall || []).map((c: any) => readCall(c, true, dayStart)),
      ...(ev.EstimatedCalls?.EstimatedCall || []).map((c: any) => readCall(c, false, dayStart)),
    ].filter((c): c is Call => !!c);
    let index = s.byCall.get(day);
    if (!index) s.byCall.set(day, (index = new Map()));
    let j = s.refs.get(key)?.j;
    if (!j || j.gone) {
      j = sameTrip(index, line, calls);
      if (j) s.stats.mergedRefs++;
      else {
        j = { key, day, topic, line, published: "", cancelled: false, monitored: false, inaccurate: false, at: 0, liveAt: 0, calls: new Map(), last: 0 };
        s.journeys.set(key, j);
      }
    }
    s.refs.set(key, { j, ref, seen: receivedAt });
    const informative = bool(ev.Cancellation) || calls.some((c) => c.known || c.cancelled);
    // A ref that has been replaced by another one with predictions is being withdrawn: not news about the trip.
    if (!informative && j.liveRef !== undefined && j.liveRef !== ref) {
      s.stats.ignoredReplaced++;
      continue;
    }
    j.line = line || j.line;
    j.published = String(ev.PublishedLineName ?? j.published).trim();
    j.cancelled = bool(ev.Cancellation);
    if (ev.Monitored !== undefined) j.monitored = bool(ev.Monitored);
    j.inaccurate = bool(ev.PredictionInaccurate);
    const rec = Date.parse(ev.RecordedAtTime || "");
    j.at = Number.isFinite(rec) ? rec : receivedAt;
    if (informative) (j.liveRef = ref), (j.liveAt = j.at);
    const nowSecs = (j.at - dayStart) / 1000;
    for (const c of calls) {
      const k = callKey(c.stop, c.aimed);
      const prev = j.calls.get(k);
      if (!prev) {
        const list = index.get(k);
        if (list) list.push(j);
        else index.set(k, [j]);
      }
      j.calls.set(k, merge(s, j, prev, c, nowSecs));
      if (c.aimed > j.last) j.last = c.aimed;
    }
    s.stats.journeyUpdates++;
    n++;
  }
  sweep(s, receivedAt);
  return n;
}

/** Forgets journeys whose last known call is more than two hours ago, every ten minutes. */
function sweep(s: Store, now: number) {
  if (now - s.sweptAt < 10 * 60e3) return;
  s.sweptAt = now;
  for (const [key, j] of s.journeys) {
    if (serviceDayStartMs(j.day) + j.last * 1000 > now - 2 * 3600e3) continue;
    j.gone = true;
    s.journeys.delete(key);
    const index = s.byCall.get(j.day);
    for (const k of j.calls.keys()) {
      const list = index?.get(k)?.filter((x) => x !== j);
      if (!list?.length) index?.delete(k);
      else index!.set(k, list);
    }
  }
  for (const [day, index] of s.byCall) if (!index.size) s.byCall.delete(day);
  // A replaced ref is only sent again to withdraw it, right away; if it does come back after this, its calls find
  // the journey again.
  for (const [k, r] of s.refs) if (r.j.gone || (now - r.seen > 10 * 60e3 && r.j.liveRef !== r.ref)) s.refs.delete(k);
  for (const [k, v] of s.tripCache) if (v.j?.gone || now - v.at > 60e3) s.tripCache.delete(k);
}

/**
 * The journey already held for the same trip under another ref: on the same line, with at least two calls at
 * the same stops and scheduled seconds. One shared call is not enough: a bus arriving at its terminus and the
 * next trip leaving from it share a stop and a second.
 */
function sameTrip(index: Map<number, Journey[]>, line: string, calls: Call[]): Journey | undefined {
  const l = norm(line);
  const shared = new Map<Journey, number>();
  for (const c of calls) for (const j of index.get(callKey(c.stop, c.aimed)) || []) if (!j.gone && norm(j.line) === l) shared.set(j, (shared.get(j) || 0) + 1);
  let best: Journey | undefined;
  let bestN = 1;
  for (const [j, n] of shared) if (n > bestN || (n === bestN && best && j.at > best.at)) (best = j), (bestN = n);
  return best;
}

const norm = (x: string) => x.toLowerCase().replace(/\s+/g, "");
// DSB's product names in PublishedLineName against the GTFS route names.
const PRODUCT: Record<string, string> = { lyn: "icl", re: "re", ic: "ic", ice: "ice", ec: "ece", rj: "rj" };

/** 2: the journey's line is the route's; 1: a DSB train whose product can't be compared; 0: another line. */
function lineFit(j: Journey, short: string): number {
  const r = norm(short);
  if (norm(j.line) === r || norm(j.published) === r) return 2;
  if (/^\d+$/.test(j.line)) {
    const product = norm(j.published.split(" ")[0] || "");
    if (product && (product === r || PRODUCT[product] === r)) return 2;
    return 1;
  }
  return 0;
}

/** For each stop of a trip, the key its call would have in the feed (or NaN for a stop with no number). */
function tripKeys(tt: Timetable, tripId: string): { keys: number[][]; short: string } | null {
  const tg = tt.tripIndex(tripId);
  if (tg === undefined) return null;
  const { p, t } = tt.tripPattern(tg);
  const keys: number[][] = [];
  for (let i = 0; i < tt.j.patterns.nStops[p]; i++) {
    const stop = stopNumber(tt.j.stops.id[tt.stopOf(p, i)]);
    const a = tt.arr(p, t, i), d = tt.dep(p, t, i);
    keys.push(!Number.isFinite(stop) ? [] : a === d ? [callKey(stop, d)] : [callKey(stop, d), callKey(stop, a)]);
  }
  return { keys, short: tt.j.routes.short[tt.j.patterns.route[p]] };
}

/**
 * The feed's journey for a timetable trip on service day `ymd`: one on the same line that calls at the trip's
 * stops at the trip's scheduled seconds, two of them unless the journey only has one call (a bus's terminus
 * and the next trip's start share one). A DSB train whose product can't be compared always needs two. Should
 * the trip still have several (a ref whose first message shared too little to be merged), the one that most
 * recently had predictions wins. Looked up again after 15 seconds, so a newer journey is picked up.
 */
export function journeyOf(tt: Timetable, tripId: string, ymd: string, now = Date.now()): Journey | null {
  const s = siriStore();
  const ck = `${tripId}|${ymd}`;
  const hit = s.tripCache.get(ck);
  if (hit && now - hit.at < 15e3 && !hit.j?.gone) return hit.j;
  const index = s.byCall.get(ymd);
  const tk = index && tripKeys(tt, tripId);
  let best: Journey | null = null;
  if (index && tk) {
    const shared = new Map<Journey, number>();
    for (const ks of tk.keys) for (const k of ks) for (const j of index.get(k) || []) shared.set(j, (shared.get(j) || 0) + 1);
    let bf = 0, bn = 0;
    for (const [j, n] of shared) {
      const fit = lineFit(j, tk.short);
      if (fit === 0 || (n < 2 && (fit === 1 || j.calls.size > 1))) continue;
      if (!best || fit > bf || (fit === bf && (j.liveAt > best.liveAt || (j.liveAt === best.liveAt && n > bn)))) (best = j), (bf = fit), (bn = n);
    }
  }
  s.tripCache.set(ck, { j: best, at: now });
  return best;
}

/**
 * A trip's live state. With `idx` (the trip's stop position, as on a departure row) the delay is the one at
 * that stop; without it, the one at the stop the trip is heading for now. A stop the feed sent no prediction
 * for takes the delay of the nearest stop before it that has one (a late bus stays late), else the nearest
 * after. A trip with no prediction at all gets no live state, so it reads as scheduled, not as on time.
 */
export function siriRt(tt: Timetable, tripId: string, ymd: string, now = Date.now(), idx?: number): Realtime | undefined {
  const j = journeyOf(tt, tripId, ymd, now);
  if (!j || now - j.at > 30 * 60e3) return undefined;
  if (j.cancelled) return { delay: 0, live: true, cancelled: true, at: j.at, source: "siri" };
  const tk = tripKeys(tt, tripId);
  if (!tk) return undefined;
  const tg = tt.tripIndex(tripId)!;
  const { p, t } = tt.tripPattern(tg);
  // Each stop of the trip with the feed's call there, if it sent one with a time.
  const known: (Call | undefined)[] = tk.keys.map((ks) => ks.map((k) => j.calls.get(k)).find((c) => c?.known));
  if (!known.some(Boolean)) return undefined;
  const carried = (i: number) => {
    for (let k = i; k >= 0; k--) if (known[k]) return known[k]!;
    for (let k = i + 1; k < known.length; k++) if (known[k]) return known[k]!;
    return undefined;
  };
  let at = idx;
  if (at === undefined) {
    const nowSecs = (now - serviceDayStartMs(ymd)) / 1000;
    at = known.length - 1;
    for (let i = 0; i < known.length; i++) if (tt.dep(p, t, i) + (carried(i)?.delay ?? 0) >= nowSecs - 30) { at = i; break; }
  }
  at = Math.max(0, Math.min(known.length - 1, at));
  const c = carried(at)!;
  // A cancelled call (the trip skips this stop) often comes without times, so look at any call here.
  const skipped = tk.keys[at].some((k) => j.calls.get(k)?.cancelled);
  return { delay: c.delay, live: true, cancelled: skipped || undefined, uncertain: j.inaccurate || undefined, at: j.at, source: "siri" };
}

export function siriUsage() {
  const s = siriStore();
  return { ...s.stats, journeys: s.journeys.size, refs: s.refs.size };
}
