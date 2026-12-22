// vatscope's data on Cloudflare Workers: vatsim.py, the same answers. VATSIM's pilots, controllers, ATIS and flight
// plans from its public data feed (no key).
//
// VATSIM's feed rules (https://vatsim.dev/services/apis): find the feed's URLs through status.json, and don't fetch the
// feed more often than it updates (every 15 s). Each Cloudflare location fetches it at most once per 15 s for everyone
// there (its cache keeps it that long), and the controllers' positions (transceivers feed) at most once a minute.
import { type Ap, type Ctx, type Provider, atis, gcNm, pyRound } from "../../scope/worker/src";

const STATUS = "https://status.vatsim.net/status.json";
const FEED = "https://data.vatsim.net/v3/vatsim-data.json";
const TRANSCEIVERS = "https://data.vatsim.net/v3/transceivers-data.json";
const UA = { "User-Agent": "vatscope/1 (+https://github.com/kyleboas/vatscope)", Accept: "application/json" };
const FAC: Record<number, string> = { 1: "Center", 2: "Clearance", 3: "Ground", 4: "Tower", 5: "Approach", 6: "Center" };  // FSS shows as Center
const CALL = /^[A-Z0-9_-]{2,20}$/;

async function fetchJson(url: string, ttl: number): Promise<any> {
  const r = await fetch(url, { headers: UA, cf: { cacheTtl: ttl, cacheEverything: true }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

/** '2026-11-14T17:23:42.7819399Z' -> unix seconds */
function parseT(s: string | undefined): number {
  const t = Date.parse((s || "").slice(0, 19) + "Z");
  return Number.isFinite(t) ? t / 1000 : 0;
}

/** one value, fetched when asked for and at least `every` seconds old (after a failure, not again for 10 s). The last one
 *  answers meanwhile, unless it's over `max` seconds old (nobody asked this machine for a while): then the new one is waited for.
 *  The request that starts a fetch is kept alive until it's done (waitUntil): Cloudflare drops what an ended request left
 *  running, and the fetch would never finish, nor another start. One still not done after 12 s is given up on */
class Cached<T> {
  v: T | null = null; t = 0; err = ""; private tried = 0; private p?: Promise<void>;
  constructor(private every: number, private load: (c: Ctx) => Promise<T>, private max = Infinity) {}

  async get(c: Ctx): Promise<[T | null, number, string]> {
    const now = Date.now() / 1000;
    if (this.p && now - this.tried >= 12) this.p = undefined;
    if (!this.p && now - this.t >= this.every && now - this.tried >= 10) {
      this.tried = now;
      const p: Promise<void> = this.load(c).then(v => { this.v = v; this.t = Date.now() / 1000; this.err = ""; },
        e => { this.err = (e && e.name) || "Error"; }).finally(() => { if (this.p === p) this.p = undefined; });
      this.p = p;
      c.ctx.waitUntil(p);
    }
    if (this.p && (!this.v || now - this.t > this.max)) {     // (never on a fetch that hangs: the last answer, then)
      await Promise.race([this.p, new Promise<void>(ok => setTimeout(ok, this.v ? 2000 : 8000))]);
    }
    return [this.v, this.t, this.err];
  }
}

type Pilot = Record<string, any>;
type Feed = { pilots: Pilot[]; byId: Map<string, Pilot>; controllers: any[]; atis: any[]; users: number; stamp: string; at: number };

export class Live {
  private urls = new Cached(3600, async () => (await fetchJson(STATUS, 3600)).data || {});
  feed = new Cached<Feed>(15, c => this.loadFeed(c), 25);
  private tx = new Cached<Map<string, any[]>>(60, async c =>
    new Map((await fetchJson(await this.url(c, "transceivers", TRANSCEIVERS), 60)).map((x: any) => [x.callsign, x.transceivers || []])));
  private prev = new Map<string, [number, number]>();   // cid -> (time, altitude), for vertical speed between feed updates
  private iata?: Map<string, Ap>;
  private major?: Ap[];

  constructor(private c: () => Ctx) {}

  private async url(c: Ctx, kind: string, dflt: string): Promise<string> {
    const [u] = await this.urls.get(c);
    const opts: string[] = (u || {})[kind] || [];
    return opts.length ? opts[Math.floor(Math.random() * opts.length)] : dflt;
  }

  // ---------------------------------------------------------------- airports
  private async ix() {
    const ix = await this.c().data.index();
    if (!this.iata) {
      this.iata = new Map();
      for (const a of ix.all) if (a[1] && "LMS".includes(a[8]) && !this.iata.has(a[1].toUpperCase())) this.iata.set(a[1].toUpperCase(), a);
      this.major = ix.all.filter(a => "LM".includes(a[8]));
    }
    return ix;
  }

  /** a callsign's first part (KSFO, SFO, EGLL) -> the airport row, or null */
  private airport(byId: Map<string, Ap>, prefix: string): Ap | null {
    const p = prefix.toUpperCase();
    return byId.get(p) || (p.length === 3 && (byId.get("K" + p) || this.iata!.get(p))) || null;
  }

  private nearAirport(lat: number, lon: number, nm = 60): Ap | null {
    let best: Ap | null = null, bd = nm;
    for (const a of this.major!) {
      if (Math.abs(a[5] - lat) > 1.2) continue;
      const d = gcNm(lat, lon, a[5], a[6]);
      if (d < bd) { best = a; bd = d; }
    }
    return best;
  }

  // ---------------------------------------------------------------- pilots
  private async loadFeed(c: Ctx): Promise<Feed> {
    const d = await fetchJson(await this.url(c, "v3", FEED), 15);
    const { byId } = await this.ix();
    const pos = (icao: string) => { const a = byId.get(icao); return a ? [a[5], a[6]] : [null, null]; };
    const now = Date.now() / 1000, pilots: Pilot[] = [], prev = new Map<string, [number, number]>();
    for (const p of d.pilots || []) {
      const lat = p.latitude, lon = p.longitude;
      if (lat == null || lon == null) continue;
      const fp = p.flight_plan || {}, ts = parseT(p.last_updated) || now;
      const alt = Math.trunc(p.altitude || 0), gs = Math.trunc(p.groundspeed || 0);
      const cid = String(p.cid || p.callsign), old = this.prev.get(cid);
      let vs = 0;
      if (old && ts - old[0] >= 5) {
        vs = pyRound((alt - old[1]) / (ts - old[0]) * 60 / 50) * 50;
        if (Math.abs(vs) >= 8000) vs = 0;
      }
      prev.set(cid, !old || ts - old[0] >= 5 ? [ts, alt] : old);
      const ground = gs < 45 && Math.abs(vs) < 300;
      const dep = (fp.departure || "").toUpperCase(), arr = (fp.arrival || "").toUpperCase();
      const route = dep || arr ? [dep, ...pos(dep), arr, ...pos(arr)] : null;
      const typ = (fp.aircraft_short || "").toUpperCase();
      pilots.push({
        id: cid, cs: (p.callsign || "").trim() || "----", lat: pyRound(lat, 5), lon: pyRound(lon, 5),
        alt, gs, hdg: p.heading || 0, vs, ts, ground, air: !ground,
        type: typ, acName: fp.aircraft_faa || typ, livery: "", user: p.name || "",
        vo: p.cid ? `CID ${p.cid}` : "", away: false, route,
        reg: "", sq: p.transponder || "", emer: "", hex: "", cat: "",
        fp: Object.keys(fp).length ? { rules: fp.flight_rules || "", route: fp.route || "", alt: fp.altitude || "", remarks: fp.remarks || "" } : null,
      });
    }
    this.prev = prev;
    return { pilots, byId: new Map(pilots.map(p => [p.id, p])), controllers: d.controllers || [], atis: d.atis || [],
             users: (d.general || {}).unique_users || 0, stamp: (d.general || {}).update_timestamp || "",
             at: parseT((d.general || {}).update_timestamp) || now };
  }

  async area(lat: number, lon: number, nm: number) {
    const [v, t, err] = await this.feed.get(this.c());
    const dlat = nm / 60 + 0.1, out: Pilot[] = [];
    for (const a of v?.pilots || []) {
      if (Math.abs(a.lat - lat) > dlat) continue;
      const d = gcNm(lat, lon, a.lat, a.lon);
      if (d <= nm) { const { fp: _, ...rest } = a; out.push({ ...rest, dist: pyRound(d, 1) }); }
    }
    // t is when VATSIM made the feed, the same on every machine, so the page can tell a new answer from an older one
    return { ok: !!t, err, t: v?.at ?? t, src: "VATSIM", center: [pyRound(lat, 3), pyRound(lon, 3)], nm: pyRound(nm), aircraft: out };
  }

  private worldText?: [string, string];   // (the feed it was made from, its JSON): the same text for the same feed
  async everywhere(): Promise<string> {
    const [v, t] = await this.feed.get(this.c());
    const key = v ? v.stamp + v.at : "";
    if (this.worldText?.[0] === key) return this.worldText[1];
    const ac = (v?.pilots || []).map(a => [a.id, a.lat, a.lon, pyRound(a.hdg), a.gs, pyRound(a.alt / 100), Math.trunc(a.ts), a.cs, a.ground ? 1 : 0]);
    const text = JSON.stringify({ ok: !!t, t: v?.at ?? t, every: 15, src: "VATSIM", ac, est: [] });
    this.worldText = [key, text];
    return text;
  }

  async flight(fid: string) {
    const [v] = await this.feed.get(this.c());
    const a = v?.byId.get(fid);
    if (!a) return { ok: false };
    const fp = a.fp || {}, r = a.route;
    const pts = r ? [[r[0], r[1], r[2], "", ""], [r[3], r[4], r[5], "", ""]].filter(p => p[1] !== null) : [];
    return { ok: true, plan: { ifr: fp.rules === "I", pts: pts.length === 2 ? pts : [],
                               text: [r && r[0], fp.route, r && r[3]].filter(Boolean).join(" "), alt: fp.alt || "" },
             planErr: a.fp ? "" : "no flight plan filed" };
  }

  // ---------------------------------------------------------------- ATC and ATIS
  async atc() {
    const c = this.c(), [v, t, err] = await this.feed.get(c);
    if (!v) return { ok: false, err, atc: [] };
    const [[tx], { byId }] = await Promise.all([this.tx.get(c), this.ix()]);
    const out: any[] = [];
    for (const c of v.controllers) {
      let typ = FAC[c.facility];
      const cs = (c.callsign || "").toUpperCase();
      if (!typ || !CALL.test(cs) || (c.frequency || "").startsWith("199.998")) continue;   // observers and controllers not on a frequency
      if (typ === "Approach" && cs.endsWith("_DEP")) typ = "Departure";
      const parts = cs.split("_");
      let ap = this.airport(byId, parts[0]);
      const ts: any[] = tx?.get(c.callsign) || [];
      const lat = ts.length ? ts.reduce((s, x) => s + x.latDeg, 0) / ts.length : ap ? ap[5] : null;
      const lon = ts.length ? ts.reduce((s, x) => s + x.lonDeg, 0) / ts.length : ap ? ap[6] : null;
      if (typ !== "Center" && !ap && lat !== null) ap = this.nearAirport(lat, lon!);   // NCT_APP, SCT_APP...: the airport nearest its antenna
      if (typ !== "Center" && !ap) continue;
      out.push({ icao: ap && typ !== "Center" ? ap[0] : parts[0], type: typ, user: `${cs} ${c.frequency || ""}`.trim(),
                 name: c.name || "", lat, lon, since: parseT(c.logon_time) });
    }
    for (const a of v.atis) {
      const cs = (a.callsign || "").toUpperCase(), ap = this.airport(byId, cs.split("_")[0]);
      if (ap && !(a.frequency || "").startsWith("199.998")) {
        out.push({ icao: ap[0], type: "ATIS", user: `${cs} ${a.frequency || ""}`.trim(), name: a.name || "",
                   lat: ap[5], lon: ap[6], since: parseT(a.logon_time) });
      }
    }
    return { ok: true, err, t, atc: out, airports: this.atcAirports(v, out, byId) };
  }

  private atcAirports(v: Feed, atc: any[], byId: Map<string, Ap>) {
    const staffed = new Map<string, string[]>();
    for (const f of atc) {
      if (f.type !== "Center") (staffed.get(f.icao.toUpperCase()) || staffed.set(f.icao.toUpperCase(), []).get(f.icao.toUpperCase())!).push(f.type);
    }
    const inb = new Map<string, Pilot[]>();
    for (const a of v.pilots) {
      const d = a.route && a.route[3];
      if (d && staffed.has(d)) (inb.get(d) || inb.set(d, []).get(d)!).push(a);
    }
    const out: any[] = [];
    for (const [icao, types] of staffed) {
      const ap = byId.get(icao);
      const rows = (inb.get(icao) || []).map(a => ({
        id: a.id, cs: a.cs, type: a.type, alt: a.alt, gs: a.gs, ground: a.ground, lat: a.lat, lon: a.lon,
        nm: ap ? pyRound(gcNm(ap[5], ap[6], a.lat, a.lon)) : null,
      }));
      rows.sort((x, y) => (x.nm ?? 1e9) - (y.nm ?? 1e9));
      out.push({ icao, ap: ap || null, atc: [...new Set(types)], inbound: rows });
    }
    out.sort((x, y) => y.inbound.length - x.inbound.length || (x.icao < y.icao ? -1 : x.icao > y.icao ? 1 : 0));
    return out;
  }

  async airportAtis(icao: string) {
    const [[v], { byId }] = await Promise.all([this.feed.get(this.c()), this.ix()]);
    const out: any[] = [];
    for (const a of v?.atis || []) {
      const cs = (a.callsign || "").toUpperCase(), ap = this.airport(byId, cs.split("_")[0]);
      if (!ap || ap[0].toUpperCase() !== icao) continue;
      const kind = cs.includes("_D_") ? "dep" : cs.includes("_A_") ? "arr" : "combined";
      out.push({ type: kind, code: a.atis_code || "", text: (a.text_atis || []).join(" "), time: "" });
    }
    return out;
  }
}

export function provider(): Provider {
  let ctx: Ctx;
  const live = new Live(() => ctx);
  const use = <A extends unknown[], R>(fn: (...a: A) => R) => (c: Ctx, ...a: A) => { ctx = c; return fn(...a); };
  return {
    maxNm: 400,
    features: ["atc", "flight"],
    edge: { traffic: 2, world: 5 },           // VATSIM's data is public: an answer may be shared for a few seconds
    traffic: use((lat: number, lon: number, nm: number) => live.area(lat, lon, nm)),
    world: use(() => live.everywhere()),
    // the real METAR only (VATSIM flies in real-world weather; the ATIS shown is the controllers')
    // `fast` (a page's first ask): the controllers' ATIS alone, marked partial, when the METAR takes over 150 ms more; the
    // page then asks for all of it
    async atis(c, id, kw) {
      ctx = c;
      const real = atis(id, false, UA), mine = await live.airportAtis(id.toUpperCase());
      const d = kw.fast ? await Promise.race([real, new Promise<null>(ok => setTimeout(() => ok(null), 150))]) : await real;
      if (d) return { ...d, atis: mine };
      c.ctx.waitUntil(real);            // finished into the cache, for the ask that follows
      return { atis: mine, metar: null, partial: true };
    },
    endpoints: {
      atc: use(() => live.atc()),
      flight: (c: Ctx, s) => { ctx = c; return live.flight(s("id", 20)); },
    },
  };
}
