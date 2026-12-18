/**
 * Listens to the SIRI-ET feed for a while and reports what came in: messages per operator, how many of the
 * feed's journeys were matched to a timetable trip, examples of journeys that weren't, and how close the
 * predictions came to the actual times. Reads the SIRI_* variables from .env.local like the app.
 *
 *   npm run siri:check            # 3 minutes
 *   npm run siri:check -- 15      # 15 minutes: enough for the accuracy figures to mean something
 *   SIRI_SAVE_DIR=siri-samples npm run siri:check   # also keep the first messages of each feed as XML
 */
import nextEnv from "@next/env";
import { timetable } from "../lib/timetable";
import { callKey, journeyOf, siriConfigured, siriStore, stopNumber, type Accuracy } from "../lib/siri";
import { startSiri } from "../lib/siri-listen";
import { addDays, serviceDayStartMs, toLocal } from "../lib/time";

nextEnv.loadEnvConfig(process.cwd());
if (!siriConfigured()) {
  console.error("Set SIRI_TENANT_ID, SIRI_CLIENT_ID, SIRI_CLIENT_SECRET and SIRI_URLS in .env.local first (see .env.example).");
  process.exit(1);
}
const minutes = Number(process.argv[2]) || 3;
const tt = timetable();
await startSiri();
console.log(`Listening for ${minutes} min…`);
await new Promise((r) => setTimeout(r, minutes * 60e3));

const s = siriStore();
const hhmm = (day: string, secs: number) => {
  const l = toLocal(serviceDayStartMs(day) + secs * 1000);
  return `${String(Math.floor(l.secs / 3600)).padStart(2, "0")}:${String(Math.floor((l.secs % 3600) / 60)).padStart(2, "0")}`;
};

// Match every trip running today (and yesterday's after midnight) against the feed, and note which of the
// feed's calls are a timetable call at all: a journey with none is outside the timetable (DSB's trains in
// Jutland, say), not a failed match.
const today = toLocal(Date.now()).ymd;
const matched = new Set<unknown>();
const feedKeys = new Map<string, Set<number>>();
for (const j of s.journeys.values()) {
  const set = feedKeys.get(j.day) ?? new Set<number>();
  feedKeys.set(j.day, set);
  for (const k of j.calls.keys()) set.add(k);
}
const inTimetable = new Set<string>();
for (const ymd of [addDays(today, -1), today]) {
  const day = tt.dayIndex(ymd);
  const keys = feedKeys.get(ymd);
  for (let g = 0; g < tt.j.trips.id.length; g++) {
    if (!tt.active(tt.j.trips.service[g], day)) continue;
    const j = journeyOf(tt, tt.j.trips.id[g], ymd);
    if (j) matched.add(j);
    if (!keys) continue;
    const { p, t } = tt.tripPattern(g);
    for (let i = 0; i < tt.j.patterns.nStops[p]; i++) {
      const stop = stopNumber(tt.j.stops.id[tt.stopOf(p, i)]);
      for (const secs of [tt.dep(p, t, i), tt.arr(p, t, i)]) if (keys.has(callKey(stop, secs))) inTimetable.add(`${ymd}|${callKey(stop, secs)}`);
    }
  }
}

console.log(`\n${s.stats.messages} messages (${(s.stats.bytes / 1e6).toFixed(1)} MB), ${s.stats.skippedOld} too old to read, ${s.stats.parseErrors} unreadable, ${s.stats.errors} errors${s.stats.lastError ? ` (last: ${s.stats.lastError})` : ""}`);
console.log(`${s.stats.mergedRefs} new refs recognised as a journey already held, ${s.stats.ignoredReplaced} withdrawals of replaced refs ignored`);
const byTopic = new Map<string, { all: number; hit: number; live: number; outside: number; misses: string[] }>();
for (const j of s.journeys.values()) {
  const t = byTopic.get(j.topic) ?? { all: 0, hit: 0, live: 0, outside: 0, misses: [] };
  byTopic.set(j.topic, t);
  t.all++;
  if (matched.has(j)) {
    t.hit++;
    if (j.liveAt) t.live++;
  } else if (![...j.calls.keys()].some((k) => inTimetable.has(`${j.day}|${k}`))) t.outside++;
  else if (t.misses.length < 5) {
    const first = [...j.calls.values()].sort((a, b) => a.aimed - b.aimed)[0];
    t.misses.push(`${j.published || j.line} (line ${j.line}, ${j.key}), ${j.calls.size} calls, first at stop ${first?.stop} at ${first ? hhmm(j.day, first.aimed) : "?"} on ${j.day}`);
  }
}
for (const [topic, t] of byTopic) {
  const inside = t.all - t.outside;
  console.log(`\n${topic}: ${s.stats.perTopic[topic]?.messages ?? 0} messages, ${t.all} journeys, ${t.outside} outside the timetable`);
  console.log(`  ${t.hit} of the other ${inside} matched to a timetable trip (${inside ? Math.round((100 * t.hit) / inside) : 0} %), ${t.live} of them with predictions`);
  for (const m of t.misses) console.log(`  not matched: ${m}`);
}

const fmt = (a?: Accuracy) => (a && a.n ? `${a.n} calls, ${Math.round((100 * a.within1) / a.n)} % within 1 min, ${Math.round((100 * a.within2) / a.n)} % within 2 min, off by ${Math.round(a.absSum / a.n)} s on average` : "no calls yet");
console.log("\nHow close the predictions came to the actual time (calls passed while listening):");
for (const [topic, acc] of Object.entries(s.stats.accuracy)) {
  console.log(`${topic}`);
  console.log(`  10 min ahead: ${fmt(acc.p10)}`);
  console.log(`   5 min ahead: ${fmt(acc.p5)}`);
  console.log(`   2 min ahead: ${fmt(acc.p2)}`);
  console.log(`   timetable:   ${fmt(acc.timetable)} (same calls as 5 min ahead)`);
}
process.exit(0);
