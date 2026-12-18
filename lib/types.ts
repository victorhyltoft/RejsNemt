import type { Mode } from "./modes";

export interface RouteRef {
  short: string;
  mode: Mode;
  color: string;
  text: string;
}

export interface StopRef {
  station: number;
  name: string;
  lat: number;
  lon: number;
  platform?: string;
  where?: string;
}

export interface TransitLeg {
  type: "transit";
  route: RouteRef;
  headsign: string;
  tripId: string;
  serviceDate: string;
  pattern: number;
  fromIdx: number;
  toIdx: number;
  from: StopRef;
  to: StopRef;
  dep: number;
  arr: number;
  /**
   * The stops from boarding to alighting. `zones` is the stop's number in DOT's zone system: one for a bus
   * stop (the zone the bus drives into from there), two for a station on a zone border. Absent if unknown.
   */
  stops: { name: string; time: number; zones?: string[] }[];
  shape: [number, number][];
}

export interface WalkLeg {
  type: "walk";
  from: StopRef;
  to: StopRef;
  dep: number;
  arr: number;
}

export type Leg = TransitLeg | WalkLeg;

export interface Itinerary {
  dep: number;
  arr: number;
  transfers: number;
  legs: Leg[];
}

export interface Departure {
  tripId: string;
  serviceDate: string;
  route: RouteRef;
  headsign: string;
  time: number;
  platform?: string;
  where?: string;
  stop: number;
  pattern: number;
  idx: number;
  rt?: Realtime;
}

export interface Realtime {
  delay: number;
  live: boolean;
  cancelled?: boolean;
  track?: string;
  /** The operator marks the prediction as inaccurate (SIRI-ET PredictionInaccurate). */
  uncertain?: boolean;
  at: number;
  /** "api": Rejseplanen's API, "siri": the SIRI-ET feed, "mock": invented for demos. */
  source: "api" | "siri" | "mock";
}

export interface VehicleTrip {
  tripId: string;
  serviceDate: string;
  pattern: number;
  route: RouteRef;
  headsign: string;
  base: number;
  times: number[];
  rt?: Realtime;
}

export interface PatternGeo {
  pattern: number;
  coords: [number, number][];
  cum: number[];
  stopDist: number[];
  stops: { name: string; lat: number; lon: number }[];
}
