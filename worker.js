// Blind test: serveur (Cloudflare Worker + Durable Object)
import { DurableObject } from "cloudflare:workers";
import { judgeSong, norm } from "./matcher.js";
// manche « Films / Séries » : une seule réponse (le nom de l'œuvre)
const isOne = (m) => !!m && (m.label2 || "Artiste") !== "Artiste" && !m.both;
const jm = (m) => (m && m.both && (m.label2 || "Artiste") !== "Artiste" ? "both" : isOne(m)); // mode de correction

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const APP_V = "2026-12-21-13h"; // ⚠️ à changer à chaque publication (même valeur dans public/index.html)
const defaultSetup = () => ({
  name: "Blind test",
  codes: { anim: null, dj: null },
  aides: [], // 🧑‍⚖️ arbitres : { n: nom, c: code, t: équipes (« 1-5 », « 6,7 », vide = toutes) }
  baseUrl: "",
  scoring: { title: 1, artist: 2 },
  extractSec: 10,
  defs2: true,
  answerSec: 15,
  defs3: true,
  teamNames: true,
  teams: [],
  manches: [],
});
const defaultGame = () => ({ status: "setup", runId: 0, m: 0, k: 0, started: false, phaseStart: 0, states: [], showRanking: false });

// ---- Extraits musicaux (30 s) : Apple (iTunes) puis Deezer en secours
const UA = { "user-agent": "Mozilla/5.0 (blindtest amicale)" };
async function getJson(u, ttl) {
  const r = await fetch(u, { headers: UA, cf: ttl === 0 ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: ttl || 3600, cacheEverything: true } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
// L'adresse de lecture passe par notre serveur (/api/audio) : les liens Deezer expirent vite,
// le serveur va chercher un lien neuf à chaque lecture.
const audioPath = (s, id) => "/api/audio?s=" + s + "&id=" + id;
const itItem = (x) => x && x.previewUrl ? { s: "it", id: String(x.trackId), t: x.trackName, a: x.artistName, img: (x.artworkUrl100 || "").replace("100x100", "200x200"), url: audioPath("it", x.trackId) } : null;
const dzItem = (x) => x && x.preview ? { s: "dz", id: String(x.id), t: x.title, a: (x.artist || {}).name || "", img: (x.album || {}).cover_medium || "", url: audioPath("dz", x.id) } : null;
async function audio(request, url) {
  const s = url.searchParams.get("s"), id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
  if (!id || (s !== "dz" && s !== "it")) return new Response("introuvable", { status: 404 });
  let src = "";
  try {
    if (s === "dz") src = (await getJson("https://api.deezer.com/track/" + id, 0)).preview || "";
    else src = (((await getJson("https://itunes.apple.com/lookup?country=FR&id=" + id)).results || [])[0] || {}).previewUrl || "";
  } catch (e) { src = ""; }
  if (!/^https?:\/\//.test(src)) return new Response("extrait indisponible", { status: 404 });
  const h = { "user-agent": UA["user-agent"] }; const range = request.headers.get("range"); if (range) h.range = range;
  const up = await fetch(src, { headers: h });
  if (!up.ok && up.status !== 206) return new Response("extrait indisponible", { status: 502 });
  const out = new Headers();
  ["content-type", "content-length", "content-range", "accept-ranges"].forEach((k) => { const v = up.headers.get(k); if (v) out.set(k, v); });
  if (!out.get("content-type")) out.set("content-type", "audio/mpeg");
  if (!out.get("accept-ranges")) out.set("accept-ranges", "bytes");
  out.set("cache-control", "private, max-age=600");
  return new Response(up.body, { status: up.status, headers: out });
}
// Versions à éviter dans un blind test : karaoké, instrumentales, reprises « à la manière de »…
const JUNK = /karaok|instrumental|originally performed|made famous|in the style of|as made famous|tribute|backing track|hit the button|sing ?along|playback|lullab|berceuse|8[- ]?bit|piano version|music box|boîte à musique|cover version|version piano|minus one|re-?recorded/i;
const isJunk = (it) => JUNK.test(it.t + " " + it.a);
const nrm = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
// Classe les résultats : jamais de karaoké en premier, et priorité au bon artiste
function rank(items, t, a) {
  const T = nrm(t), A = nrm(a);
  const sc = (it) => {
    let n = 0; const it_t = nrm(it.t), it_a = nrm(it.a);
    if (isJunk(it)) n -= 10;
    if (A && it_a && (it_a.includes(A) || A.includes(it_a))) n += 3;
    if (T && it_t && (it_t.includes(T) || T.includes(it_t))) n += 2;
    if (/\blive\b|en concert|\(live/i.test(it.t)) n -= 1;
    return n;
  };
  return items.map((it, i) => ({ it, s: sc(it), i })).sort((x, y) => y.s - x.s || x.i - y.i).map((x) => x.it);
}
async function itSearch(q, n) {
  const j = await getJson("https://itunes.apple.com/search?country=FR&media=music&entity=song&limit=" + n + "&term=" + encodeURIComponent(q));
  return (j.results || []).map(itItem).filter(Boolean);
}
async function dzSearch(q, n) {
  const j = await getJson("https://api.deezer.com/search?limit=" + n + "&q=" + encodeURIComponent(q));
  return (j.data || []).map(dzItem).filter(Boolean);
}
async function preview(url) {
  const src = url.searchParams.get("src"), id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
  const q = clip(url.searchParams.get("q"), 200).trim();
  const qt = clip(url.searchParams.get("t"), 100), qa = clip(url.searchParams.get("a"), 100);
  const many = url.searchParams.get("all") === "1";
  let items = [];
  const tries = [];
  if (src && id) {
    if (src === "it") tries.push(async () => { const j = await getJson("https://itunes.apple.com/lookup?country=FR&id=" + id); return (j.results || []).map(itItem).filter(Boolean); });
    if (src === "dz") tries.push(async () => [dzItem(await getJson("https://api.deezer.com/track/" + id))].filter(Boolean));
  }
  if (q) {
    if (many) tries.push(async () => {
      const [a, b] = await Promise.allSettled([itSearch(q, 5), dzSearch(q, 5)]);
      return rank([...(a.value || []), ...(b.value || [])], qt, qa);
    });
    else {
      // on prend 10 résultats et on garde le meilleur (pas de karaoké, bon artiste)
      const best = async (f) => { const r = rank(await f(q, 10), qt, qa); return r.length && !isJunk(r[0]) ? [r[0]] : []; };
      tries.push(() => best(itSearch)); tries.push(() => best(dzSearch));
      tries.push(async () => rank(await dzSearch(q, 10), qt, qa).slice(0, 1)); // en dernier recours seulement
    }
  }
  for (const f of tries) {
    try { items = await f(); } catch (e) { items = []; }
    if (items.length) break;
  }
  return json({ ok: items.length > 0, items });
}

// ---- Playlists Deezer (sources de morceaux illimitées, sans compte)
const cleanTitle = (t) => String(t || "")
  .replace(/\s*[-–]\s*(\d{4}\s*)?(remaster|remastered|radio edit|single version|album version|version|live|edit|mono|stereo|original mix|extended|from ).*$/i, "")
  .replace(/\s*[\(\[](feat\.?|ft\.?|with|avec|remaster|remastered|radio edit|single|album version|version|live|edit|mono|stereo|original|extended|from |de |du |tir|bande originale|b\.o\.|bof|\d{4})[^\)\]]*[\)\]]/gi, "")
  .replace(/\s+/g, " ").trim();
async function dzPlaylists(url) {
  const id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
  if (id) {
    const tracks = []; let next = "https://api.deezer.com/playlist/" + id + "/tracks?limit=400";
    try {
      for (let n = 0; n < 4 && next; n++) {
        const j = await getJson(next);
        (j.data || []).forEach((x) => {
          if (!x || !x.preview || x.readable === false) return;
          if (JUNK.test((x.title || "") + " " + ((x.artist || {}).name || ""))) return;
          const full = x.title || "", t = cleanTitle(x.title_short || full) || full, a = (x.artist || {}).name || "";
          const at = []; if (full && full !== t) at.push(clip(full, 80));
          tracks.push({ t: clip(t, 100), a: clip(a, 100), h: "Extrait", at, aa: [], pv: { s: "dz", id: String(x.id), t: clip(t, 100), a: clip(a, 100) } });
        });
        next = j.next && /^https:\/\/api\.deezer\.com\//.test(j.next) ? j.next : null;
      }
    } catch (e) { return json({ ok: false, error: "Deezer ne répond pas", tracks: [] }); }
    const seen = new Set();
    return json({ ok: true, tracks: tracks.filter((x) => { const k = (x.t + "|" + x.a).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }) });
  }
  const q = clip(url.searchParams.get("q"), 100).trim();
  if (!q) return json({ ok: false, items: [] });
  try {
    const j = await getJson("https://api.deezer.com/search/playlist?limit=15&q=" + encodeURIComponent(q));
    return json({ ok: true, items: (j.data || []).filter((x) => x.nb_tracks >= 5).map((x) => ({ id: String(x.id), title: x.title, n: x.nb_tracks, img: x.picture_medium || "", by: (x.user || {}).name || "" })) });
  } catch (e) { return json({ ok: false, items: [], error: "Deezer ne répond pas" }); }
}

// Durée estimée d'une partie, en minutes (même calcul que dans l'appli : estDuration)
function estMinutes(st) {
  const ex = Number(st.extractSec) || 15, an = Number(st.answerSec) || 15, T = (st.teams || []).length;
  let songs = 0; (st.manches || []).forEach((m) => m.songs.forEach((x) => (songs += (x.d || ex) + an + 12)));
  return Math.round(songs / 60 + (st.manches || []).length * 4 + 3 + T * 0.5);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Adresses courtes : /ecran (écran géant) et /ecran-essai (écran du mode essai)
    const short = url.pathname.toLowerCase().replace(/\/+$/, "");
    if (["/ecran", "/écran", "/%c3%a9cran", "/tv", "/ecran-essai", "/essai-ecran"].includes(short)) {
      const essai = short.includes("essai") || url.searchParams.has("essai");
      return Response.redirect(url.origin + "/?r=screen" + (essai ? "&essai=1" : ""), 302);
    }
    if (url.pathname === "/api/preview") return preview(url);
    if (url.pathname === "/api/tts") { // 🗣 lecture des questions du quiz (voix française), mise en cache
      const q = String(url.searchParams.get("q") || "").slice(0, 200);
      if (!q) return new Response("", { status: 400 });
      try {
        const r = await fetch("https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=fr&q=" + encodeURIComponent(q), { headers: { "user-agent": "Mozilla/5.0", referer: "https://translate.google.com/" }, cf: { cacheTtl: 86400, cacheEverything: true } });
        if (!r.ok) return new Response("", { status: 502 });
        return new Response(r.body, { headers: { "content-type": "audio/mpeg", "cache-control": "public, max-age=86400" } });
      } catch (e) { return new Response("", { status: 502 }); }
    }
    if (url.pathname === "/api/audio") return audio(request, url);
    if (url.pathname === "/api/dzpl") return dzPlaylists(url);
    if (url.pathname.startsWith("/api/internal")) return new Response("introuvable", { status: 404 });
    if (url.pathname === "/api/scraudio") {
      const stub = env.SOIREE.get(env.SOIREE.idFromName(url.searchParams.get("essai") === "1" ? "essai" : "main"));
      const m = Number(url.searchParams.get("m")), k = Number(url.searchParams.get("k"));
      const r = await stub.fetch(new Request(url.origin + "/api/internal/scrsong?m=" + m + "&k=" + k));
      if (!r.ok) return new Response("indisponible", { status: 404 });
      const x = await r.json();
      let pv = x.pv;
      if (!pv) {
        const u = new URL(url.origin + "/api/preview"); u.searchParams.set("q", x.t + " " + x.a); u.searchParams.set("t", x.t); u.searchParams.set("a", x.a);
        const it = ((await (await preview(u)).json()).items || [])[0];
        if (!it) return new Response("extrait introuvable", { status: 404 });
        pv = { s: it.s, id: it.id };
      }
      return audio(request, new URL(url.origin + "/api/audio?s=" + pv.s + "&id=" + pv.id));
    }
    if (url.pathname.startsWith("/api/")) {
      // Mode essai : une partie séparée, la vraie soirée n'est jamais touchée
      const name = request.headers.get("x-essai") === "1" || ((url.pathname === "/api/photo" || url.pathname === "/api/podbg" || url.pathname === "/api/face") && url.searchParams.get("essai") === "1") ? "essai" : "main";
      const stub = env.SOIREE.get(env.SOIREE.idFromName(name));
      return stub.fetch(request);
    }
    // la page de l'appli n'est jamais gardée en cache : une mise à jour arrive tout de suite (iPhone, iPad, écran d'accueil)
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const r = await env.ASSETS.fetch(request), h = new Headers(r.headers);
      h.set("cache-control", "no-store, no-cache, must-revalidate, max-age=0"); h.delete("etag");
      return new Response(r.body, { status: r.status, headers: h });
    }
    return env.ASSETS.fetch(request);
  },
};

const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
// 📲 nom comparé sans accents ni majuscules (inscription par QR code unique)
const normN = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// 🎵 empreintes des morceaux des manches : la musique d'attente de l'écran les évite sans connaître les titres
const hashKeys = (ms) => { const o = []; (ms || []).forEach((m) => (m.songs || []).forEach((x) => { const k = (x.t + "|" + x.a).toLowerCase(); let h = 5381; for (let i = 0; i < k.length; i++) h = ((h * 33) ^ k.charCodeAt(i)) >>> 0; o.push(h.toString(36)); })); return o; };
const rndTok = (n) => { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let o = ""; const b = new Uint8Array(n); crypto.getRandomValues(b); for (const x of b) o += A[x % A.length]; return o; };
const cleanPv = (p) => (p && (p.s === "it" || p.s === "dz") && /^\d{1,15}$/.test(String(p.id)) ? { s: p.s, id: String(p.id), t: clip(p.t, 100), a: clip(p.a, 100) } : undefined);
const cleanList = (a) => (Array.isArray(a) ? a.map((x) => clip(x, 80)).filter(Boolean).slice(0, 12) : []);

// Nettoyage des manches (partagé : réglages, bibliothèque de manches)
function cleanManches(arr) {
  return (arr || []).filter((m) => m && typeof m === "object").slice(0, 30).map((m, i) => ({
    title: clip(m.title, 60) || "Manche " + (i + 1),
    mult: Math.max(1, Math.min(5, Number(m.mult) || 1)),
    label2: clip(m.label2, 40) || "Artiste",
    both: m.both && clip(m.label2, 40) && m.label2 !== "Artiste" ? true : undefined, // 🎬 titre + film
    theme: clip(m.theme, 24),
    dz: clip(m.dz, 80),
    lvl: Math.max(0, Math.min(4, Math.round(Number(m.lvl) || 0))) || undefined, // 🎚 niveau de difficulté
    fx: ["rev", "fast", "flash"].includes(m.fx) ? m.fx : undefined, // 🎛 effet : à l'envers, accéléré, flash 1 s
    amb: m.amb && m.amb.t ? { t: clip(m.amb.t, 100), a: clip(m.amb.a, 100) } : null,
    songs: (Array.isArray(m.songs) ? m.songs : []).slice(0, 20).map((x) => ({
      t: clip(x.t, 200), a: clip(x.a, 100), h: clip(x.h, 80), at: cleanList(x.at), aa: cleanList(x.aa), pv: cleanPv(x.pv),
      qz: x.qz ? 1 : undefined, // ❓ question de quiz (pas de musique)
      ch: Array.isArray(x.ch) && x.ch.length >= 2 ? x.ch.slice(0, 6).map((c) => clip(c, 80)).filter(Boolean) : undefined, // choix du QCM
      o: Math.max(0, Math.min(28, Math.round(Number(x.o) || 0))) || undefined,
      d: x.d ? Math.max(3, Math.min(30, Math.round(Number(x.d)))) : undefined,
    })),
  }));
}

export class Soiree extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const d = await ctx.storage.get(["setup", "game", "answers", "results", "adjust", "played", "seen", "photos", "podbg", "joined"]);
      this.joined = d.get("joined") || []; // 📲 joueurs inscrits avec le QR code unique : { pid, tok, n, t }
      this.podbg = d.get("podbg") || null; // image de fond du podium choisie par l'animateur : { v, n } (n morceaux)
      this.photos = d.get("photos") || {}; // photo d'équipe : clé = code d'équipe, valeur = version
      this.seen = d.get("seen") || {}; // équipes qui ont déjà ouvert leur QR code (clé = code d'équipe)
      this.played = d.get("played") || [];
      this.setup = d.get("setup") || defaultSetup();
      // nouveaux réglages par défaut (nov. 2026) : extrait 10 s, titre 1 pt / artiste 2 pts – appliqués une seule fois aux réglages encore « d'origine »
      if (!this.setup.defs2) {
        if (Number(this.setup.extractSec) === 15) this.setup.extractSec = 10;
        if (this.setup.scoring && this.setup.scoring.title === 1 && this.setup.scoring.artist === 1) this.setup.scoring = { title: 1, artist: 2 };
        this.setup.defs2 = true;
      }
      // 29/11/2026 : 15 s pour écrire (10 s, c'était trop court) – une seule fois, si le réglage était encore à 10
      if (!this.setup.defs3) {
        if (Number(this.setup.answerSec) === 10) this.setup.answerSec = 15;
        this.setup.defs3 = true;
      }
      this.game = d.get("game") || defaultGame();
      this.answers = d.get("answers") || {};
      this.results = d.get("results") || {};
      this.adjust = d.get("adjust") || {};
    });
  }

  async save(...keys) {
    const o = {};
    for (const k of keys) o[k] = this[k];
    await this.ctx.storage.put(o);
  }

  auth(role, code, teamId) {
    const c = this.setup.codes;
    if (role === "anim") return c.anim && code === c.anim ? "anim" : null;
    if (role === "dj") {
      if (c.anim && code === c.anim) return "anim";
      return c.dj && code === c.dj ? "dj" : null;
    }
    // 🤝 assistant : corrige les réponses et prend les photos d'équipe (ne voit jamais le classement)
    if (role === "aide") return !this.setup.arbOff && this.aideOf(code) ? "aide" : null;
    if (role === "team") {
      const t = this.setup.teams.find((x) => x.id === teamId);
      return t && String(t.code).toUpperCase() === code.toUpperCase() ? "team" : null;
    }
    return null;
  }

  // 🤳 joueur seul dans son équipe (chacun pour soi) : son selfie devient la photo de l'équipe (si elle n'en a pas, ou s'il vient de le changer)
  async faceToTeam(j, force) {
    const t = this.setup.teams.find((x) => x.members.length === 1 && normN(x.members[0]) === normN(j.n));
    if (!t || !j.f || (this.photos[t.code] && !force)) return;
    const data = await this.ctx.storage.get("face:" + j.pid); if (!data) return;
    await this.ctx.storage.put("photo:" + t.code, data); this.photos[t.code] = Date.now(); await this.save("photos");
  }

  // 📁 Mes parties : chaque partie est gardée entière (réglages, équipes, réponses, scores, photos, inscrits et selfies)
  hasContent() { return this.setup.teams.length > 0 || this.game.status !== "setup" || Object.keys(this.answers).length > 0 || this.joined.length > 0; }
  async archDelBlobs(id) {
    for (const p of ["aph:" + id + ":", "afa:" + id + ":"]) { const m = await this.ctx.storage.list({ prefix: p }); if (m.size) await this.ctx.storage.delete([...m.keys()]); }
  }
  async archiveCurrent(name) {
    if (!this.hasContent()) return null;
    const idx = (await this.ctx.storage.get("archIndex")) || [];
    let id = this.setup.archId && idx.some((x) => x.id === this.setup.archId) ? this.setup.archId : null;
    if (!id) { if (idx.length >= 40) throw new Error("40 parties gardées au maximum : supprimez-en une dans 📁 Mes parties"); id = "a" + Date.now().toString(36); }
    const { codes, aides, archId, loadedFrom, ...rest } = this.setup;
    await this.archDelBlobs(id);
    for (const c of Object.keys(this.photos)) { const d = await this.ctx.storage.get("photo:" + c); if (d) await this.ctx.storage.put("aph:" + id + ":" + c, d); }
    for (const j of this.joined) if (j.f) { const d = await this.ctx.storage.get("face:" + j.pid); if (d) await this.ctx.storage.put("afa:" + id + ":" + j.pid, d); }
    await this.ctx.storage.put("arch:" + id, JSON.parse(JSON.stringify({ setup: rest, game: this.game, answers: this.answers, results: this.results, adjust: this.adjust, photos: this.photos, joined: this.joined })));
    const old = idx.find((x) => x.id === id), rk = this.game.status !== "setup" ? this.ranking() : [];
    const info = {
      id, name: clip(name, 60).trim() || (old && old.name) || (this.setup.name || "Partie") + " – " + new Date().toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Paris" }),
      at: Date.now(), created: (old && old.created) || Date.now(), teams: this.setup.teams.length, players: this.joined.length || this.setup.teams.reduce((a, t) => a + t.members.length, 0),
      status: this.game.status, done: (this.game.states || []).filter((x) => x === "published").length, manches: this.setup.manches.length,
      winner: rk.length && rk[0].total > 0 ? rk.filter((x) => x.rank === 1).map((x) => x.name).join(" et ") : "", photos: Object.keys(this.photos).length,
    };
    const i = idx.findIndex((x) => x.id === id); if (i >= 0) idx.splice(i, 1);
    idx.unshift(info); await this.ctx.storage.put("archIndex", idx);
    this.setup.archId = id;
    return id;
  }
  async clearLive() { // efface photos et selfies de la partie actuelle (déjà rangés dans 📁 Mes parties)
    for (const c of Object.keys(this.photos)) await this.ctx.storage.delete("photo:" + c);
    for (const j of this.joined) if (j.f) await this.ctx.storage.delete("face:" + j.pid);
    this.photos = {}; this.joined = [];
  }

  // 🤖 joueurs fictifs (mode démo) : leurs équipes répondent toutes seules au morceau lancé, juste ou pas
  async robotsAnswer(g, cur) {
    const fake = new Set(this.joined.filter((j) => j.fake).map((j) => normN(j.n))); if (!fake.size) return false;
    const s0 = cur.songs[g.k]; if (!s0) return false;
    const typo = (x) => (x.length > 4 ? x.slice(0, 2) + x.slice(3) : x + "x");
    let any = false;
    this.setup.teams.forEach((t) => {
      if (!t.members.length || !t.members.every((m) => fake.has(normN(m)))) return;
      const A = (this.answers[g.m] = this.answers[g.m] || {}), row = (A[t.id] = A[t.id] || cur.songs.map(() => ({ t: "", a: "" })));
      const r = Math.random();
      row[g.k] = s0.ch && s0.ch.length ? { t: r < 0.6 ? s0.a : s0.ch[Math.floor(Math.random() * s0.ch.length)], a: "" }
        : r < 0.35 ? { t: s0.t, a: s0.a } : r < 0.55 ? { t: typo(s0.t), a: s0.a } : r < 0.7 ? { t: s0.t, a: "" } : r < 0.85 ? { t: "", a: s0.a } : { t: "aucune idée", a: "" };
      any = true;
    });
    return any;
  }

  isRobotTeam(t) { if (!t.members.length || !this.joined.some((j) => j.fake)) return false; const f = new Set(this.joined.filter((j) => j.fake).map((j) => normN(j.n))); return t.members.every((m) => f.has(normN(m))); }

  // 👑 capitaine d'une équipe : choisi par l'animateur, sinon le 1er membre inscrit par QR code, sinon le 1er membre
  capOf(t) {
    if (!t || !t.members.length) return "";
    if (t.cap && t.members.some((m) => normN(m) === normN(t.cap))) return t.members.find((m) => normN(m) === normN(t.cap));
    return t.members.find((m) => this.joined.some((j) => normN(j.n) === normN(m))) || t.members[0];
  }

  // 🧑‍⚖️ arbitres (l'ancien « code assistant » unique compte comme un arbitre pour toutes les équipes)
  aidesList() {
    const l = (this.setup.aides || []).slice();
    if (this.setup.codes.aide && !l.some((a) => a.c === this.setup.codes.aide)) l.push({ n: "Arbitre", c: this.setup.codes.aide, t: "" });
    return l;
  }
  aideOf(code) { return code ? this.aidesList().find((a) => a.c === code) || null : null; }
  // équipes confiées à un arbitre : « 1-5 », « 6, 7, 9 », vide = toutes
  aideTeams(a) {
    const all = this.setup.teams.map((t) => t.id);
    const spec = String((a && a.t) || "").trim();
    if (!spec) return all;
    const set = new Set();
    spec.split(/[,;\s]+/).forEach((x) => { const m = x.match(/^(\d+)(?:-(\d+))?$/); if (!m) return; const a1 = Number(m[1]), b1 = Number(m[2] || m[1]); for (let i = Math.min(a1, b1); i <= Math.max(a1, b1) && i - Math.min(a1, b1) < 100; i++) set.add(i); });
    return all.filter((id) => set.has(id));
  }

  // skip = numéro d'une manche à ne pas compter (pour le classement « avant cette manche »)
  ranking(skip) {
    const sc = this.game.scoring || this.setup.scoring; // barème figé de la partie (sinon réglages)
    const mults = this.game.mults || [];
    const rows = this.setup.teams.map((t) => ({ id: t.id, name: t.name, total: 0, perManche: [] }));
    this.setup.manches.forEach((m, i) => {
      if (this.game.states[i] !== "published" || i === skip) return;
      rows.forEach((r) => {
        const items = (this.results[i] || {})[r.id] || [];
        let pts = 0;
        items.forEach((it) => {
          pts += (it.t === "ok" ? sc.title : 0) + (it.a === "ok" ? sc.artist : 0);
        });
        const fast = this.game.speed ? (this.firsts(i)[r.id] || 0) : 0; // ⚡ +1 par morceau trouvé en premier
        r.speed = (r.speed || 0) + fast;
        pts += fast;
        pts *= mults[i] || m.mult || 1;
        const jk = (this.game.jk || {})[r.id];
        if (jk && jk.x2 === i) { pts *= 2; r.x2 = i; } // 🃏 joker ×2 joué sur cette manche
        r.perManche[i] = pts;
        r.total += pts;
      });
    });
    rows.forEach((r) => {
      r.total += Number(this.adjust[r.id] || 0);
    });
    // départage (fin de partie) : à égalité de points, les équipes désignées gagnantes passent devant, dans l'ordre choisi
    const tb = (skip === undefined && Array.isArray(this.game.tb)) ? this.game.tb : [];
    const ti = (r) => { const k = tb.indexOf(r.id); return k < 0 ? 1e6 : k; };
    rows.sort((a, b) => b.total - a.total || ti(a) - ti(b) || a.name.localeCompare(b.name));
    let rank = 0;
    rows.forEach((r, i) => {
      const p = rows[i - 1];
      if (!p || r.total !== p.total || ti(p) < 1e6) rank = i + 1; // ex æquo seulement si personne n'a été départagé
      r.rank = rank;
      if (ti(r) < 1e6 && ((p && p.total === r.total) || (rows[i + 1] && rows[i + 1].total === r.total))) r.tb = true;
    });
    return rows;
  }

  // ⚡ Pour chaque morceau d'une manche : l'équipe qui a trouvé le titre (ou l'œuvre) le plus tôt
  firsts(i) {
    const res = this.results[i] || {}, ans = this.answers[i] || {}, out = {};
    const n = ((this.setup.manches[i] || {}).songs || []).length;
    for (let k = 0; k < n; k++) {
      let best = null, bw = Infinity;
      Object.keys(res).forEach((tid) => { const it = (res[tid] || [])[k], a = (ans[tid] || [])[k]; if (it && it.t === "ok" && a && a.w && a.w < bw) { bw = a.w; best = tid; } });
      if (best) out[best] = (out[best] || 0) + 1;
    }
    return out;
  }
  // 📊 Bilan de fin de soirée
  stats() {
    const S = this.setup, R = this.ranking(), name = (id) => (S.teams.find((t) => String(t.id) === String(id)) || {}).name || "?";
    const songs = [], fastest = {}, typos = {}, best = { pts: -1 };
    S.manches.forEach((m, i) => {
      if (this.game.states[i] !== "published") return;
      const res = this.results[i] || {}, ans = this.answers[i] || {};
      Object.entries(this.firsts(i)).forEach(([tid, n]) => (fastest[tid] = (fastest[tid] || 0) + n));
      m.songs.forEach((sg, k) => {
        let found = 0;
        Object.keys(res).forEach((tid) => {
          const it = (res[tid] || [])[k], a = (ans[tid] || [])[k] || {};
          if (it && it.t === "ok") { found++; if (norm(a.t || "") !== norm(sg.t)) typos[tid] = (typos[tid] || 0) + 1; }
          if (it && it.a === "ok" && !isOne(m) && !m.both && norm(a.a || "") !== norm(sg.a)) typos[tid] = (typos[tid] || 0) + 1;
        });
        songs.push({ t: sg.t, a: sg.a, found });
      });
      R.forEach((r) => { if ((r.perManche[i] || 0) > best.pts) Object.assign(best, { pts: r.perManche[i] || 0, team: r.name, manche: m.title }); });
    });
    const top = (o) => { const e = Object.entries(o).sort((a, b) => b[1] - a[1])[0]; return e ? { team: name(e[0]), n: e[1] } : null; };
    const T = S.teams.length || 1;
    const sorted = songs.slice().sort((a, b) => b.found - a.found);
    return {
      fastest: top(fastest), typos: top(typos), best: best.pts > 0 ? best : null,
      easy: sorted[0] && sorted[0].found ? Object.assign({ of: T }, sorted[0]) : null,
      nobody: songs.filter((x) => !x.found).slice(0, 3),
      songs: songs.length, answers: Object.values(this.answers).reduce((a, mm) => a + Object.values(mm).reduce((b, arr) => b + arr.filter((x) => x && (x.t || x.a)).length, 0), 0),
    };
  }

  // Garde le podium de la soirée (avec les photos) dès que tout le classement est révélé, sans égalité pour la 1re place
  async archive() {
    const g = this.game, R = this.ranking(), T = R.length;
    if (!T || (g.reveal || 0) < T || R.filter((r) => r.rank === 1).length !== 1) return;
    const id = g.runId || 1;
    const podium = R.filter((r) => r.rank <= 3).slice(0, 3).map((r) => {
      const t = this.setup.teams.find((x) => x.id === r.id) || {};
      return { rank: r.rank, name: r.name, total: r.total, members: t.members || [], code: t.code };
    });
    const list = ((await this.ctx.storage.get("hof")) || []).filter((x) => x.id !== id);
    list.unshift({ id, at: Date.now(), title: this.setup.name || "Blind test", teams: T, podium: podium.map(({ code, ...x }) => x) });
    const keep = list.slice(0, 30), gone = list.slice(30);
    const put = { hof: keep };
    for (let i = 0; i < podium.length; i++) {
      const d = podium[i].code && this.photos[podium[i].code] ? await this.ctx.storage.get("photo:" + podium[i].code) : null;
      if (d) put["hofph:" + id + ":" + i] = d; else await this.ctx.storage.delete("hofph:" + id + ":" + i);
    }
    await this.ctx.storage.put(put);
    for (const x of gone) await this.ctx.storage.delete([0, 1, 2].map((i) => "hofph:" + x.id + ":" + i));
  }

  revealed() {
    const all = this.ranking(), T = all.length, n = Math.min(T, this.game.reveal || 0);
    // podium annoncé place par place : les places déjà annoncées (3e, puis 2e, puis 1re) deviennent visibles
    const pod = this.game.finView === "podium" ? [3, 2, 1].filter((k) => all.some((r) => r.rank === k)).slice(0, this.game.podStep || 0) : [];
    return all.map((r, k) => (k >= T - n || pod.includes(r.rank) ? r : { rank: r.rank, hidden: true }));
  }

  doubtCount(m) {
    let n = 0;
    const res = this.results[m] || {};
    Object.values(res).forEach((arr) => arr.forEach((it) => { if (it.t === "doubt") n++; if (it.a === "doubt") n++; }));
    return n;
  }

  pub() {
    const { setup, game } = this;
    const vm = this.env && this.env.CF_VERSION_METADATA;
    return {
      now: Date.now(),
      v: vm && vm.id ? String(vm.id) : "",
      app: APP_V, // version publiée : l'écran géant se recharge tout seul s'il a une version plus ancienne
      name: setup.name,
      needInit: !setup.codes.anim,
      djReady: !!setup.codes.dj,
      aideReady: !setup.arbOff && this.aidesList().length > 0,
      // 🧑‍⚖️ arbitres de la soirée (prénoms), annoncés dans les règles ; vide = l'animateur corrige seul
      arbs: setup.arbOff ? [] : this.aidesList().map((a) => a.n),
      // joined = l'équipe a scanné son QR code ; named = elle a choisi son nom (prête)
      teams: setup.teams.map((t) => ({ id: t.id, name: t.name, members: t.members, joined: !!this.seen[t.code] || this.isRobotTeam(t), ph: this.photos[t.code] || 0, named: setup.teamNames === false || !/^Équipe \d+$/.test(t.name) })),
      status: game.status,
      runId: game.runId || 0,
      m: game.m,
      k: game.k,
      started: game.started,
      phaseStart: game.phaseStart,
      // durée de l'extrait : celle réglée pour le morceau en cours, sinon celle par défaut
      extractSec: (() => { const mm = game.status === "running" && setup.manches[game.m], c = mm && mm.songs[game.k]; if (mm && mm.fx === "flash") return 1; const qs = (setup.qzSnd || {}).sec; if (mm && (mm.label2 || "") === "Réponse" && qs) return qs; return (c && c.d) || setup.extractSec; })(),
      extractBase: setup.extractSec,
      answerSec: (() => { const mm = game.status === "running" && setup.manches[game.m]; return mm && (mm.label2 || "") === "Réponse" ? 0 : setup.answerSec; })(), // ❓ quiz : le temps de la question sert à répondre (pas de « dernières secondes » en plus)
      showRanking: !!game.showRanking,
      speed: game.status === "setup" ? !!setup.speed : !!game.speed, jokers: game.status === "setup" ? !!setup.jokers : !!game.jokers,
      // ✋ « On est prêts » : ouvert au début de chaque manche, avant le 1er extrait
      readyOpen: game.status === "running" && (game.states || [])[game.m] === "open" && game.k === 0 && !game.started,
      ready: game.status === "running" ? [...new Set(Object.keys(((game.ready || {})[game.m]) || {}).map(Number).concat(setup.teams.filter((t) => this.isRobotTeam(t)).map((t) => t.id)))] : [], // 🤖 toujours prêts
      jkFeed: game.jkFeed && Date.now() - game.jkFeed.at < 12000 ? game.jkFeed : null,
      stats: game.showStats && game.status === "finished" ? this.stats() : null,
      showRules: !!game.showRules,
      capMode: this.joined.length > 0, // 📲 inscription par QR code unique : capitaines
      rulesY: game.rulesY || 0,
      // équipes à l'écran : toutes, ou une par une (pour appeler chaque personne)
      showTeams: game.showTeams ? (game.showTeams === true ? { mode: "all", i: 0 } : game.showTeams) : null,
      cutAt: game.cutAt || 0,
      // QR codes affichés sur l'écran géant (seulement quand l'animateur le demande)
      join: setup.joinOpen && setup.joinCode && game.status !== "running" ? { mus: setup.lobbyMus !== false, ex: hashKeys(setup.manches), jc: setup.joinCode, n: this.joined.length, names: this.joined.slice(-90).map((j) => j.n), faces: this.joined.slice(-90).map((j) => ({ p: j.pid, n: j.n, f: j.f || 0 })) } : null,
      showQr: game.showQr ? {
        mode: game.showQr.mode, i: game.showQr.i || 0,
        teams: setup.teams.map((t) => ({ id: t.id, name: t.name, code: t.code, url: (setup.baseUrl || this.origin || "") + "/?t=" + t.id + "&c=" + encodeURIComponent(t.code) + (this.essai ? "&essai=1" : "") })),
      } : null,
      teamNames: setup.teamNames !== false,
      // 📺 le son (extraits, bruitages, ambiance) sort de l'écran géant (HDMI) au lieu du téléphone de la sono
      soundScreen: !!setup.soundScreen,
      // 🌍 jeu à distance / sans écran géant
      phScr: !!setup.phScr,
      theme: setup.theme || "neon", // 🎨 couleurs de l'appli
      qzSnd: setup.qzSnd || { music: true, read: true }, // ❓ sons des questions de quiz // l'écran géant s'affiche aussi sur les téléphones des équipes
      sndMode: setup.sndMode || "one", // one = un seul appareil · all = chaque téléphone d'équipe · remote = seulement les équipes à distance
      remoteIds: Array.isArray(setup.remoteIds) ? setup.remoteIds : [],
      snd: (() => { const c = game.status === "running" && setup.manches[game.m] && setup.manches[game.m].songs[game.k]; return c && !c.qz ? { o: Number(c.o) || 0, d: Number(c.d) || 0 } : null; })(),
      // ❓ manche quiz : les questions déjà posées (la question en cours dès que l'animateur la lance)
      qz: (() => { const mm = game.status === "running" && setup.manches[game.m]; if (!mm || (mm.label2 || "") !== "Réponse") return null; const n = (game.states || [])[game.m] === "open" ? game.k + (game.started ? 1 : 0) : mm.songs.length; return mm.songs.slice(0, n).map((x) => ({ q: x.t, ch: x.ch || null })); })(),
      sfxSet: setup.sfxSet || {},
      podbg: this.podbg ? this.podbg.v : 0,
      service: setup.service || "",
      scoring: (game.status !== "setup" && game.scoring) || setup.scoring,
      scoringLocked: !!(game.status !== "setup" && game.scoring),
      manches: setup.manches.map((m, i) => ({
        title: m.title,
        mult: m.mult || 1,
        n: m.songs.length,
        label2: m.label2 || "Artiste",
        one: isOne(m),
        both: !!m.both,
        fx: m.fx || "",
        state: game.states[i] || "pending",
        reveal: game.states[i] === "published" ? m.songs.map((s) => ({ t: s.t, a: s.a })) : null,
      })),
      // fin de partie : seules les places déjà révélées (en partant de la dernière) sont envoyées
      ranking: game.showRanking ? (game.status === "finished" ? this.revealed() : this.ranking()) : null,
      reveal: game.reveal || 0,
      finView: game.status === "finished" ? game.finView || null : null,
      showPhoto: game.showPhoto || null,
      podStep: game.podStep || 0,
      podLand: game.podLand || 0,
      landed: game.landed || "",
      sfx: game.sfx || null,
      bgm: game.bgm || { on: false, vol: 0.35 },
      tbShow: game.tbShow ? { place: game.tbShow.place, hand: game.tbShow.hand ?? null, teams: game.tbShow.ids.map((id) => (setup.teams.find((t) => t.id === id) || {}).name || "?") } : null,
      // classement d'avant la dernière manche publiée, pour l'animation de l'écran géant
      rankPrev: game.showRanking && game.status === "running" ? this.ranking(game.m) : null,
      rankAt: game.rankAt || 0,
    };
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api/, "");
    const method = request.method;
    let body = {};
    if (method !== "GET") {
      try { body = await request.json(); } catch { body = {}; }
    }
    this.origin = url.origin; this.essai = request.headers.get("x-essai") === "1";
    const role = request.headers.get("x-role") || "";
    const code = (request.headers.get("x-code") || "").trim();
    const teamId = Number(request.headers.get("x-team") || 0);
    if (request.headers.get("x-essai") === "1" && !this.setup.codes.anim) {
      this.setup.codes = { anim: "1234", dj: "5678" }; this.setup.aides = [{ n: "Arbitre 1", c: "4321", t: "" }];
      this.setup.name = "Blind test – ESSAI";
      await this.save("setup");
    }
    const who = this.auth(role, code, teamId);

    // ---- public
    if (path === "/public" && method === "GET") return json({ pub: this.pub() });
    // Morceau à jouer par l'écran géant (appel interne seulement : /api/internal est bloqué de l'extérieur)
    if (path === "/internal/scrsong" && method === "GET") {
      const g = this.game, m = Number(url.searchParams.get("m")), k = Number(url.searchParams.get("k"));
      if (!(this.setup.soundScreen || this.setup.sndMode === "all" || this.setup.sndMode === "remote") || g.status !== "running" || m !== g.m || (k !== g.k && k !== g.k + 1)) return json({ error: "non" }, 404);
      const sg = this.setup.manches[m] && this.setup.manches[m].songs[k];
      if (!sg || sg.qz) return json({ error: "non" }, 404);
      return json({ t: sg.t, a: sg.a, pv: sg.pv || null });
    }

    // ---- 📲 inscription avec le QR code unique (public, protégé par le code d'inscription)
    if (path === "/join" && method === "POST") {
      const st = this.setup;
      if (who !== "anim" && (!st.joinOpen || !st.joinCode || String(body.jc || "").toUpperCase() !== st.joinCode)) return json({ error: "Les inscriptions sont fermées : demandez à l'animateur" }, 403);
      const n = clip(String(body.n || "").replace(/\s+/g, " ").trim(), 60);
      if (normN(n).length < 2) return json({ error: "Tapez votre prénom et votre nom" }, 400);
      const face = body.face ? String(body.face) : "";
      if (face && (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(face) || face.length > 122000)) return json({ error: "Photo invalide ou trop lourde : reprenez-la" }, 400);
      let j = this.joined.find((x) => normN(x.n) === normN(n)); // même prénom + nom = on retrouve sa fiche
      if ((!j || !j.f) && !face && who !== "anim") return json({ error: "🤳 Le selfie est obligatoire pour jouer" }, 400);
      if (!j) {
        if (this.joined.length >= 300) return json({ error: "Inscriptions complètes" }, 400);
        j = { pid: rndTok(8), tok: rndTok(12), n, t: Date.now() }; this.joined.push(j);
      }
      if (face) { await this.ctx.storage.put("face:" + j.pid, face); j.f = Date.now(); await this.faceToTeam(j, true); }
      await this.save("joined");
      return json({ ok: true, pid: j.pid, tok: j.tok, n: j.n, f: j.f || 0 });
    }
    // 🤳 selfie d'un inscrit (QR code unique)
    if (path === "/face" && method === "GET") {
      const j = this.joined.find((x) => x.pid === url.searchParams.get("p"));
      const data = j && j.f ? await this.ctx.storage.get("face:" + j.pid) : null;
      if (!data) return new Response("", { status: 404 });
      const bin = Uint8Array.from(atob(data.split(",")[1] || ""), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=604800" } });
    }
    if (path === "/selfie" && method === "POST") { // changer son selfie depuis son téléphone
      const j = this.joined.find((x) => x.pid === body.pid && x.tok === body.tok);
      const face = String(body.face || "");
      if (!j) return json({ error: "inscription introuvable" }, 404);
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(face) || face.length > 122000) return json({ error: "Photo invalide ou trop lourde : reprenez-la" }, 400);
      await this.ctx.storage.put("face:" + j.pid, face); j.f = Date.now(); await this.faceToTeam(j, true);
      await this.save("joined");
      return json({ ok: true, f: j.f });
    }
    if (path === "/me" && method === "GET") {
      const j = this.joined.find((x) => x.pid === url.searchParams.get("pid") && x.tok === url.searchParams.get("tok"));
      if (!j) return json({ error: "inscription introuvable" }, 404);
      const t = this.setup.teams.find((x) => x.members.some((m) => normN(m) === normN(j.n)));
      const cap = t ? this.capOf(t) : "", isCap = !!t && normN(cap) === normN(j.n);
      if (t && j.f) await this.faceToTeam(j, false);
      return json({ pub: this.pub(), me: { n: j.n, f: j.f || 0, team: t ? { id: t.id, name: t.name, members: t.members, cap } : null, code: isCap ? t.code : null } });
    }
    if (path === "/joinctl" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      if (typeof body.mus === "boolean") this.setup.lobbyMus = body.mus;
      if (typeof body.open === "boolean") { this.setup.joinOpen = body.open; if (body.open && !this.setup.joinCode) this.setup.joinCode = rndTok(5); }
      if (body.clear) { for (const j of this.joined) if (j.f) await this.ctx.storage.delete("face:" + j.pid); this.joined = []; }
      if (body.del) { await this.ctx.storage.delete("face:" + body.del); this.joined = this.joined.filter((j) => j.pid !== body.del); }
      if (body.add) {
        const n = clip(String(body.add).replace(/\s+/g, " ").trim(), 60), face = String(body.face || "");
        if (normN(n).length >= 2 && !this.joined.some((x) => normN(x.n) === normN(n))) {
          const j = { pid: rndTok(8), tok: rndTok(12), n, t: Date.now() }; if (body.fake) j.fake = 1;
          if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(face) && face.length < 122000) { await this.ctx.storage.put("face:" + j.pid, face); j.f = Date.now(); }
          this.joined.push(j);
        }
      }
      await this.save("setup", "joined");
      return json({ ok: true });
    }

    if (path === "/login" && method === "POST") {
      const r = this.auth(body.role, String(body.code || "").trim(), Number(body.teamId || 0));
      return json({ ok: !!r, pub: this.pub() });
    }

    if (path === "/init" && method === "POST") {
      if (this.setup.codes.anim) return json({ error: "déjà initialisé" }, 409);
      const c = clip(body.code, 12).trim();
      if (c.length < 3) return json({ error: "code trop court (3 caractères minimum)" }, 400);
      this.setup.codes.anim = c;
      await this.save("setup");
      return json({ ok: true });
    }

    // ---- équipe
    if (path === "/team" && method === "GET") {
      if (who !== "team") return json({ error: "non autorisé" }, 401);
      const t = this.setup.teams.find((x) => x.id === teamId);
      if (!this.seen[t.code]) {
        this.seen[t.code] = Date.now();
        const codes = new Set(this.setup.teams.map((x) => x.code)); // on oublie les anciennes équipes
        Object.keys(this.seen).forEach((c) => { if (!codes.has(c)) delete this.seen[c]; });
        await this.save("seen");
      }
      const mine = {};
      Object.keys(this.answers).forEach((m) => { if (this.answers[m][teamId]) mine[m] = this.answers[m][teamId]; });
      const rk = this.game.showRanking ? (this.game.status === "finished" ? this.revealed() : this.ranking()).find((r) => r.id === teamId) || null : null;
      const J = ((this.game.jk || {})[teamId]) || {};
      let hint = null;
      if (J.hint && J.hint === this.game.m + ":" + this.game.k) { // indice du morceau en cours seulement
        const mm = this.setup.manches[this.game.m], sg = mm && mm.songs[this.game.k];
        const mask = (x) => String(x || "").split(/\s+/).filter(Boolean).map((w) => [w.charAt(0).toUpperCase()].concat(Array(Math.max(0, w.length - 1)).fill("_")).join(" ")).join("   ");
        if (sg) hint = Object.assign(isOne(mm) ? { t: mask(sg.a) } : { t: mask(sg.t), a: mask(sg.a) }, { m: this.game.m, k: this.game.k });
      }
      return json({
        pub: this.pub(),
        team: { id: t.id, name: t.name, members: t.members },
        answers: mine,
        me: rk || null,
        jk: { x2: J.x2 != null ? J.x2 : null, hint: !!J.hint }, hint,
      });
    }

    // ---- photos d'équipe (prise sur le téléphone de l'équipe, ou par l'animateur)
    // ---- décor du podium : image choisie par l'animateur (découpée en morceaux, le stockage limite la taille d'une valeur)
    if (path === "/podbg" && method === "GET") {
      if (!this.podbg) return new Response("", { status: 404 });
      const keys = [...Array(this.podbg.n)].map((_, i) => "podbg:" + i), m = await this.ctx.storage.get(keys);
      const data = keys.map((k) => m.get(k) || "").join("");
      const bin = Uint8Array.from(atob(data.split(",")[1] || ""), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=604800" } });
    }
    if (path === "/podbg" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      if (this.podbg) await this.ctx.storage.delete([...Array(this.podbg.n)].map((_, i) => "podbg:" + i));
      if (body.remove) { this.podbg = null; await this.ctx.storage.delete("podbg"); return json({ ok: true }); }
      const data = String(body.data || "");
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 900000) return json({ error: "image invalide ou trop lourde" }, 400);
      const parts = data.match(/.{1,100000}/g), put = {};
      parts.forEach((x, i) => (put["podbg:" + i] = x));
      this.podbg = { v: Date.now(), n: parts.length, dim: body.dim === false ? false : true }; put.podbg = this.podbg;
      await this.ctx.storage.put(put);
      return json({ ok: true });
    }
    if (path === "/photo" && method === "GET") {
      const t = this.setup.teams.find((x) => x.id === Number(url.searchParams.get("id")));
      const data = t && this.photos[t.code] ? await this.ctx.storage.get("photo:" + t.code) : null;
      if (!data) return new Response("", { status: 404 });
      const bin = Uint8Array.from(atob(data.split(",")[1] || ""), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=604800" } });
    }
    if (path === "/photo" && method === "POST") {
      const id = who === "team" ? teamId : who === "anim" || who === "aide" ? Number(body.teamId) : 0;
      const t = id && this.setup.teams.find((x) => x.id === id);
      if (!t) return json({ error: "non autorisé" }, 401);
      if (body.remove) {
        delete this.photos[t.code]; await this.ctx.storage.delete("photo:" + t.code);
      } else {
        const data = String(body.data || "");
        if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 122000) return json({ error: "photo invalide ou trop lourde" }, 400);
        await this.ctx.storage.put("photo:" + t.code, data);
        this.photos[t.code] = Date.now();
      }
      const codes = new Set(this.setup.teams.map((x) => x.code)); // on oublie les photos des anciennes équipes
      for (const c of Object.keys(this.photos)) if (!codes.has(c)) { delete this.photos[c]; await this.ctx.storage.delete("photo:" + c); }
      await this.save("photos");
      return json({ ok: true });
    }

    if (path === "/team/name" && method === "POST") {
      if (who !== "team") return json({ error: "non autorisé" }, 401);
      if (this.setup.teamNames === false) return json({ error: "l'animateur a fixé les noms d'équipe" }, 409);
      if (this.game.status !== "setup") return json({ error: "la partie a commencé : nom verrouillé" }, 409);
      const name = clip(body.name, 30).replace(/\s+/g, " ").trim();
      if (name.length < 2) return json({ error: "nom trop court" }, 400);
      if (this.setup.teams.some((x) => x.id !== teamId && x.name.toLowerCase() === name.toLowerCase())) return json({ error: "ce nom est déjà pris" }, 409);
      this.setup.teams.find((x) => x.id === teamId).name = name;
      await this.save("setup");
      return json({ ok: true });
    }

    // 🃏 Jokers : ×2 sur la manche en cours, ou un indice (premières lettres) pour le morceau en cours ; une seule fois chacun
    if (path === "/team/ready" && method === "POST") {
      if (who !== "team") return json({ error: "non autorisé" }, 401);
      const g = this.game;
      if (g.status !== "running" || g.states[g.m] !== "open") return json({ error: "attendez le début de la manche" }, 409);
      g.ready = g.ready || {}; const R = (g.ready[g.m] = g.ready[g.m] || {});
      if (body.on === false) delete R[teamId]; else R[teamId] = Date.now();
      await this.save("game");
      return json({ ok: true });
    }

    if (path === "/team/joker" && method === "POST") {
      if (who !== "team") return json({ error: "non autorisé" }, 401);
      const g = this.game, type = body.type;
      if (!g.jokers) return json({ error: "pas de jokers dans cette partie" }, 409);
      if (g.status !== "running" || g.states[g.m] !== "open") return json({ error: "attendez qu'une manche soit en cours" }, 409);
      g.jk = g.jk || {}; const J = (g.jk[teamId] = g.jk[teamId] || {});
      if (type === "x2") {
        if (J.x2 != null) return json({ error: "joker ×2 déjà utilisé" }, 409);
        // le ×2 se décide au début de la manche : pendant le 1er morceau seulement
        if (g.k > 0) return json({ error: "trop tard : le ×2 se joue pendant le 1er morceau d'une manche. Gardez-le pour la prochaine !" }, 409);
        J.x2 = g.m;
      }
      else if (type === "hint") { if (J.hint) return json({ error: "indice déjà utilisé" }, 409); J.hint = g.m + ":" + g.k; }
      else return json({ error: "joker inconnu" }, 400);
      const t = this.setup.teams.find((x) => x.id === teamId) || {};
      g.jkFeed = { team: t.name, type, at: Date.now() };
      await this.save("game");
      return json({ ok: true });
    }

    if (path === "/team/answers" && method === "PUT") {
      if (who !== "team") return json({ error: "non autorisé" }, 401);
      const m = Number(body.m);
      if (this.game.status !== "running" || m !== this.game.m || this.game.states[m] !== "open") {
        return json({ error: "manche fermée" }, 409);
      }
      // ⏱ Quand la musique est passée, c'est passé : seule la réponse du morceau en cours s'enregistre
      // (+ 8 s de tolérance pour le morceau précédent, si le réseau a tardé au moment du changement).
      // Les autres lignes gardent ce qui est déjà enregistré : un 2e téléphone de l'équipe ne peut rien effacer.
      const n = this.setup.manches[m].songs.length, g = this.game;
      const old = ((this.answers[m] || {})[teamId]) || [];
      const late = g.kPrev != null && Date.now() - (g.kAt || 0) < 8000 ? g.kPrev : -1;
      const arr = [], refused = [];
      for (let i = 0; i < n; i++) {
        const o = old[i] || { t: "", a: "" };
        const x = (body.answers || [])[i];
        if (x && (i === g.k || i === late)) {
          const nt = clip(x.t, 100), na = clip(x.a, 100), ch = nt !== (o.t || "") || na !== (o.a || "");
          arr.push({ t: nt, a: na, w: ch ? Date.now() : o.w }); // w = heure de la dernière modification (⚡ bonus de rapidité)
        } else {
          if (x && (clip(x.t, 100) !== (o.t || "") || clip(x.a, 100) !== (o.a || ""))) refused.push(i);
          arr.push({ t: o.t || "", a: o.a || "", w: o.w });
        }
      }
      this.answers[m] = this.answers[m] || {};
      this.answers[m][teamId] = arr;
      await this.save("answers");
      return json({ ok: true, k: g.k, refused, answers: arr });
    }

    // ---- DJ
    if (path === "/dj" && method === "GET") {
      if (who !== "dj" && who !== "anim") return json({ error: "non autorisé" }, 401);
      const mm = this.setup.manches[this.game.m];
      const nxt = this.setup.manches[this.game.m + 1];
      return json({
        pub: this.pub(),
        songs: mm ? mm.songs.map((s) => ({ t: s.t, a: s.a, h: s.h, pv: s.pv, o: s.o, d: s.d })) : [],
        nextManche: nxt ? nxt.title : null,
        all: this.setup.manches.map((x) => ({ title: x.title, mult: x.mult || 1, label2: x.label2 || "Artiste", songs: x.songs.map((s) => ({ t: s.t, a: s.a, h: s.h, pv: s.pv, o: s.o, d: s.d })) })),
        label2: mm ? mm.label2 || "Artiste" : "Artiste",
      });
    }

    // ---- assistant : réponses de la manche en cours (sans classement, sans codes d'équipe)
    if (path === "/aide" && method === "GET") {
      if (who !== "aide") return json({ error: "non autorisé" }, 401);
      const me = this.aideOf(code), mine = this.aideTeams(me), mt = this.setup.teams.filter((t) => mine.includes(t.id));
      const g = this.game, m = g.m, cur = this.setup.manches[m];
      const only = (o) => { const r = {}; mine.forEach((id) => { if (o && o[id]) r[id] = o[id]; }); return r; };
      const live = {};
      if (g.status === "running" && cur && g.states[m] === "open") mt.forEach((t) => {
        const ans = (this.answers[m] || {})[t.id] || [];
        live[t.id] = cur.songs.map((sg, i) => { const x = ans[i] || {}; return (x.t || x.a) ? judgeSong(x, sg, jm(cur)) : null; });
      });
      return json({
        pub: this.pub(),
        me: { n: me.n, t: me.t, ids: mine, all: !String(me.t || "").trim() },
        setup: { teams: mt.map((t) => ({ id: t.id, name: t.name, members: t.members })), manches: this.setup.manches.map((x, i) => ({ title: x.title, mult: x.mult || 1, label2: x.label2 || "Artiste", songs: i === m ? x.songs.map((sg) => ({ t: sg.t, a: sg.a })) : [] })) },
        game: { status: g.status, m, k: g.k, states: g.states || [] },
        answers: { [m]: only(this.answers[m]) },
        results: { [m]: only(this.results[m]) },
        live: g.status === "running" && cur && g.states[m] === "open" ? live : null,
      });
    }

    // ---- animateur
    if (path === "/anim" && method === "GET") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      return json({
        pub: this.pub(),
        setup: this.setup,
        game: this.game,
        answers: this.answers,
        results: this.results,
        ranking: this.ranking(),
        adjust: this.adjust,
        doubts: this.setup.manches.map((_, i) => this.doubtCount(i)),
        played: this.played,
        joined: this.joined.map((j) => ({ pid: j.pid, n: j.n, f: j.f || 0, fake: j.fake || 0 })),
        // 📝 réponses en direct de la manche en cours, déjà jugées (pour la tablette de l'animateur)
        live: (() => {
          const g = this.game, cur = this.setup.manches[g.m];
          if (g.status !== "running" || !cur || g.states[g.m] !== "open") return null;
          const out = {};
          this.setup.teams.forEach((t) => {
            const ans = (this.answers[g.m] || {})[t.id] || [];
            out[t.id] = cur.songs.map((sg, i) => { const x = ans[i] || {}; return (x.t || x.a) ? judgeSong(x, sg, jm(cur)) : null; });
          });
          return out;
        })(),
      });
    }

    if (path === "/setup" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const s = body.setup || {};
      const partial = !!body.partial;
      if (this.game.status === "running" && !partial) return json({ error: "jeu en cours: modifications verrouillées" }, 409);
      if (typeof s.name === "string") this.setup.name = clip(s.name, 60);
      if (typeof s.baseUrl === "string") this.setup.baseUrl = clip(s.baseUrl, 200).replace(/\/+$/, "");
      if (s.codes) {
        if (typeof s.codes.anim === "string" && s.codes.anim.trim().length >= 3) this.setup.codes.anim = clip(s.codes.anim.trim(), 12);
        if (typeof s.codes.dj === "string") this.setup.codes.dj = s.codes.dj.trim() ? clip(s.codes.dj.trim(), 12) : null;
        if (typeof s.codes.aide === "string") this.setup.codes.aide = s.codes.aide.trim() ? clip(s.codes.aide.trim(), 12) : null;
      }
      if (Array.isArray(s.aides)) {
        const seen = new Set([this.setup.codes.anim, this.setup.codes.dj]);
        this.setup.aides = s.aides.slice(0, 20).map((a, i) => ({ n: clip(a.n, 30).trim() || "Arbitre " + (i + 1), c: clip(String(a.c || ""), 12).trim(), t: clip(String(a.t || ""), 60).trim() }))
          .filter((a) => a.c.length >= 3 && !seen.has(a.c) && (seen.add(a.c), true));
        this.setup.codes.aide = null; // remplacé par la liste des arbitres
      }
      if (s.scoring) {
        this.setup.scoring = {
          title: Math.max(0, Math.min(10, Number(s.scoring.title) || 0)),
          artist: Math.max(0, Math.min(10, Number(s.scoring.artist) || 0)),
        };
      }
      if (typeof s.teamNames === "boolean") this.setup.teamNames = s.teamNames;
      if (typeof s.soundScreen === "boolean") this.setup.soundScreen = s.soundScreen;
      if (typeof s.phScr === "boolean") this.setup.phScr = s.phScr;
      if (["big", "other", "none", ""].includes(s.venue)) this.setup.venue = s.venue || undefined; // 📍 où joue-t-on
      if (["me", "all", "dj"].includes(s.venueSnd)) this.setup.venueSnd = s.venueSnd;
      if (["neon", "classic", "noel"].includes(s.theme)) this.setup.theme = s.theme;
      if (s.qzSnd && typeof s.qzSnd === "object") this.setup.qzSnd = { music: s.qzSnd.music !== false, read: s.qzSnd.read !== false, sec: Math.max(0, Math.min(120, Number(s.qzSnd.sec) || 0)) || undefined, mix: s.qzSnd.mix !== false };
      if (["one", "all", "remote"].includes(s.sndMode)) this.setup.sndMode = s.sndMode;
      if (Array.isArray(s.remoteIds)) this.setup.remoteIds = s.remoteIds.map(Number).filter((x) => x > 0).slice(0, 60);
      if (typeof s.arbOff === "boolean") this.setup.arbOff = s.arbOff;
      if (typeof s.speed === "boolean") this.setup.speed = s.speed;
      if (typeof s.jokers === "boolean") this.setup.jokers = s.jokers;
      if (s.sfxSet && typeof s.sfxSet === "object") { // vrais bruitages choisis par l'animateur
        const o = {};
        Object.keys(s.sfxSet).slice(0, 12).forEach((k) => { const x = s.sfxSet[k]; if (/^[a-z]{2,10}$/.test(k) && x && /^(dz|it)$/.test(x.s) && /^\d+$/.test(String(x.id))) o[k] = { s: x.s, id: String(x.id), t: clip(x.t, 120), o: Math.max(0, Math.min(25, Number(x.o) || 0)), d: Math.max(1, Math.min(15, Number(x.d) || 6)) }; });
        this.setup.sfxSet = o;
      }
      if (typeof s.service === "string" && ["", "am", "sp", "dz", "yt"].includes(s.service)) this.setup.service = s.service;
      if (s.extractSec) this.setup.extractSec = Math.max(5, Math.min(90, Number(s.extractSec) || 15));
      if (s.answerSec) this.setup.answerSec = Math.max(3, Math.min(90, Number(s.answerSec) || 15));
      if (!partial || this.game.status !== "running") {
        if (typeof s.mLock === "boolean") this.setup.mLock = s.mLock;
        // manches verrouillées : on ignore toute modification (sauf si on déverrouille dans le même envoi)
        if (Array.isArray(s.manches) && this.setup.mLock && s.mLock !== false && JSON.stringify(cleanManches(s.manches)) !== JSON.stringify(this.setup.manches)) return json({ error: "Manches verrouillées : touchez 🔓 Déverrouiller (onglet Manches)" }, 409);
        if (typeof s.teamsLocked === "boolean") this.setup.teamsLocked = s.teamsLocked;
        // équipes verrouillées : on refuse tout changement de numéros / codes (QR codes déjà imprimés)
        const sameCodes = (a, b) => a.length === b.length && a.every((t, i) => String(t.code).toUpperCase() === String((b[i] || {}).code || "").toUpperCase());
        if (Array.isArray(s.teams) && this.setup.teamsLocked && s.teamsLocked !== false && !sameCodes(s.teams, this.setup.teams)) return json({ error: "Équipes verrouillées : déverrouillez-les d'abord (onglet Équipes)" }, 409);
        if (Array.isArray(s.teams)) {
          this.setup.teams = s.teams.slice(0, 60).map((t, i) => ({
            id: Number(t.id) || i + 1,
            name: clip(t.name, 40) || "Équipe " + (i + 1),
            code: clip(t.code, 8).toUpperCase() || "AAAA",
            members: (Array.isArray(t.members) ? t.members : []).slice(0, 40).map((x) => clip(x, 80)).filter(Boolean),
            cap: clip(t.cap, 80) || undefined,
          }));
          for (const j of this.joined) if (j.f) await this.faceToTeam(j, false); // 🤳 chacun pour soi : le selfie devient la photo
        }
        if (Array.isArray(s.manches)) {
          this.setup.manches = cleanManches(s.manches);
        }
      }
      await this.save("setup");
      return json({ ok: true });
    }

    if (path === "/game" && method === "POST") {
      if (who !== "anim" && who !== "dj") return json({ error: "non autorisé" }, 401);
      const act = body.action;
      const g = this.game;
      // une photo affichée « à la demande » s'efface dès que l'animateur fait autre chose
      if (!["showPhoto", "sfx", "bgm", "land", "podLand"].includes(act)) g.showPhoto = null;
      const djOk = ["play", "next", "prev", "cut"];
      if (who === "dj" && !djOk.includes(act)) return json({ error: "réservé à l'animateur" }, 403);
      const mans = this.setup.manches;
      const cur = mans[g.m];
      if (act === "start") {
        if (!this.setup.teams.length || !mans.length) return json({ error: "il faut des équipes et des manches" }, 400);
        this.game = { status: "running", runId: Date.now(), m: 0, k: 0, started: false, phaseStart: 0, states: mans.map((_, i) => (i === 0 ? "open" : "pending")), showRanking: false,
          // barème et coefficients FIGÉS au lancement : changer les réglages ensuite ne modifie jamais les points d'une partie
          scoring: { title: Number(this.setup.scoring.title) || 0, artist: Number(this.setup.scoring.artist) || 0 }, mults: mans.map((m) => Number(m.mult) || 1),
          speed: !!this.setup.speed, jokers: !!this.setup.jokers, jk: {} };
        this.answers = {}; this.results = {}; this.adjust = {};
        await this.save("game", "answers", "results", "adjust");
      } else if (g.status !== "running" && act !== "showRanking" && act !== "showStats" && act !== "showRules" && act !== "showTeams" && act !== "showQr" && act !== "reveal" && act !== "tbShow" && act !== "tbWin" && act !== "tbUndo" && act !== "finView" && act !== "showPhoto" && act !== "sfx" && act !== "bgm" && act !== "podStep" && act !== "podLand" && act !== "land") {
        return json({ error: "jeu non démarré" }, 409);
      } else if (act === "play") {
        g.started = true; g.phaseStart = Date.now(); g.showRanking = false; g.showPhoto = null; if (g.bgm) g.bgm.on = false; // la musique reprend : l'écran revient au jeu
        if (cur && await this.robotsAnswer(g, cur)) await this.save("answers"); // 🤖 les joueurs fictifs répondent tout seuls
      } else if (act === "next") {
        if (cur && g.k < cur.songs.length - 1) { g.kPrev = g.k; g.kAt = Date.now(); g.k++; g.started = false; g.phaseStart = 0; }
      } else if (act === "prev") {
        if (g.k > 0) { g.kPrev = g.k; g.kAt = Date.now(); g.k--; g.started = false; g.phaseStart = 0; }
      } else if (act === "close") {
        if (g.states[g.m] !== "open") return json({ error: "manche déjà close" }, 409);
        g.states[g.m] = "closed";
        const res = {};
        this.setup.teams.forEach((t) => {
          const ans = (this.answers[g.m] || {})[t.id] || [];
          res[t.id] = cur.songs.map((s, i) => judgeSong(ans[i], s, jm(cur)));
        });
        this.results[g.m] = res;
        await this.save("results");
      } else if (act === "reopen") {
        // ↩ clôture faite trop tôt : la manche repart (les réponses des équipes sont gardées, les corrections refaites à la clôture)
        if (g.states[g.m] !== "closed") return json({ error: "seule une manche close (pas encore publiée) peut être rouverte" }, 409);
        g.states[g.m] = "open"; delete this.results[g.m];
        await this.save("results");
      } else if (act === "publish") {
        if (g.states[g.m] !== "closed") return json({ error: "clore la manche d'abord" }, 409);
        g.states[g.m] = "published";
        // mémoire des morceaux joués (pour ne pas les retirer au sort lors des prochaines soirées)
        const set = new Set(this.played);
        cur.songs.forEach((x) => set.add((x.t + "|" + x.a).toLowerCase()));
        this.played = [...set].slice(-5000);
        await this.save("played");
      } else if (act === "nextManche") {
        if (g.states[g.m] !== "published") return json({ error: "publier la manche d'abord" }, 409);
        g.showRanking = false;
        if (g.m < mans.length - 1) { g.m++; g.k = 0; g.started = false; g.phaseStart = 0; g.states[g.m] = "open"; }
        else g.status = "finished";
      } else if (act === "finish") {
        g.status = "finished";
      } else if (act === "showRules") {
        g.showRules = !!body.show;
        g.rulesY = Math.max(0, Math.min(20, Number(body.y) || 0)); // n° de la diapo des règles sur l'écran géant (piloté par l'animateur)
        if (g.showRules) { g.showTeams = false; g.showQr = null; }
      } else if (act === "cut") {
        g.cutAt = Date.now(); // demande à la sono du DJ de couper la musique
      } else if (act === "showQr") {
        const n = this.setup.teams.length;
        if (!body.mode || !n) g.showQr = null;
        else { g.showQr = { mode: body.mode === "one" ? "one" : "all", i: Math.max(0, Math.min(n - 1, Number(body.i) || 0)) }; g.showTeams = false; g.showRules = false; }
      } else if (act === "showTeams") {
        const n = this.setup.teams.length;
        if (!body.show || !n) g.showTeams = false;
        else { g.showTeams = { mode: body.mode === "one" ? "one" : "all", i: Math.max(0, Math.min(n - 1, Number(body.i) || 0)) }; g.showRules = false; g.showQr = null; }
      } else if (act === "reveal") {
        g.showStats = false; // 📊 le bilan laisse la place à ce qu'on annonce
        // révélation finale, une place à la fois (de la dernière à la première)
        g.reveal = Math.max(0, Math.min(this.setup.teams.length, Number(body.n) || 0));
        g.showRanking = true;
      } else if (act === "sfx") {
        // bruitage joué par le téléphone branché à la sono
        const k = String(body.k || "");
        if (!/^[a-z]{2,10}$/.test(k)) return json({ error: "bruitage inconnu" }, 400);
        const n = ((g.sfx && g.sfx.n) || 0) + 1;
        g.sfx = { k, n, q: (((g.sfx && g.sfx.q) || []).concat([{ k, n }])).slice(-6) }; // les derniers, pour ne rien rater entre deux rafraîchissements
      } else if (act === "bgm") {
        const sg = body.song && body.song.t ? { t: String(body.song.t).slice(0, 100), a: String(body.song.a || "").slice(0, 100) } : null;
        g.bgm = { song: sg, on: !!body.on, vol: Math.max(0.05, Math.min(1, Number(body.vol) || 0.35)), k: ["tubes", "fete", "electro", "latino"].includes(body.k) ? body.k : "tubes" };
      } else if (act === "showPhoto") {
        g.showStats = false; // 📊 le bilan laisse la place à ce qu'on annonce
        // une photo d'équipe en plein écran sur l'écran géant (à tout moment)
        const t = this.setup.teams.find((x) => x.id === Number(body.id));
        g.showPhoto = t && this.photos[t.code] ? t.id : null;
      } else if (act === "finView") {
        g.showStats = false; // 📊 le bilan laisse la place à ce qu'on annonce
        // fin de partie sur l'écran géant : classement, podium avec photos, ou grande affiche du vainqueur
        g.finView = ["podium", "poster"].includes(body.v) ? body.v : null;
        if (g.finView) { g.showRanking = true; g.tbShow = null; }
        if (g.finView === "podium") { g.podStep = 0; g.podLand = 0; }
      } else if (act === "podStep") {
        g.showStats = false; // 📊 le bilan laisse la place à ce qu'on annonce
        g.podStep = Math.max(0, Math.min(3, Number(body.n) || 0)); g.podLand = 0;
      } else if (act === "land") {
        // la photo en plein écran descend dans le classement (révélation finale « rv<n> » ou classement de manche « rk<horodatage> »)
        g.landed = String(body.key || "").slice(0, 30);
      } else if (act === "podLand") {
        g.podLand = g.podStep || 0;
      } else if (act === "tbShow") {
        g.showStats = false; // 📊 le bilan laisse la place à ce qu'on annonce
        // écran géant : annonce du morceau de départage pour les équipes à égalité
        const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((id) => this.setup.teams.some((t) => t.id === id)) : [];
        g.tbShow = body.show && ids.length > 1 ? { ids, place: Math.max(1, Number(body.place) || 1), hand: ids.indexOf(Number(body.hand)) >= 0 ? ids.indexOf(Number(body.hand)) : null } : null;
        if (g.tbShow) { g.showTeams = false; g.showRules = false; g.showQr = null; }
      } else if (act === "tbWin") {
        const id = Number(body.id);
        if (!this.setup.teams.some((t) => t.id === id)) return json({ error: "équipe inconnue" }, 400);
        g.tb = (g.tb || []).filter((x) => x !== id).concat([id]);
        g.tbShow = null;
      } else if (act === "tbUndo") {
        g.tb = []; g.tbShow = null;
      } else if (act === "showStats") {
        g.showStats = !!body.show;
      } else if (act === "showRanking") {
        g.showStats = false; // 📊 le bilan laisse la place à ce qu'on annonce
        g.showRanking = !!body.show;
        if (g.showRanking) { g.rankAt = Date.now(); g.showTeams = false; g.showRules = false; g.showQr = null; } // relance l'animation
      } else if (act === "setk") {
        if (cur) { g.kPrev = g.k; g.kAt = Date.now(); g.k = Math.max(0, Math.min(cur.songs.length - 1, Number(body.k) || 0)); g.started = false; g.phaseStart = 0; }
      } else {
        return json({ error: "action inconnue" }, 400);
      }
      await this.save("game");
      if (g.status === "finished") await this.archive();
      return json({ ok: true });
    }

    // ---- palmarès : les vainqueurs de chaque soirée restent gardés (même après une remise à zéro)
    if (path === "/hof" && method === "GET") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      return json({ list: (await this.ctx.storage.get("hof")) || [] });
    }
    if (path === "/hof/get" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const list = (await this.ctx.storage.get("hof")) || [], e = list.find((x) => x.id === Number(body.id));
      if (!e) return json({ error: "introuvable" }, 404);
      const ph = await this.ctx.storage.get(e.podium.map((_, i) => "hofph:" + e.id + ":" + i));
      return json({ entry: e, photos: e.podium.map((_, i) => ph.get("hofph:" + e.id + ":" + i) || null) });
    }
    if (path === "/hof/delete" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const list = (await this.ctx.storage.get("hof")) || [], id = Number(body.id);
      await this.ctx.storage.put("hof", list.filter((x) => x.id !== id));
      await this.ctx.storage.delete([0, 1, 2].map((i) => "hofph:" + id + ":" + i));
      return json({ ok: true });
    }

    if (path === "/review" && method === "POST") {
      if (who !== "anim" && who !== "aide") return json({ error: "non autorisé" }, 401);
      if (who === "aide" && !this.aideTeams(this.aideOf(code)).includes(Number(body.teamId))) return json({ error: "cette équipe est confiée à un autre arbitre" }, 403);
      const it = ((this.results[body.m] || {})[body.teamId] || [])[body.i];
      if (!it || !["t", "a"].includes(body.field) || !["ok", "ko", "doubt"].includes(body.status)) return json({ error: "invalide" }, 400);
      it[body.field] = body.status;
      if (isOne(this.setup.manches[body.m])) { it.t = body.status; it.a = body.status; } // une seule réponse : elle vaut titre + artiste
      await this.save("results");
      if (who === "aide") { // 🧑‍⚖️ l'animateur voit ce que font ses arbitres
        const g = this.game; g.revFeed = (g.revFeed || []).slice(-29);
        g.revFeed.push({ n: (this.aideOf(code) || {}).n || "Arbitre", m: Number(body.m), t: Number(body.teamId), i: Number(body.i), f: body.field, s: body.status, at: Date.now() });
        await this.save("game");
      }
      if (this.game.status === "finished") await this.archive();
      return json({ ok: true });
    }

    // ---- équipes pendant la partie : ajouter / retirer / renommer / changer de téléphone, sans rien remettre à zéro
    if (path === "/teams/live" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const T = this.setup.teams, op = body.op;
      const t = T.find((x) => x.id === Number(body.id));
      const mkCode = () => { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let c; do { c = ""; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; } while (T.some((x) => x.code === c)); return c; };
      const mems = (x) => (Array.isArray(x) ? x : String(x || "").split(/[,;\n]/)).map((y) => clip(String(y).trim(), 80)).filter(Boolean).slice(0, 40);
      if (op === "add") {
        if (T.length >= 60) return json({ error: "60 équipes maximum" }, 400);
        // numéro jamais utilisé dans cette partie (pour ne pas récupérer les réponses d'une équipe retirée)
        const used = [0, ...T.map((x) => x.id)];
        [...Object.values(this.answers || {}), ...Object.values(this.results || {}), this.adjust || {}].forEach((o) => Object.keys(o || {}).forEach((k) => used.push(Number(k) || 0)));
        const id = Math.max(...used) + 1;
        const nt = { id, name: clip(body.name, 40).trim() || "Équipe " + id, code: mkCode(), members: mems(body.members) };
        T.push(nt);
        await this.save("setup");
        return json({ ok: true, team: nt });
      }
      if (!t) return json({ error: "équipe inconnue" }, 404);
      if (op === "del") {
        this.setup.teams = T.filter((x) => x.id !== t.id);
        if (this.game.showQr) this.game.showQr = null;
        if (this.game.showTeams) this.game.showTeams = false;
        await this.save("setup", "game");
        if (this.game.status === "finished") await this.archive();
        return json({ ok: true });
      }
      if (op === "edit") {
        if (typeof body.name === "string") {
          const nm = clip(body.name, 40).replace(/\s+/g, " ").trim();
          if (nm.length < 1) return json({ error: "nom vide" }, 400);
          t.name = nm;
        }
        if (body.members != null) t.members = mems(body.members);
        await this.save("setup");
        return json({ ok: true, team: t });
      }
      if (op === "recode") { // nouveau QR code : l'ancien téléphone est déconnecté
        t.code = mkCode(); delete this.seen[t.code];
        await this.save("setup");
        return json({ ok: true, team: t });
      }
      return json({ error: "opération inconnue" }, 400);
    }

    if (path === "/adjust" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      this.adjust[body.teamId] = Math.max(-100, Math.min(100, Number(body.value) || 0));
      await this.save("adjust");
      if (this.game.status === "finished") await this.archive();
      return json({ ok: true });
    }

    // ---- parties enregistrées
    // ---- 📁 Mes parties
    if (path === "/arch" && method === "GET") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      return json({ list: (await this.ctx.storage.get("archIndex")) || [], current: this.setup.archId || null });
    }
    if (path === "/arch/new" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      let id; try { id = await this.archiveCurrent(body.name); } catch (e) { return json({ error: e.message }, 409); }
      const keepT = !!body.keepTeams, T = this.setup.teams;
      await this.clearLive();
      this.game = defaultGame(); this.answers = {}; this.results = {}; this.adjust = {};
      this.setup.teams = keepT ? T.map((t) => ({ ...t })) : [];
      if (body.clearManches) this.setup.manches = [];
      delete this.setup.venue; // 📍 nouvelle partie : on redemande où l'on joue
      this.setup.mLock = false; this.setup.teamsLocked = false; // nouvelle partie : rien n'est verrouillé
      this.setup.joinOpen = false; delete this.setup.archId; delete this.setup.loadedFrom;
      if (body.newName) this.setup.name = clip(body.newName, 60);
      await this.save("game", "answers", "results", "adjust", "setup", "photos", "joined");
      return json({ ok: true, archived: id });
    }
    if (path === "/arch/open" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const snap = await this.ctx.storage.get("arch:" + body.id);
      if (!snap) return json({ error: "partie introuvable" }, 404);
      if (this.setup.archId !== body.id) { try { await this.archiveCurrent(); } catch (e) { return json({ error: e.message }, 409); } }
      await this.clearLive();
      const { codes, aides } = this.setup;
      this.setup = { ...defaultSetup(), ...snap.setup, codes, aides, archId: body.id };
      this.game = snap.game || defaultGame(); this.answers = snap.answers || {}; this.results = snap.results || {}; this.adjust = snap.adjust || {};
      this.joined = snap.joined || []; this.photos = {};
      for (const c of Object.keys(snap.photos || {})) { const d = await this.ctx.storage.get("aph:" + body.id + ":" + c); if (d) { await this.ctx.storage.put("photo:" + c, d); this.photos[c] = snap.photos[c]; } }
      for (const j of this.joined) if (j.f) { const d = await this.ctx.storage.get("afa:" + body.id + ":" + j.pid); if (d) await this.ctx.storage.put("face:" + j.pid, d); else delete j.f; }
      await this.save("game", "answers", "results", "adjust", "setup", "photos", "joined");
      return json({ ok: true });
    }
    if (path === "/arch/save" && method === "POST") { // ranger la partie actuelle sans repartir à zéro (ou la renommer)
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      let id; try { id = await this.archiveCurrent(body.name); } catch (e) { return json({ error: e.message }, 409); }
      await this.save("setup");
      return json({ ok: true, id });
    }
    if (path === "/arch/rename" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const idx = (await this.ctx.storage.get("archIndex")) || [], x = idx.find((y) => y.id === body.id);
      if (x) { x.name = clip(body.name, 60).trim() || x.name; await this.ctx.storage.put("archIndex", idx); }
      return json({ ok: true });
    }
    if (path === "/arch/delete" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const idx = ((await this.ctx.storage.get("archIndex")) || []).filter((x) => x.id !== body.id);
      await this.archDelBlobs(body.id); await this.ctx.storage.delete("arch:" + body.id); await this.ctx.storage.put("archIndex", idx);
      if (this.setup.archId === body.id) { delete this.setup.archId; await this.save("setup"); }
      return json({ ok: true });
    }

    if (path === "/saves" && method === "GET") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const idx = (await this.ctx.storage.get("savesIndex")) || [];
      // anciennes sauvegardes : on calcule leur durée une fois
      let changed = false;
      for (const x of idx) if (x.min == null) { const sv = await this.ctx.storage.get("save:" + x.id); if (sv) { x.min = estMinutes(sv); changed = true; } }
      if (changed) await this.ctx.storage.put("savesIndex", idx);
      return json({ saves: idx, current: this.setup.loadedFrom || null });
    }
    if (path === "/saves" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const idx = (await this.ctx.storage.get("savesIndex")) || [];
      const name = clip(body.name, 60).trim() || this.setup.name || "Partie";
      let id = body.id && idx.find((x) => x.id === body.id) ? body.id : null;
      if (!id) {
        if (idx.length >= 30) return json({ error: "30 parties maximum : supprimez-en une" }, 409);
        id = "p" + Date.now().toString(36);
      }
      const { codes, aides, ...rest } = this.setup;
      const snap = JSON.parse(JSON.stringify(rest));
      delete snap.loadedFrom;
      await this.ctx.storage.put("save:" + id, snap);
      const info = { id, name, savedAt: Date.now(), teams: this.setup.teams.length, manches: this.setup.manches.length, songs: this.setup.manches.reduce((a, m) => a + m.songs.length, 0), min: estMinutes(this.setup) };
      const i = idx.findIndex((x) => x.id === id);
      if (i >= 0) idx[i] = info; else idx.unshift(info);
      await this.ctx.storage.put("savesIndex", idx);
      this.setup.loadedFrom = { id, name };
      await this.save("setup");
      return json({ ok: true, id });
    }
    // 📚 Mes manches enregistrées (réutilisables d'une partie à l'autre, partageables par fichier)
    if (path === "/mlib" && method === "GET") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      return json({ mlib: (await this.ctx.storage.get("mlib")) || [] });
    }
    if (path === "/mlib" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const list = (await this.ctx.storage.get("mlib")) || [];
      const ms = cleanManches(Array.isArray(body.manches) ? body.manches : [body.manche]).filter((m) => m.songs.length);
      if (!ms.length) return json({ error: "manche vide" }, 400);
      if (body.combo) { // 🎛 combo = programme complet (toutes les manches, dans l'ordre)
        if (list.length >= 80) return json({ error: "80 éléments maximum : supprimez-en" }, 409);
        list.unshift({ id: "c" + Date.now().toString(36), name: clip(body.name, 60) || "Mon combo", savedAt: Date.now(), combo: true, manches: ms });
        await this.ctx.storage.put("mlib", list);
        return json({ ok: true, n: ms.length });
      }
      if (list.length + ms.length > 80) return json({ error: "80 manches maximum : supprimez-en" }, 409);
      ms.forEach((m, i) => list.unshift({ id: "m" + Date.now().toString(36) + i, name: clip(ms.length === 1 && body.name ? body.name : m.title, 60), savedAt: Date.now(), manche: m }));
      await this.ctx.storage.put("mlib", list);
      return json({ ok: true, n: ms.length });
    }
    if (path === "/mlib/delete" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const list = ((await this.ctx.storage.get("mlib")) || []).filter((x) => x.id !== body.id);
      await this.ctx.storage.put("mlib", list);
      return json({ ok: true });
    }

    if (path === "/saves/load" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      if (this.game.status === "running") return json({ error: "une partie est en cours : remettez-la à zéro d'abord" }, 409);
      const idx = (await this.ctx.storage.get("savesIndex")) || [];
      const info = idx.find((x) => x.id === body.id);
      const snap = info && (await this.ctx.storage.get("save:" + body.id));
      if (!snap) return json({ error: "partie introuvable" }, 404);
      this.setup = Object.assign(defaultSetup(), snap, { codes: this.setup.codes, aides: this.setup.aides || [], baseUrl: this.setup.baseUrl, loadedFrom: { id: info.id, name: info.name } });
      if (!snap.defs2) { // partie enregistrée avant les nouveaux réglages par défaut
        if (Number(this.setup.extractSec) === 15) this.setup.extractSec = 10;
        if (this.setup.scoring && this.setup.scoring.title === 1 && this.setup.scoring.artist === 1) this.setup.scoring = { title: 1, artist: 2 };
      }
      if (!snap.defs3 && Number(this.setup.answerSec) === 10) this.setup.answerSec = 15;
      this.setup.defs3 = true;
      this.game = defaultGame();
      this.answers = {}; this.results = {}; this.adjust = {};
      await this.save("setup", "game", "answers", "results", "adjust");
      return json({ ok: true });
    }
    if (path === "/saves/delete" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const idx = ((await this.ctx.storage.get("savesIndex")) || []).filter((x) => x.id !== body.id);
      await this.ctx.storage.put("savesIndex", idx);
      await this.ctx.storage.delete("save:" + body.id);
      if (this.setup.loadedFrom && this.setup.loadedFrom.id === body.id) { delete this.setup.loadedFrom; await this.save("setup"); }
      return json({ ok: true });
    }

    if (path === "/testfill" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const g = this.game;
      if (g.status !== "running" || g.states[g.m] !== "open") return json({ error: "aucune manche ouverte" }, 409);
      const cur = this.setup.manches[g.m];
      const typo = (s) => (s.length > 4 ? s.slice(0, 2) + s.slice(3) : s + "x");
      this.answers[g.m] = this.answers[g.m] || {};
      this.setup.teams.forEach((t) => {
        this.answers[g.m][t.id] = cur.songs.map((s) => {
          const r = Math.random();
          if (r < 0.35) return { t: s.t, a: s.a };
          if (r < 0.6) return { t: typo(s.t), a: typo(s.a.split(" ").pop()) };
          if (r < 0.75) return { t: s.t, a: "" };
          if (r < 0.88) return { t: "", a: s.a };
          return { t: "je ne sais pas", a: "inconnu" };
        });
      });
      await this.save("answers");
      return json({ ok: true });
    }

    // ⏪ Récupérer une partie effacée : retour du serveur à une heure passée (30 jours max, réversible)
    if (path === "/restore" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      const st = this.ctx.storage;
      if (!st.getBookmarkForTime || !st.onNextSessionRestoreBookmark) return json({ error: "récupération indisponible sur ce serveur" }, 400);
      let bm = typeof body.bm === "string" ? body.bm : null;
      const ts = Number(body.ts) || 0;
      if (!bm) {
        if (!ts || ts > Date.now() || ts < Date.now() - 30 * 864e5 + 60000) return json({ error: "heure invalide (30 derniers jours seulement)" }, 400);
        try { bm = await st.getBookmarkForTime(ts); } catch (e) { return json({ error: "impossible de trouver cette heure : " + e.message }, 400); }
      }
      let undo = null;
      try { undo = await st.onNextSessionRestoreBookmark(bm); } catch (e) { return json({ error: "récupération refusée : " + e.message }, 400); }
      setTimeout(() => { try { this.ctx.abort("restauration"); } catch (e) {} }, 300); // redémarre l'objet : la restauration se fait au réveil
      return json({ ok: true, undo });
    }

    if (path === "/played/reset" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      this.played = [];
      await this.save("played");
      return json({ ok: true });
    }

    if (path === "/reset" && method === "POST") {
      if (who !== "anim") return json({ error: "non autorisé" }, 401);
      this.game = defaultGame();
      this.answers = {}; this.results = {}; this.adjust = {};
      if (body.mode === "soiree") { for (const j of this.joined) if (j.f) await this.ctx.storage.delete("face:" + j.pid); this.setup.teams = []; this.joined = []; this.setup.joinOpen = false; await this.save("joined"); }
      // 📸 nouvelle partie = nouvelles photos d'équipe (les anciennes sont effacées)
      for (const c of Object.keys(this.photos)) await this.ctx.storage.delete("photo:" + c);
      this.photos = {};
      await this.save("game", "answers", "results", "adjust", "setup", "photos");
      return json({ ok: true });
    }

    return json({ error: "introuvable" }, 404);
  }
}

