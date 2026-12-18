/**
 * Starts the SIRI-ET listener (lib/siri-listen.ts) when the server process starts, if the SIRI_* variables are
 * set and the process stays up (not on Vercel). Not awaited: the server need not wait for the feed.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { siriConfigured } = await import("./lib/siri");
  if (!siriConfigured()) return;
  const { startSiri } = await import("./lib/siri-listen");
  startSiri().catch((e) => console.warn("[siri] could not start:", (e as Error).message));
}
