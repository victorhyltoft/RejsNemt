import { toLocal } from "./time";

/**
 * DOT's adult fares east of Storebælt, by number of zones (index = zones, 2–30).
 * Sources (check them every January, when DOT's prices change):
 * - Single and app tickets: DOT "Takstblad 2027", Enkeltbillet – voksen (valid from 17.01.2027). 2–8 zones
 *   are sold as ring tickets, which is what lib/zones.ts counts; 9+ zones as relation tickets.
 * - Rejsekort: DOT "Takstblad 2027", Rejsekort normalpris – voksen, which matches Rejsekort's own price list
 *   (Prisblad 2601a, Bilag 2, "Sjælland – (Øst for Storebælt) / Hovedstadsområdet").
 *   Both tables are unchanged from 2026 (DOT kept single and Rejsekort prices; only commuter and pensioner cards rose).
 * - Rejsekort off-peak ("Tidsrabat", Prisblad Bilag 5): 20 % off when the journey starts 11–13 or 18–07,
 *   or on Saturdays, Sundays and public holidays. Rejsekort app and Basiskort judge it by when the first ride
 *   starts.
 * Not included: the Metro supplement on some Rejsekort products, DSB 1' and child/senior discounts.
 */
const SINGLE = [0, 0, 24, 30, 40, 46, 50, 54, 60, 66, 72, 78, 84, 92, 98, 104, 110, 116, 122, 128, 132, 136, 140, 144, 148, 152, 156, 160, 164, 168, 172];
const REJSEKORT = [0, 0, 22, 28, 38, 44, 48, 52, 58, 64, 70, 76, 82, 90, 96, 102, 108, 114, 120, 126, 130, 134, 138, 142, 146, 150, 154, 158, 162, 166, 170];
const OFF_PEAK_DISCOUNT = 0.2;

const zonesIn = (z: number) => Math.max(2, Math.min(SINGLE.length - 1, Math.round(z)));

export interface Fare {
  /** Single or app ticket, kr. */
  single: number;
  /** Rejsekort, kr, after the off-peak discount if it applies. */
  rejsekort: number;
  /** The journey starts outside the rush hours, so Rejsekort is 20 % off. */
  offPeak: boolean;
}

/** Adult fares for a journey of `ticketZones` (single ticket) and `rejsekortZones` zones that starts at `startMs`. */
export function fareFor(ticketZones: number, rejsekortZones: number, startMs: number): Fare {
  const offPeak = isOffPeak(startMs);
  const full = REJSEKORT[zonesIn(rejsekortZones)];
  return { single: SINGLE[zonesIn(ticketZones)], rejsekort: offPeak ? Math.round(full * (1 - OFF_PEAK_DISCOUNT) * 100) / 100 : full, offPeak };
}

/** Rejsekort's off-peak hours: 11–13 and 18–07 on weekdays, all day on weekends and public holidays. */
export function isOffPeak(ms: number): boolean {
  const { ymd, secs } = toLocal(ms);
  const h = secs / 3600;
  const y = +ymd.slice(0, 4), m = +ymd.slice(4, 6), d = +ymd.slice(6, 8);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (weekday === 0 || weekday === 6 || holidays(y).has(ymd)) return true;
  return (h >= 11 && h < 13) || h >= 18 || h < 7;
}

/** Danish public holidays (helligdage) of a year as YYYYMMDD. Store bededag was abolished from 2024. */
function holidays(y: number): Set<string> {
  // Easter Sunday, anonymous Gregorian algorithm.
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = Date.UTC(y, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1);
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
  const fromEaster = [-3, -2, 0, 1, 39, 49, 50].map((n) => day(easter + n * 864e5));
  return new Set([`${y}0101`, ...fromEaster, `${y}1225`, `${y}1226`]);
}

/** "24 kr", "17,60 kr", with a no-break space so the amount and "kr" never wrap apart. */
export const kr = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(2).replace(".", ",")}\u00a0kr`;
