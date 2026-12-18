import fs from "node:fs";
import path from "node:path";
import { ServiceBusClient, type ServiceBusReceivedMessage } from "@azure/service-bus";
import { ClientSecretCredential } from "@azure/identity";
import { ingestSiri, siriConfigured, siriStore } from "./siri";

/**
 * Holds the AMQP connection to Dataudveksleren's SIRI-ET topics (Azure Service Bus). Each URL from the portal,
 * amqps://<namespace>/t-distribution-<dataset>/<subscription>, is one operator's feed. Sign-in is the
 * service account as an Entra ID client (tenant, service account id, its password); the SDK fetches and
 * renews the token.
 *
 * Messages wait on the subscription while nobody listens, so a restart catches up. Anything enqueued more
 * than three hours ago is dropped unread: by then its trips have run.
 *
 * Started from instrumentation.ts, once per server process. Only for a process that stays up: `next dev` or
 * `next start` on a machine of your own, never Vercel's functions (siriConfigured() is false there).
 */

const MAX_AGE_MS = 3 * 3600e3;

export function parseSiriUrl(url: string): { host: string; topic: string; subscription: string } | null {
  try {
    const u = new URL(url.trim());
    const parts = u.pathname.split("/").filter(Boolean);
    // .../<topic>/<subscription> or .../<topic>/subscriptions/<subscription>
    const topic = parts[0], subscription = parts[1] === "subscriptions" ? parts[2] : parts[1];
    if (!u.hostname || !topic || !subscription) return null;
    return { host: u.hostname, topic, subscription };
  } catch {
    return null;
  }
}

function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (Array.isArray(body)) return body.map(bodyText).join("");
  return "";
}

const g = globalThis as unknown as { __rejsnemtSiriListen?: Promise<void> };

export function startSiri(env: Record<string, string | undefined> = process.env): Promise<void> {
  if (!siriConfigured(env)) return Promise.resolve();
  return (g.__rejsnemtSiriListen ??= listen(env));
}

async function listen(env: Record<string, string | undefined>) {
  const s = siriStore();
  const credential = new ClientSecretCredential(env.SIRI_TENANT_ID!, env.SIRI_CLIENT_ID!, env.SIRI_CLIENT_SECRET!);
  const clients = new Map<string, ServiceBusClient>();
  const saved = new Map<string, number>();
  for (const url of env.SIRI_URLS!.split(/[\s,]+/).filter(Boolean)) {
    const target = parseSiriUrl(url);
    if (!target) {
      console.warn(`[siri] not an AMQP topic URL, skipped: ${url}`);
      continue;
    }
    let client = clients.get(target.host);
    if (!client) clients.set(target.host, (client = new ServiceBusClient(target.host, credential)));
    const receiver = client.createReceiver(target.topic, target.subscription, { receiveMode: "receiveAndDelete" });
    receiver.subscribe(
      {
        processMessage: async (m: ServiceBusReceivedMessage) => {
          const enq = m.enqueuedTimeUtc?.getTime() ?? Date.now();
          if (Date.now() - enq > MAX_AGE_MS) {
            s.stats.skippedOld++;
            return;
          }
          const xml = bodyText(m.body);
          // SIRI_SAVE_DIR keeps each feed's first 20 messages as XML, to look at what the feed really sends.
          if (env.SIRI_SAVE_DIR && (saved.get(target.topic) ?? 0) < 20) {
            const n = (saved.get(target.topic) ?? 0) + 1;
            saved.set(target.topic, n);
            fs.mkdirSync(env.SIRI_SAVE_DIR, { recursive: true });
            fs.writeFileSync(path.join(env.SIRI_SAVE_DIR, `${target.topic}-${String(n).padStart(2, "0")}.xml`), xml);
          }
          ingestSiri(xml, target.topic);
        },
        processError: async (e) => {
          s.stats.errors++;
          s.stats.lastError = `${target.topic}: ${e.error.message}`;
          console.warn(`[siri] ${target.topic}: ${e.error.message}`);
        },
      },
      { maxConcurrentCalls: 1 },
    );
    s.stats.connected.push(target.topic);
    console.log(`[siri] listening to ${target.topic}`);
  }
  // Log a line a minute, so the terminal shows whether it is flowing.
  let lastCount = 0;
  setInterval(() => {
    const n = s.stats.messages - lastCount;
    lastCount = s.stats.messages;
    console.log(`[siri] ${n} messages in the last minute, ${s.journeys.size} journeys held${s.stats.errors ? `, ${s.stats.errors} errors (last: ${s.stats.lastError})` : ""}`);
  }, 60e3).unref();
}
