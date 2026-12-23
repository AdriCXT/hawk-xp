/* Cloudflare Worker: nimmt Meldungen von der Website an und schickt sie
   über OneSignal als Push-Mitteilung an das Handy des anderen.
   Der geheime OneSignal-Schlüssel bleibt hier und ist auf der Website nicht sichtbar.

   Benötigte Variablen (Cloudflare → Worker → Settings → Variables and Secrets):
     ONESIGNAL_APP_ID   – OneSignal App ID                  (Text)
     ONESIGNAL_KEY      – OneSignal REST API Key             (Secret!)
     ROOM               – derselbe Raum-Name wie in index.html (Text)
     SITE               – https://adricxt.github.io/website-fuer-luis/   (Text)
     NAME_OWNER         – Adrian   (optional)
     NAME_GUEST         – Luis     (optional)
*/
const ORIGIN = "https://adricxt.github.io";
const recent = new Map();   // einfache Bremse gegen Spam (pro Worker-Instanz)

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    /* Live-Flugkarte: öffentliche OGN- und ADS-B-Daten für ganz Bayern */
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/ogn") {
      const B = { n: 50.65, s: 47.20, e: 13.95, w: 8.90 };
      const inB = a => a.lat <= B.n && a.lat >= B.s && a.lon <= B.e && a.lon >= B.w;
      const out = new Map(), r5 = x => Math.round(x * 1e5) / 1e5, r1 = x => Math.round(x * 10) / 10;
      const put = a => {
        if (!inB(a)) return;
        const k = a.hex || (a.src + a.reg + a.lat), o = out.get(k);
        if (!o) { out.set(k, a); return; }
        const [neu, alt] = a.age < o.age ? [a, o] : [o, a];        // frischere Position gewinnt, Details beider Quellen bleiben
        for (const f of ["call", "model", "sq"]) if (!neu[f] && alt[f]) neu[f] = alt[f];
        out.set(k, neu);
      };
      const ognXml = () => fetch(`https://live.glidernet.org/lxml.php?a=1&b=${B.n}&c=${B.s}&d=${B.e}&e=${B.w}&z=1`, { cf: { cacheTtl: 4 }, signal: AbortSignal.timeout(4500) }).then(r => { if (!r.ok) throw new Error(r.status); return r.text(); });
      const ogn = ognXml().catch(ognXml).then(xml => {
        for (const m of xml.matchAll(/<m a="([^"]+)"/g)) {
          const f = m[1].split(","), age = +f[6];
          if (!(age <= 3600)) continue;
          put({ src: "OGN", hex: (f[12] && f[12] !== "0") ? f[12].toLowerCase() : "", lat: +f[0], lon: +f[1], cn: f[2], reg: f[3], alt: +f[4], age, trk: +f[7], spd: +f[8], vs: +f[9], type: +f[10], rx: f[11] });
        }
      }).catch(() => {});
      /* Mitte Bayerns, 145 Seemeilen Umkreis – alles außerhalb des Rechtecks B fliegt oben wieder raus */
      const from = async u => { const r = await fetch(u, { cf: { cacheTtl: 4 }, signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(r.status); return r.json(); };
      /* adsb.lol erlaubt nur begrenzt viele Abfragen pro Tag – dann springt adsb.fi ein (gleiches Format) */
      const adsb = from("https://api.adsb.lol/v2/point/48.92/11.42/145").catch(() => from("https://opendata.adsb.fi/api/v3/lat/48.92/lon/11.42/dist/145")).then(j => {
        const cat = c => c === "B1" ? 1 : c === "A7" ? 3 : c === "A1" ? 8 : c === "B2" ? 11 : c === "B6" ? 13 : /^A[2-6]$/.test(c || "") ? 9 : 0;
        for (const a of (j.ac || [])) {
          if (typeof a.lat !== "number") continue;
          const alt = typeof a.alt_baro === "number" ? a.alt_baro * 0.3048 : (a.alt_geom || 0) * 0.3048, call = (a.flight || "").trim();
          put({ src: "ADS-B", hex: a.hex, lat: r5(a.lat), lon: r5(a.lon), cn: call, call, reg: a.r || call || a.hex, model: a.t || "", sq: a.squawk || "", alt: Math.round(alt), age: Math.round(a.seen_pos ?? a.seen ?? 0), trk: Math.round(a.track || a.true_heading || 0), spd: Math.round((a.gs || 0) * 1.852), vs: r1((a.baro_rate || 0) * 0.00508), type: cat(a.category), ground: a.alt_baro === "ground" });
        }
      }).catch(() => {});
      await Promise.all([ogn, adsb]);
      /* OGN meldet viele Jets anonym noch einmal: raus damit, wenn derselbe Flieger schon über ADS-B da ist oder die Meldung alt ist */
      const all = [...out.values()], known = all.filter(a => a.src === "ADS-B" && !a.ground);
      const twin = a => known.some(b => {
        const t = Math.abs((a.age || 0) - (b.age || 0)), max = 2 + (b.spd / 3600) * (t + 8);     // km, die er in der Zeit geflogen sein kann
        const dy = (a.lat - b.lat) * 111, dx = (a.lon - b.lon) * 111 * Math.cos(a.lat * Math.PI / 180), dt = Math.abs((a.trk - b.trk + 540) % 360 - 180);
        return Math.hypot(dx, dy) < max && Math.abs(a.alt - b.alt) < 400 && dt < 25;
      });
      const list = all.filter(a => !(a.src === "OGN" && !a.hex && (a.type === 0 || a.type === 9) && (a.age > 60 || twin(a))));
      return new Response(JSON.stringify({ t: Date.now(), area: "bayern", list }), { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "max-age=4" } });
    }
    /* Details zu einem Flieger (Start, Ziel, Airline, Typ) – erst beim Antippen, aus der freien Datenbank adsbdb.com */
    if (req.method === "GET" && url.pathname === "/flug") {
      const cs = (url.searchParams.get("cs") || "").toUpperCase(), hex = (url.searchParams.get("hex") || "").toLowerCase();
      let down = false;
      const get = async (ok, path) => {
        if (!ok) return null;
        try {
          const r = await fetch("https://api.adsbdb.com/v0/" + path, { cf: { cacheTtl: 3600, cacheEverything: true }, signal: AbortSignal.timeout(6000) });
          if (r.ok) return (await r.json()).response || null;
          if (r.status !== 404 && r.status !== 400) down = true;
        } catch { down = true; }
        return null;
      };
      const [c, h] = await Promise.all([
        get(/^[A-Z]{3}[0-9][A-Z0-9]{0,4}$/.test(cs), "callsign/" + cs),
        get(/^[0-9a-f]{6}$/.test(hex), "aircraft/" + hex)
      ]);
      const ap = x => x && typeof x.latitude === "number" ? { iata: x.iata_code || "", icao: x.icao_code || "", city: x.municipality || "", name: x.name || "", cc: x.country_iso_name || "", lat: x.latitude, lon: x.longitude } : null;
      const f = c && c.flightroute, ac = h && h.aircraft, from = f && ap(f.origin), to = f && ap(f.destination);
      return new Response(JSON.stringify({
        route: from && to && (f.midpoint || from.icao !== to.icao) ? { from, via: ap(f.midpoint), to } : null,
        airline: (f && f.airline && f.airline.name) || "",
        flight: (f && f.callsign_iata) || "",
        plane: ac ? { type: [ac.manufacturer, ac.type].filter(Boolean).join(" "), owner: ac.registered_owner || "" } : null,
        down
      }), { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": down ? "no-store" : "max-age=1800" } });
    }
    /* Flugverlauf des angetippten Fliegers (für Startzeit und geflogene Strecke) – wird nur durchgereicht, ausgewertet wird auf der Seite */
    if (req.method === "GET" && url.pathname === "/spur") {
      const hex = (url.searchParams.get("hex") || "").toLowerCase();
      const none = down => new Response(JSON.stringify({ trace: [], down }), { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": down ? "no-store" : "max-age=60" } });
      if (!/^[0-9a-f]{6}$/.test(hex)) return none(false);
      try {
        const r = await fetch("https://api.adsb.lol/1/trace/full/" + hex, { cf: { cacheTtl: 60, cacheEverything: true }, signal: AbortSignal.timeout(9000) });
        if (r.ok) return new Response(r.body, { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "max-age=60" } });
        return none(r.status !== 404);
      } catch { return none(true); }
    }
    if (req.method !== "POST") return new Response("Push-Relay läuft ✓", { headers: cors });

    let b;
    try { b = await req.json(); } catch { return new Response("bad request", { status: 400, headers: cors }); }
    if (!b || b.room !== env.ROOM || !["owner", "guest"].includes(b.from)) {
      return new Response("forbidden", { status: 403, headers: cors });
    }

    // max. 1 Mitteilung alle 3 Sekunden pro Absender
    const now = Date.now(), last = recent.get(b.from) || 0;
    if (now - last < 3000) return new Response("zu schnell", { status: 429, headers: cors });
    recent.set(b.from, now);

    const NAMES = { owner: env.NAME_OWNER || "Adrian", guest: env.NAME_GUEST || "Luis" };
    const who = NAMES[b.from], to = b.from === "owner" ? "guest" : "owner";

    let title, body;
    if (b.heart)                 { title = `${who} denkt an dich 💚`;        body = "Tipp, um ein Herz zurückzuschicken."; }
    else if (b.kind === "letter"){ title = `${who} hat einen Brief geöffnet ✉️`; body = "Öffnen, " + String(b.text || "").slice(0, 80); }
    else if (b.kind === "draw")  { title = `${who} hat dir etwas gemalt 🎨`; body = "Schau ins Notenblatt."; }
    else                         { title = `${who} hat dir geschrieben ♪`;   body = String(b.text || "").slice(0, 140) || "Schau ins Notenblatt."; }

    const r = await fetch("https://api.onesignal.com/notifications?c=push", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Key " + env.ONESIGNAL_KEY },
      body: JSON.stringify({
        app_id: env.ONESIGNAL_APP_ID,
        target_channel: "push",
        include_aliases: { external_id: [env.ROOM + "-" + to] },
        headings: { en: title, de: title },
        contents: { en: body, de: body },
        web_url: (/^https:\/\/adricxt\.github\.io\/[a-z0-9-]{1,40}\/$/.test(b.site || "") ? b.site : (env.SITE || ORIGIN)) + (b.heart ? "" : b.kind === "letter" ? "#m7" : "#m8")
      })
    });
    return new Response(await r.text(), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
  }
};
