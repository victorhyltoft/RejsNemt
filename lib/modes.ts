export type Mode = "stog" | "metro" | "letbane" | "tog" | "bus" | "faerge";

export const MODE_LABEL: Record<Mode, string> = {
  stog: "S-tog",
  metro: "Metro",
  letbane: "Letbane",
  tog: "Tog",
  bus: "Bus",
  faerge: "Færge",
};

export const MODE_BIT: Record<Mode, number> = { stog: 1, metro: 2, letbane: 4, tog: 8, bus: 16, faerge: 32 };

export function modeFromRouteType(t: number, short = ""): Mode {
  if (t === 109) return "stog";
  if (t === 1 || (t >= 400 && t <= 405)) return "metro";
  if (t === 0 || (t >= 900 && t <= 906)) return "letbane";
  if (t === 2 || (t >= 100 && t <= 117)) return /^(A|B|Bx|C|E|F|H)$/.test(short) ? "stog" : "tog";
  if (t === 4 || (t >= 1000 && t <= 1200)) return "faerge";
  return "bus";
}

/* Line colours follow DOT (dotdesign.nu) and Rejseplanen's feed, which DOT's departure screens draw on.
   S-tog B–H and M1/M2 are DOT's. Neither source states S-tog A, M3, M4 or Letbane: A keeps its earlier
   blue, and M3, M4 and Letbane use the values on Wikipedia's route modules until an official one turns up. */
const KNOWN: Record<string, [string, string]> = {
  A: ["#0C8BD4", "#FFFFFF"],
  B: ["#50B848", "#FFFFFF"],
  Bx: ["#A6CE39", "#111111"],
  C: ["#F58A1F", "#FFFFFF"],
  E: ["#767082", "#FFFFFF"],
  F: ["#FFC20E", "#111111"],
  H: ["#EF4130", "#FFFFFF"],
  M1: ["#008265", "#FFFFFF"],
  M2: ["#FFC425", "#111111"],
  M3: ["#E40037", "#FFFFFF"],
  M4: ["#009CD3", "#FFFFFF"],
};

const MODE_DEFAULT: Record<Mode, [string, string]> = {
  stog: ["#0C8BD4", "#FFFFFF"],
  metro: ["#008265", "#FFFFFF"],
  letbane: ["#47C376", "#111111"],
  tog: ["#4B5563", "#FFFFFF"],
  bus: ["#FDAE00", "#111111"],
  faerge: ["#1A4F6C", "#FFFFFF"],
};

/** Movia's scheme in DOT's colours: A-buses red, S-buses blue, C-buses cyan, E-buses green, night buses grey.
 *  Other buses (R-buses, other regions) take the feed's colour, else yellow. The feed's E-bus green (#00B26B)
 *  is too light for white numbers, so E uses DOT's darker green. */
const BUS_SUFFIX: Record<string, [string, string]> = {
  A: ["#B8211C", "#FFFFFF"],
  S: ["#0065AA", "#FFFFFF"],
  C: ["#00A5CC", "#FFFFFF"],
  E: ["#00825B", "#FFFFFF"],
  N: ["#999999", "#111111"],
};

function feedColors(color?: string, text?: string): [string, string] | null {
  if (!color || !/^[0-9a-f]{6}$/i.test(color) || color.toUpperCase() === "FFFFFF") return null;
  // Some feed routes (803/804/806) give the same colour for text and background.
  const ok = text && /^[0-9a-f]{6}$/i.test(text) && text.toUpperCase() !== color.toUpperCase();
  return ["#" + color, ok ? "#" + text : luminance(color) > 0.55 ? "#111111" : "#FFFFFF"];
}

export function lineColors(short: string, mode: Mode, color?: string, text?: string): [string, string] {
  if (KNOWN[short] && (mode === "stog" || mode === "metro")) return KNOWN[short];
  if (mode === "bus") return BUS_SUFFIX[/[ASCEN]$/.exec(short)?.[0] ?? ""] ?? feedColors(color, text) ?? MODE_DEFAULT.bus;
  return feedColors(color, text) ?? MODE_DEFAULT[mode];
}

function luminance(hex: string) {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}
