# Afsted

A personal journey planner for Zealand. It's a web app you add to your phone's home screen.

- **Route planning** runs on Rejseplanen's public GTFS timetable using our own planner (RAPTOR), so searches don't use API calls.
- **Live delays** come from Rejseplanen API 2.0, only for trips you're looking at, and are cached for 30 seconds.
- **Live map** (Mapbox) shows buses and trains moving along their routes. Each position is *estimated* from the timetable plus the latest known delay, the same way Google Maps does it for most operators.
- **Fare zones**: the **Zoner** button on every map shows DOT's fare zones east of Storebælt, in one blue like DOT's zone map (zones 1–99 a little stronger than 100–199 and 200+), with each zone's number (and name when zoomed in). The app remembers whether it's on. A trip shows how many zones it costs and which zones it passes through, highlighted on its map.

## Deploy to Vercel (free Hobby plan)

1. Push this folder to a new **private** GitHub repo.
2. In Vercel: **Add New → Project → Import** the repo. The defaults are fine.
3. Add these under **Settings → Environment Variables**:

   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_MAPBOX_TOKEN` | Your Mapbox public token (`pk.…`). In Mapbox, restrict it to your Vercel URL. |
   | `APP_PASSCODE` | Any code. Locks the app so others can't use up your API quota. |
   | `REJSEPLANEN_API_KEY` | From Rejseplan Labs once approved. Leave empty until then. |
   | `REJSEPLANEN_API_BASE` | The API 2.0 base URL shown on Labs (default `https://www.rejseplanen.dk/api`). |
   | `MOCK_REALTIME` | `1` to show fake delays while you wait for the key. Remove it once the key is in. |

4. Deploy. The build downloads the timetable, filters it to Zealand and bakes it into the app (takes a few minutes). It also downloads the fare zones.
5. On your phone, open the URL → Share → **Add to Home Screen**.

### Keep the timetable fresh

The timetable file only covers a few months, so it's rebuilt on every deploy. To redeploy weekly:

1. Vercel → Settings → Git → **Deploy Hooks** → create one and copy the URL.
2. GitHub repo → Settings → Secrets → Actions → add `VERCEL_DEPLOY_HOOK` with that URL.

The included workflow (`.github/workflows/refresh-timetable.yml`) then redeploys every Monday at night.

## Run locally

```bash
pnpm install
pnpm dev                   # downloads and builds the real timetable the first time (a few minutes)
pnpm gtfs:sample           # optional: small fake network for quick testing instead
pnpm zones                 # re-download the fare zones (otherwise refreshed when 30 days old)
pnpm test                  # planner, vehicle position and fare zone checks
```

`/api/status` shows the timetable date range and today's API call count (or the SIRI-ET feed's figures).

## Live delays from the SIRI-ET feed (local server only)

Rejseplanen publishes every operator's live predictions and cancellations as SIRI-ET on Vejdirektoratet's
[Dataudveksleren](https://du-portal-ui.dataudveksler.app.vd.dk/), free and without the API key. It arrives as an
Azure Service Bus stream (AMQP) that something must stay connected to, so it works with `pnpm dev` or `pnpm start`
on your own machine, not on Vercel (the listener never starts there).

1. Log in to Dataudveksleren with MitID. Under Profil → Servicekonti, create a service account and keep its password:
   it can't be recovered.
2. Subscribe the service account to the realtime datasets you want: "Realtime data for Movia" (788),
   "DSB S-trains" (801), "DSB" (785), "Lokaltog on Zealand" (799) and "Öresundståg and Skånetrafiken" (800).
   Each subscription shows a Tenant ID, a Service Account ID and an AMQP URL. There is no feed for the Metro
   or the Letbane.
3. Put them in `.env.local` (see `.env.example`): `SIRI_TENANT_ID`, `SIRI_CLIENT_ID` (the service account ID),
   `SIRI_CLIENT_SECRET` (its password) and `SIRI_URLS` (the AMQP URLs, comma-separated).
4. `pnpm siri:check -- 15` listens for 15 minutes and reports messages per feed, how many journeys were
   matched to a timetable trip, and how close the predictions came to the actual times, next to the timetable.
5. `pnpm dev`: the server log prints a `[siri]` line a minute, and `/api/status` shows the same figures.

`lib/siri.ts` matches a feed journey to a timetable trip by stop number, scheduled time and line, and gives a
departure the delay at its own stop. A trip the feed has no prediction for stays "Planlagt", never "Til tiden".
Messages wait on the subscription while the server is off, so a restart catches up (up to three hours back).

## When the Rejseplanen key arrives

Everything API-specific lives in `lib/realtime.ts`. It calls `location.nearbystops` (to find Rejseplanen's stop ID for a station) and `departureBoard` (one call returns delays for every departure at a station), then matches each departure to our timetable by line name and scheduled time.

The field names follow Rejseplanen's HAFAS-based API 2.0, but they haven't been checked against a real response yet. If delays don't show up, compare one raw `departureBoard` response with `lineNames()` and `refreshStation()` and adjust them.

A daily safety cap (`RT_DAILY_LIMIT`, default 1500 calls) keeps you inside the free 50,000 calls/month.

**Worth checking:** if your API access includes a vehicle-position service, those positions can replace the estimates in `lib/vehicle-position.ts`.

## Fare zones

`scripts/build-zones.ts` downloads the 211 DOT zones from Movia's public ArcGIS layer (`Hosted/Takstzoner`), keeps the ones valid today, simplifies them and writes `public/data/zones.geojson` (about 0.25 MB). Each zone also lists its neighbours, for DOT's ring pricing. The map loads that file the first time someone turns the zone view on. If the download fails, the build still succeeds: it keeps the previous file if there is one, and otherwise the map says the zone map couldn't be loaded. Set `ZONES_URL` to use another source, or run `tsx scripts/build-zones.ts --file zones.geojson` with a local file.

A trip's zone price (`lib/zones.ts`) follows DOT's rules:
- **Single and app tickets:** priced by the farthest ring around the start zone that the route reaches, including zones it only passes through. Never fewer than 2 zones.
- **Rejsekort:** priced by the ring distance from the check-in zone to the check-out zone.

Only rides count, not walks. Where a route crosses water between zones (bridges, ferries), that crossing counts as one step. These are estimates. A stop on a zone border can count as either zone, which is handled by ignoring the first and last 150 m of each ride. Journeys of 9 or more zones use separate DOT rules that aren't modelled.

## Coverage

`scripts/build-gtfs.ts` keeps every trip that stops at least once on Zealand (incl. Lolland-Falster and Møn). It keeps the whole trip, so IC trains to Odense/Aarhus and Øresund trains to Malmö still work. Change `BBOX` to widen it.
