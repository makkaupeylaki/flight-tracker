# Changi Board

A minimalist live flight board and aircraft tracker for Singapore Changi Airport (SIN), terminals 1–4, plus a
small board for Seletar Airport (XSP). Changi flights whose terminal isn't assigned yet show as "TBC".
It runs entirely on the Cloudflare free tier:

```
Worker cron (*/5)  ──► Changi GraphQL (every 2nd run) ──► normalise ──► hash ──► Workers KV (write only on change)
                   ──► Seletar items.json (every run) ──► normalise ──► hash ──┘     │
Pages (web/) ──► GET /api/board[?airport=xsp]  ◄─────────────────────────────────────┘
             ──► GET /api/traffic  ──► adsb.lol (backup: airplanes.live), cached ~10 s, never in KV
```

| Path | What |
| --- | --- |
| `worker/src/changi.js` | **All** Changi data-source logic (endpoint, headers, query, paging, normalisation; the API key comes from the `CHANGI_API_KEY` Worker secret). Swap this one file for the official developer-portal API later. |
| `worker/src/seletar.js` | Seletar (XSP) board: fetch with retries, normalise, one KV snapshot for yesterday/today/tomorrow. |
| `worker/src/traffic.js` | ADS-B proxy by map area or callsign (adsb.lol, falls back to airplanes.live). |
| `worker/src/index.js` | Cron handler, KV caching, `/api/board`, `/api/traffic`, CORS. |
| `worker/test/` | `npm test` — offline unit tests with a mocked upstream and in-memory KV. |
| `web/` | Static frontend (vanilla JS, Leaflet from cdnjs, OSM tiles). No build step. |
| `web/config.js` | The Worker URL the frontend calls. |
| `web/sw.js` | Service worker: installable app + offline fallback. App files are network-first (a deploy shows on the next load); the last good `/api/board` answer per URL is kept and served offline marked `offline: true`; aircraft positions and map tiles are never cached. Bump `VERSION` if the list of app files changes. |
| `web/icons/` | App icons (192/512, maskable 512, Apple touch 180) used by `manifest.webmanifest`. |

## API

- `GET /api/board` — today's board (SGT) from KV:
  `{ date, updatedAt, source, stale, error, dep: Flight[], arr: Flight[] }`.
  If the cron hasn't run yet it fetches live and seeds KV.
- `GET /api/board?date=yyyy-MM-dd` — another day (±7 days). Fetched live, cached ~5 min; falls back to KV.
- `GET /api/board?airport=xsp[&date=yyyy-MM-dd]` — Seletar, yesterday / today / tomorrow only, from the cron's KV
  snapshot: `{ airport: "XSP", date, updatedAt, source, stale, error, dep, arr }`. Same `Flight` fields where they
  apply (`t` is null), plus `apt: "XSP"`, `door` (departures, from GATE) and `belt` (arrivals). `status` is the
  airport's REM_BLI text as published (empty until it has one); `et`/`ets` is BEST_DATE_TIME (falling back to the
  actual, then estimated time when it's blank).
- `GET /api/traffic` — aircraft near Changi (used for the board's live dots):
  `{ source, at, area, ac: [{ hex, cs, reg, t, lat, lon, alt, gnd, gs, trk, sq }] }`.
- `GET /api/traffic?lat=&lon=&dist=` — aircraft around a map centre; `dist` in nautical miles, capped at 250.
  The centre and radius are rounded (grid of 0.1–0.5°, radius buckets 25–250 nm) so nearby requests share a cache entry.
- `GET /api/traffic?callsign=SIA322` — one flight wherever it is (`ac` is empty when no receiver sees it).

Traffic is fetched live (adsb.lol first; on any error, including its 429 rate limit, airplanes.live) and cached
only in Worker memory and via `Cache-Control: max-age=10`. It is never written to KV.

The Tracker also marks Seletar (WSSL / XSP) and lists aircraft within 5 nm of it from the same traffic response;
there's no separate route or departures board for Seletar.

`sq` is the transponder (squawk) code as broadcast, or null. The page's Standby view flags 7500, 7600 and 7700
only for airborne aircraft and only once the same code shows on two polls in a row; it's shown as a possible
emergency, never a confirmed one. The feed's own `emergency` field is ignored.

`Flight` fields: `fn` flight number, `al`/`an` airline code/name, `ap`/`city`/`cc` other airport,
`t` terminal, `d` date, `st`/`et`/`at` scheduled/estimated/actual HH:mm (`ets`/`ats` full timestamps),
`gate`, `row` (check-in), `belt`, `ac` aircraft type, `status` (friendly text), `raw` (raw status),
`gate_cur`/`gate_prev` (raw current/previous gate), `gate_was` (previous gate when it really changed, ignoring the
hold-room L/R suffix), `drop_door`, `pick_door`, `carpark`. Gate fields stay null until Changi publishes the gate.

## Deploy

Requires a Cloudflare account and `wrangler login` (or `CLOUDFLARE_API_TOKEN`).

```sh
cd worker
npm install

# 1. One-time: create the KV namespace and put its id in wrangler.toml
npx wrangler kv namespace create BOARD_KV
#    -> replace id = "000…000" under [[kv_namespaces]] with the printed id, commit it.

# 2. One-time: store the Changi API key as a Worker secret
npx wrangler secret put CHANGI_API_KEY   # never commit it; it is only read from env.CHANGI_API_KEY

# 3. Deploy the Worker (also registers the */5 cron)
npx wrangler deploy
#    -> note the URL, e.g. https://changi-board.<subdomain>.workers.dev

# 4. Point the frontend at it: edit web/config.js
#    window.CHANGI_API = "https://changi-board.<subdomain>.workers.dev";

# 5. Deploy the frontend to Pages
cd ..
npx wrangler pages deploy web --project-name changi-board
#    (or connect the GitHub repo in the Pages dashboard: build command empty, output directory "web")

# 6. Optional: lock CORS to the Pages origin
#    set ALLOWED_ORIGINS = "https://changi-board.pages.dev" in worker/wrangler.toml, redeploy the Worker.
```

Check it: `curl https://changi-board.<subdomain>.workers.dev/api/board | head -c 400`.

## Local development

Put `CHANGI_API_KEY=...` in `worker/.dev.vars` (git-ignored; copy `worker/.dev.vars.example`) before
`npm run dev`. Never commit it; it is only read from env.

```sh
cd worker && npm install && npm run dev        # Worker on http://localhost:8787
# trigger the cron: curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"
npx serve ../web                               # frontend; on localhost it calls :8787 automatically
npm test                                       # unit tests
```

## Free-tier budget

- **Subrequests:** a full day is ~500 flights per direction; the API allows `page_size` up to ~512, so a cron run
  makes ~4 upstream calls (cap 12; the limit is 50).
- **Seletar:** every 5 min the cron makes 6 calls (yesterday/today/tomorrow × dep/arr). The endpoint 404s at
  random for about a minute, so each call is retried twice, 12 s apart (kept under ~26 s per run); worst case 18
  subrequests. A day that still fails keeps its last good copy and is served as stale. Everything (the three days and
  the fetch/failure status) lives in one KV snapshot, so a run makes at most one write: only when its hash (flights
  plus which days failed) changes, or a 30 min heartbeat (~48–150 writes/day).
- **KV writes (1,000/day):** the board is written only when its hash changes, plus a heartbeat write at most every
  30 min so "last updated" stays honest. Worst case 144/day, plus a few around midnight and on status changes.
- **KV reads (100,000/day):** `/api/board` responses are memoised per isolate and cached at the edge for 30 s.
- **Worker requests (100,000/day):** an open page auto-refreshes `/api/board` and `/api/traffic` every 2 min while
  visible (the Tracker tab also polls `/api/traffic` every 15 s), plus whatever the refresh button is tapped for.
  That's about 1 request/min per board viewer, so roughly 70 people watching all day before hitting the limit;
  static Pages assets don't count.

## Upstream quirks (Changi GraphQL)

- `scheduled_date` is a cursor start, not a filter. With `prev: "true"` it returns the day *before*, so the Worker
  asks for `scheduled_date = D+1, prev = "true"` to get the whole of day D in one or two pages.
- The WAF requires browser-like `Origin`, `Referer` and `User-Agent` headers.
- The `x-api-key` is the public website key Changi's own site uses; it is kept in a Worker secret
  (`CHANGI_API_KEY`) so it is not in the repo.

## Caveats

- The Changi endpoint is **unofficial** and may change or start blocking without notice. On failure the Worker
  keeps serving the last KV copy and the board shows "data may be stale" next to "Last updated HH:MM SGT".
- adsb.lol and airplanes.live are community feeds; coverage and callsigns vary, and planes over oceans or remote
  areas often aren't seen ("Out of coverage"). Callsigns are matched to board flights through an ICAO→IATA airline
  map (SIA→SQ, TGW→TR, …), with a numeric-only fallback for unmapped carriers; the same map builds the callsign
  used to find a departed flight.
- adsb.lol rate-limits bursts (HTTP 429). airplanes.live may refuse requests (HTTP 403) from clients it doesn't
  know and asks developers to email contact@airplanes.live first, so the fallback may not work until you do.

Flight data: Changi Airport (changiairport.com). Aircraft positions: adsb.lol community ADS-B feed (backup: airplanes.live). Unofficial app.
