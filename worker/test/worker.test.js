import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { refreshBoard } from "../src/index.js";
import { normalise, sgtToday, addDays, gateBase, effectiveTs, fetchBoard } from "../src/changi.js";
import { makeKV, installCaches, makeCtx } from "./harness.js";
import { normaliseArea, normaliseCallsign, MAX_DIST_NM, fetchTraffic } from "../src/traffic.js";
import { normaliseXsp, refreshSeletar, xspUrl, XSP_KEY } from "../src/seletar.js";

installCaches();
const today = sgtToday();

function flight(fn, t, status = "Scheduled", date = today) {
  return {
    flight_number: fn, airline: fn.slice(0, 2), airline_details: { name: "Test Air", code: fn.slice(0, 2) },
    airport: "PVG", airport_details: { name: "Shanghai", code: "PVG", country_code: "CN" },
    terminal: t, scheduled_date: date, scheduled_time: "07:25",
    estimated_timestamp: `${date} 07:30`, actual_timestamp: null,
    display_gate: "C22", check_in_row: "3", display_belt: null, aircraft_type: "A359",
    flight_status: status, status_mapping: { listing_status_en: status, show_gate: true },
  };
}

function mockChangi(flights, { fail = false } = {}) {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("seletarairport.com")) return Response.json([]); // Seletar: tested separately
    calls++;
    if (fail) return new Response("blocked", { status: 403 });
    const q = JSON.parse(init.body).query;
    assert.match(q, /prev: "true"/);
    return Response.json({ data: { getFlights: { next_token: null, flights } } });
  };
  return () => calls;
}

test("normalise maps fields and hides gate when show_gate is false", () => {
  const f = normalise({ ...flight("SQ828", "3"), status_mapping: { listing_status_en: null, show_gate: false } });
  assert.equal(f.fn, "SQ828");
  assert.equal(f.city, "Shanghai");
  assert.equal(f.et, "07:30");
  assert.equal(f.gate, null);
  assert.equal(f.status, "Scheduled");
});

test("gate change ignores the hold-room L/R suffix and unpublished gates", () => {
  assert.equal(gateBase("f56l"), "F56");
  assert.equal(gateBase("A1"), "A1");
  const base = flight("SQ944", "3");
  const moved = normalise({ ...base, display_gate: "F54", current_gate: "F54", previous_gate: "F41" });
  assert.equal(moved.gate_was, "F41");
  const side = normalise({ ...base, display_gate: "F56", current_gate: "F56L", previous_gate: "F56R" });
  assert.equal(side.gate_was, null, "F56R -> F56L is the same gate for passengers");
  const hidden = normalise({ ...base, current_gate: "F54", previous_gate: "F41", status_mapping: { show_gate: false } });
  assert.equal(hidden.gate, null);
  assert.equal(hidden.gate_was, null);
  const arr = normalise({ ...base, display_gate: "F36", current_gate: null, previous_gate: "F56L",
    pick_up_door: "1-6 (Basement 1)", nearest_carpark: "Car Park 2A" });
  assert.equal(arr.gate_was, "F56");
  assert.equal(arr.pick_door, "1-6 (Basement 1)");
  assert.equal(arr.carpark, "Car Park 2A");
  assert.equal(normalise({ ...base, drop_off_door: "3" }).drop_door, "3");
});

test("board is sorted by the displayed (estimated, else scheduled) time", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const at = (fn, st, ets) => ({ ...flight(fn, "1"), scheduled_time: st, estimated_timestamp: ets });
  mockChangi([
    at("SQ1", "07:00", `${today} 09:10`),          // retimed later
    at("SQ2", "08:00", null),                      // no estimate
    at("SQ3", "08:30", `${today} 08:20`),          // a little early
    at("SQ4", "00:05", `${addDays(today, -1)} 23:50`), // estimate on the previous day
  ]);
  const { board } = await refreshBoard(env, today);
  assert.deepEqual(board.dep.map((f) => f.fn), ["SQ4", "SQ2", "SQ3", "SQ1"]);
  assert.equal(effectiveTs({ d: today, st: "08:00", ets: null }), `${today} 08:00`);
});

test("traffic areas are validated, rounded for caching and capped at 250 nm", () => {
  assert.deepEqual(normaliseArea(null, null, null), { lat: 1.4, lon: 104, dist: 50 });
  const a = normaliseArea("51.4712", "-0.4543", "40");
  assert.equal(a.lat, 51.5); assert.equal(a.lon, -0.5); assert.ok(a.dist >= 40);
  assert.equal(normaliseArea("10", "100", "900").dist, MAX_DIST_NM);
  assert.equal(normaliseArea("10", "370", "30").lon, 10, "panned past the antimeridian wraps");
  assert.throws(() => normaliseArea("95", "0", "10"), /lat/);
  assert.throws(() => normaliseArea("1", "1", "-5"), /dist/);
  assert.equal(normaliseCallsign(" sia 322 "), "SIA322");
  assert.throws(() => normaliseCallsign("SIA-322!"), /callsign/);
});

test("traffic: area and callsign lookups, fallback to airplanes.live, never KV", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const ctx = makeCtx();
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).includes("adsb.lol")) return new Response("rate limit exceeded", { status: 429 });
    return Response.json({ ac: [{ hex: "76cd7a", flight: "SIA322  ", lat: 30, lon: 60, alt_baro: 38000, gs: 520, track: 305 }] });
  };
  const area = await (await worker.fetch(new Request("https://x/api/traffic?lat=30.02&lon=60.01&dist=200"), env, ctx)).json();
  assert.equal(area.source, "airplanes.live");
  assert.equal(area.ac[0].cs, "SIA322");
  assert.deepEqual(area.area, { lat: 30, lon: 60, dist: 250 });
  assert.match(seen[0], /api\.adsb\.lol\/v2\/lat\/30\/lon\/60\/dist\/250/);
  assert.match(seen[1], /api\.airplanes\.live\/v2\/point\/30\/60\/250/);

  const cs = await (await worker.fetch(new Request("https://x/api/traffic?callsign=sia322"), env, ctx)).json();
  assert.equal(cs.callsign, "SIA322");
  assert.equal(cs.ac.length, 1);
  assert.ok(seen.some((u) => u.endsWith("/v2/callsign/SIA322")));

  assert.equal((await worker.fetch(new Request("https://x/api/traffic?lat=abc"), env, ctx)).status, 400);
  assert.equal(env.BOARD_KV.writes, 0, "traffic must never be written to KV");
});

test("one bad flight (null airport_details + GraphQL error) doesn't fail the board", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const good = flight("SQ1", "1");
  const bad = { ...flight("E97176", "1"), airport: "NLU", airport_details: null };
  globalThis.fetch = async () => Response.json({
    data: { getFlights: { next_token: null, flights: [good, bad, null] } },
    errors: [{ message: "Cannot return null for non-nullable type: 'String' within parent 'AirportDetail' (/getFlights/flights[1]/airport_details/name)", path: ["getFlights", "flights", 1, "airport_details", "name"] }],
  });
  const { board } = await refreshBoard(env, today);
  assert.deepEqual(board.dep.map((f) => f.fn).sort(), ["E97176", "SQ1"]);
  assert.equal(board.dep.find((f) => f.fn === "E97176").city, "NLU", "city falls back to the airport code");
});

test("if a bad airport voids the whole page, retry without airport_details", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const queries = [];
  globalThis.fetch = async (url, init) => {
    const q = JSON.parse(init.body).query;
    queries.push(q);
    if (q.includes("airport_details")) {
      return Response.json({ data: { getFlights: null }, errors: [{ message: "Cannot return null for non-nullable type: 'String' within parent 'AirportDetail'" }] });
    }
    return Response.json({ data: { getFlights: { next_token: null, flights: [{ ...flight("SQ1", "1"), airport_details: undefined }] } } });
  };
  const { board } = await refreshBoard(env, today);
  assert.equal(board.dep[0].city, "PVG");
  assert.ok(queries.some((q) => !q.includes("airport_details")), "retried without airport_details");
});

test("other dates: Changi failure serves the last good board, flagged stale", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const tmrw = addDays(today, 2); // a date no other test has cached
  globalThis.fetch = async () => Response.json({ data: { getFlights: { next_token: null, flights: [flight("SQ7", "2", "Scheduled", tmrw)] } } });
  const ok = await (await worker.fetch(new Request(`https://x/api/board?date=${tmrw}`), env, makeCtx())).json();
  assert.equal(ok.stale, false);
  // Expire the 5-minute cache, then make Changi fail.
  const realNow = Date.now; Date.now = () => realNow() + 10 * 60e3;
  try {
    globalThis.fetch = async () => new Response("down", { status: 503 });
    const res = await worker.fetch(new Request(`https://x/api/board?date=${tmrw}`), env, makeCtx());
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.stale, true);
    assert.equal(body.dep[0].fn, "SQ7");
  } finally { Date.now = realNow; }
});

test("addDays crosses month boundaries", () => {
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
  assert.equal(addDays("2026-01-01", -1), "2025-12-31");
});

test("cron writes KV only when the board changes; keeps T4 and unassigned, drops unknown terminals and other dates", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const ctx = makeCtx();
  mockChangi([
    flight("SQ1", "1"), flight("SQ4", "4"), flight("SQ5", ""), flight("SQ6", "9"),
    flight("SQ9", "2", "Scheduled", addDays(today, -1)),
  ]);
  await worker.scheduled({}, env, ctx); await ctx.drain();
  const w1 = env.BOARD_KV.writes;
  await worker.scheduled({}, env, ctx); await ctx.drain();
  assert.equal(env.BOARD_KV.writes, w1, "unchanged data must not write");
  const board = JSON.parse(env.BOARD_KV.store.get(`board:${today}`));
  assert.deepEqual(board.dep.map((f) => f.fn), ["SQ1", "SQ4", "SQ5"]);
  assert.deepEqual(board.dep.map((f) => f.t), ["1", "4", null]);
  assert.ok(!("t_raw" in board.dep[0]));

  mockChangi([flight("SQ1", "1", "Boarding")]);
  await worker.scheduled({}, env, ctx); await ctx.drain();
  assert.equal(env.BOARD_KV.writes, w1 + 1);
});

test("on upstream failure /api/board serves stale KV data", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const ctx = makeCtx();
  mockChangi([flight("SQ1", "1")]);
  await refreshBoard(env, today);
  mockChangi([], { fail: true });
  await worker.scheduled({}, env, ctx); await ctx.drain();
  assert.equal(JSON.parse(env.BOARD_KV.store.get("status")).ok, false);
  const today_ = await (await worker.fetch(new Request("https://x/api/board"), env, ctx)).json();
  assert.equal(today_.stale, true);
  assert.match(today_.error, /403/);
  assert.equal(today_.dep[0].fn, "SQ1");
  const res = await worker.fetch(new Request(`https://x/api/board?date=${addDays(today, 1)}`), env, ctx);
  assert.equal(res.status, 502, "no KV copy for tomorrow -> 502");
});

test("rejects bad dates and unknown paths", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const ctx = makeCtx();
  assert.equal((await worker.fetch(new Request("https://x/api/board?date=nope"), env, ctx)).status, 400);
  assert.equal((await worker.fetch(new Request("https://x/nope"), env, ctx)).status, 404);
  const opt = await worker.fetch(new Request("https://x/api/board", { method: "OPTIONS" }), env, ctx);
  assert.equal(opt.headers.get("access-control-allow-origin"), "*");
});

test("traffic passes the squawk through and drops the feed's emergency field", async () => {
  globalThis.fetch = async () => Response.json({ ac: [
    { hex: "76cd01", flight: "SIA322  ", lat: 1.4, lon: 104.1, alt_baro: 31000, gs: 450, track: 90, squawk: "7700", emergency: "general" },
    { hex: "76cd02", flight: "SIA9", lat: 1.3, lon: 103.9, alt_baro: "ground", squawk: "7500" },
    { hex: "76cd03", lat: 1.2, lon: 103.8, alt_baro: 5000, squawk: 7600 },
    { hex: "76cd04", lat: 1.2, lon: 103.8, alt_baro: 5000, squawk: "79a1" },
    { hex: "76cd05", lat: 1.2, lon: 103.8, alt_baro: 5000 },
  ] });
  const { ac } = await fetchTraffic({ lat: 1.4, lon: 104, dist: 25 });
  assert.deepEqual(ac.map((a) => a.sq), ["7700", "7500", null, null, null]);
  assert.equal(ac[0].cs, "SIA322");
  assert.equal(ac[1].gnd, true);
  assert.ok(!("emergency" in ac[0]));
});

// ---------------------------------------------------------------- Seletar

function xspRow(fnr, std, extra = {}) {
  return {
    STD_DATE_TIME: `${std}:00`, BEST_DATE_TIME: "", ETD_DATE_TIME: "", ATD_DATE_TIME: "",
    FNR: fnr, CITY: "Subang", CITY_CODE: "SZB", COUNTRY: "", FLIGHT_TYPE: "D",
    AIRLINE: "Firefly", AIRLINE_CODE: "FY", GATE: "DOOR A", BELT: "", REM_BLI: "", ...extra,
  };
}

/** Mock the Seletar site: `byUrl(type, date)` returns rows, a status number, or throws. */
function mockSeletar(byUrl) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    seen.push({ url: String(url), ua: init && init.headers && init.headers["User-Agent"] });
    const type = u.searchParams.get("flightType");
    const d = u.searchParams.get("from").slice(0, 8);
    const date = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    const out = byUrl(type, date, seen.length);
    if (typeof out === "number") return new Response("Not found", { status: out });
    return Response.json(out);
  };
  return seen;
}

test("seletar: rows map to the board's Flight shape", () => {
  const dep = normaliseXsp(xspRow("FY 3131", "2026-11-09 16:35", {
    BEST_DATE_TIME: "2026-11-09 16:56:00", ATD_DATE_TIME: "2026-11-09 16:56:00", REM_BLI: "Departed", GATE: "DOOR B",
  }), "dep");
  assert.deepEqual(
    { fn: dep.fn, al: dep.al, an: dep.an, city: dep.city, ap: dep.ap, d: dep.d, st: dep.st, et: dep.et, ets: dep.ets, door: dep.door, status: dep.status, apt: dep.apt, t: dep.t },
    { fn: "FY3131", al: "FY", an: "Firefly", city: "Subang", ap: "SZB", d: "2026-11-09", st: "16:35", et: "16:56", ets: "2026-11-09 16:56", door: "Door B", status: "Departed", apt: "XSP", t: null },
  );
  const arr = normaliseXsp(xspRow("FY 3132", "2026-11-09 18:30", { ATD_DATE_TIME: "2026-11-09 18:30:00", BELT: "2", REM_BLI: "Landed", GATE: "" }), "arr");
  assert.equal(arr.ets, "2026-11-09 18:30", "blank BEST falls back to the actual time");
  assert.equal(arr.belt, "2");
  assert.equal(arr.door, null);
  assert.equal(normaliseXsp(xspRow("FY 1", "2026-11-10 08:30"), "dep").status, "", "no status yet stays empty");
  assert.equal(normaliseXsp({ FNR: "FY 1" }, "dep"), null, "no scheduled time -> dropped");
  assert.equal(xspUrl("A", "2026-11-10"), "https://www.seletarairport.com/content/seletarAirport/flightInfo/items.json?flightType=A&from=20261110000000&to=20261110235959");
});

test("seletar: retries random 404s, sends a User-Agent, covers yesterday/today/tomorrow", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const tries = new Map();
  const seen = mockSeletar((type, date) => {
    const k = `${type}${date}`;
    tries.set(k, (tries.get(k) || 0) + 1);
    if (date === today && tries.get(k) < 3) return 404; // flaky twice, then fine
    return [xspRow(type === "D" ? "FY 3123" : "FY 3122", `${date} 08:30`)];
  });
  const r = await refreshSeletar(env, { backoffMs: 0 });
  assert.deepEqual(r.failed, []);
  assert.equal(r.written, true);
  assert.deepEqual(r.dates, [addDays(today, -1), today, addDays(today, 1)]);
  assert.equal(tries.get(`D${today}`), 3);
  assert.ok(seen.every((s) => s.ua && s.ua.length > 0), "User-Agent must be non-empty");
  assert.ok(seen.every((s) => s.url.startsWith("https://www.seletarairport.com/")));
  const snap = JSON.parse(env.BOARD_KV.store.get(XSP_KEY));
  assert.equal(snap.days[today].dep[0].fn, "FY3123");
  assert.equal(snap.days[today].arr[0].fn, "FY3122");
  assert.deepEqual(snap.status, { ok: true });
  assert.deepEqual([...env.BOARD_KV.store.keys()], [XSP_KEY], "Seletar uses one KV key");

  const w = env.BOARD_KV.writes;
  await refreshSeletar(env, { backoffMs: 0 });
  assert.equal(env.BOARD_KV.writes, w, "unchanged data must not write");
});

test("seletar: still failing after retries keeps the last good snapshot, flagged stale", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const ctx = makeCtx();
  mockSeletar((type, date) => [xspRow("FY 3125", `${date} 09:10`, { REM_BLI: "Gate Open" })]);
  await refreshSeletar(env, { backoffMs: 0 });

  let calls = 0;
  mockSeletar(() => { calls++; return 404; });
  const r = await refreshSeletar(env, { backoffMs: 0 });
  assert.equal(calls, 18, "6 lists x 3 attempts");
  assert.equal(r.failed.length, 3);
  assert.equal(r.written, true, "the failure is a change: one write");
  const failing = JSON.parse(env.BOARD_KV.store.get(XSP_KEY));
  assert.equal(failing.status.ok, false);
  assert.equal(failing.days[today].dep[0].status, "Gate Open", "last good copy kept");

  const body = await (await worker.fetch(new Request("https://x/api/board?airport=xsp"), env, ctx)).json();
  assert.equal(body.airport, "XSP");
  assert.equal(body.stale, true);
  assert.match(body.error, /404/);
  assert.equal(body.dep[0].fn, "FY3125");
  assert.equal(body.dep[0].status, "Gate Open");

  // Recovers: status flips back to ok (one write), data served fresh.
  mockSeletar((type, date) => [xspRow("FY 3125", `${date} 09:10`, { REM_BLI: "Boarding" })]);
  await refreshSeletar(env, { backoffMs: 0 });
  assert.equal(JSON.parse(env.BOARD_KV.store.get(XSP_KEY)).status.ok, true);
});

test("seletar: at most one KV write per run, only on change, plus a 30 min heartbeat", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const ok = (status) => mockSeletar((type, date) => [xspRow("FY 3127", `${date} 11:20`, { REM_BLI: status })]);
    const run = async () => { const w = env.BOARD_KV.writes; await refreshSeletar(env, { backoffMs: 0 }); return env.BOARD_KV.writes - w; };
    const step = async (min) => { clock += min * 60e3; return run(); };

    ok("");
    assert.equal(await run(), 1, "first run seeds the snapshot");
    assert.equal(await step(5), 0, "unchanged: no write");
    ok("Gate Open");
    assert.equal(await step(5), 1, "a status change: one write");
    mockSeletar(() => 404);
    assert.equal(await step(5), 1, "starts failing: one write (status in the snapshot)");
    assert.equal(await step(5), 0, "still failing the same way: no write");
    mockSeletar((type, date) => (date === today ? 404 : [xspRow("FY 3127", `${date} 11:20`, { REM_BLI: "Gate Open" })]));
    assert.equal(await step(5), 1, "a different set of failed days: one write");
    assert.equal(JSON.parse(env.BOARD_KV.store.get(XSP_KEY)).status.dates.join(), today);
    ok("Gate Open");
    assert.equal(await step(5), 1, "recovers: one write");
    assert.equal(await step(5), 0);
    assert.equal(await step(26), 1, "30 min since the last write: heartbeat");
    assert.equal(await step(5), 0);
    assert.deepEqual([...env.BOARD_KV.store.keys()], [XSP_KEY]);
  } finally { Date.now = realNow; }
});

test("seletar API: only yesterday/today/tomorrow; an empty day is fine", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  mockSeletar((type, date) => (date === addDays(today, 1) ? [] : [xspRow("FY 3127", `${date} 11:20`)]));
  await refreshSeletar(env, { backoffMs: 0 });
  const bad = await worker.fetch(new Request(`https://x/api/board?airport=xsp&date=${addDays(today, 3)}`), env, makeCtx());
  assert.equal(bad.status, 400);
  const tmrw = await (await worker.fetch(new Request(`https://x/api/board?airport=xsp&date=${addDays(today, 1)}`), env, makeCtx())).json();
  assert.deepEqual([tmrw.dep.length, tmrw.arr.length, tmrw.stale], [0, 0, false]);
  assert.equal((await worker.fetch(new Request("https://x/api/board?airport=lhr"), env, makeCtx())).status, 400);
});

test("cron: Seletar every 5 min, Changi only on the 10-minute runs", async () => {
  const env = { BOARD_KV: makeKV(), CHANGI_API_KEY: "test-key" };
  let changi = 0, xsp = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("seletarairport.com")) { xsp++; return Response.json([]); }
    changi++;
    return Response.json({ data: { getFlights: { next_token: null, flights: [] } } });
  };
  const at = (min) => Date.UTC(2026, 10, 10, 3, min);
  let ctx = makeCtx(); await worker.scheduled({ scheduledTime: at(5) }, env, ctx); await ctx.drain();
  assert.deepEqual([changi, xsp], [0, 6]);
  ctx = makeCtx(); await worker.scheduled({ scheduledTime: at(10) }, env, ctx); await ctx.drain();
  assert.ok(changi > 0);
  assert.equal(xsp, 12);
});

// ---------------------------------------------------------------- API key (Worker secret)

test("fetchBoard: without CHANGI_API_KEY it throws a clear error and makes no request", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("must not be called"); };
  for (const env of [{}, { CHANGI_API_KEY: "" }]) {
    await assert.rejects(fetchBoard(today, env), /CHANGI_API_KEY secret is not set/);
  }
  assert.equal(calls, 0);
});

test("fetchBoard: the x-api-key header is env.CHANGI_API_KEY", async () => {
  const keys = [];
  globalThis.fetch = async (url, init) => {
    keys.push(new Headers(init.headers).get("x-api-key"));
    return Response.json({ data: { getFlights: { next_token: null, flights: [flight("SQ1", "3")] } } });
  };
  await fetchBoard(today, { CHANGI_API_KEY: "test-key" });
  assert.ok(keys.length >= 2, "one request per direction at least");
  assert.ok(keys.every((k) => k === "test-key"));
});
