import puppeteer from "@cloudflare/puppeteer";

const WELCOME = [
  "Hello guys welcome to sniffer bot by @g4rvx7",
  "",
  "Token commands:",
  "• /settoken &lt;token&gt; — save your Hotstar token (7 days)",
  "• /token — check saved token",
  "• /clear — remove saved token",
  "",
  "Extraction commands:",
  "• Send a Hotstar URL — auto JHS manifest extraction",
  "• /jhs &lt;url&gt; [eng,hin] — JHS manifest + hdntl",
  "• /m3u &lt;url&gt; [eng,hin] — export hotstar.m3u",
  "• /live — list current Hotstar live events",
  "• /json &lt;url&gt; — capture JSON responses",
  "• Send any other URL — browser manifest sniff",
].join("\n");

const MANIFEST_URL = /\.(m3u8|mpd)(\?|#|$)/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const AD_URL = /hesads\.|black_screen|doubleclick|googlesyndication|\/(ads?|vast|preroll)\//i;
const MEDIA_URL = /\.(mp4|webm|mkv|m4v)(\?|#|$)/i;

const HS_LIVE_NOW_API =
  "https://www.hotstar.com/api/internal/bff/v2/slugs/in/browse/editorial/live-now/1271392364";
const HS_WATCH_API =
  "https://www.hotstar.com/api/internal/bff/v2/slugs/in/{slug}/watch";

const LANG_MAP = {
  eng: "ENGLISH", en: "ENGLISH",
  hin: "HINDI", hi: "HINDI",
  tam: "TAMIL", ta: "TAMIL",
  tel: "TELUGU", te: "TELUGU",
  kan: "KANNADA", kn: "KANNADA",
  mal: "MALAYALAM", ml: "MALAYALAM",
  ben: "BENGALI", bn: "BENGALI",
  mar: "MARATHI", mr: "MARATHI",
  guj: "GUJARATI", gu: "GUJARATI",
  pan: "PUNJABI", pun: "PUNJABI",
};

const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Sniffer bot is running");
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      const { message } = await request.json();
      if (message?.text) await handle(message, env);
    } catch (err) {
      console.error(err);
    }
    return new Response("OK");
  },
};

async function handle(message, env) {
  const chat = message.chat.id;
  const userId = String(message.from?.id || chat);
  const text = message.text.trim();

  if (text.startsWith("/start")) return send(env, chat, WELCOME);
  if (env.ALLOWED_ID && String(message.from?.id) !== String(env.ALLOWED_ID)) {
    return send(env, chat, "This bot is private.");
  }

  if (text.startsWith("/settoken")) {
    const tok = text.replace(/^\/settoken(?:@\w+)?\s*/i, "").trim();
    if (!tok) {
      return send(env, chat, "Usage: <code>/settoken YOUR_HOTSTAR_TOKEN</code>");
    }
    if (!env.TOKEN_KV) {
      return send(env, chat, "❌ <code>TOKEN_KV</code> binding is missing in wrangler.jsonc.");
    }
    await saveUserToken(env, userId, tok);
    if (message.chat?.type !== "private") {
      await deleteMessage(env, chat, message.message_id);
    }
    return send(env, chat, "✅ Saved your Hotstar token (expires in 7 days). Now send a Hotstar link or <code>/jhs URL</code>.");
  }

  if (text === "/token" || text.startsWith("/token@")) {
    const tok = await getUserToken(env, userId);
    if (!tok) return send(env, chat, "No token saved. Use <code>/settoken &lt;token&gt;</code>.");
    const preview = `${tok.slice(0, 8)}…${tok.slice(-6)}`;
    return send(env, chat, `🔑 Active token: <code>${esc(preview)}</code>`);
  }

  if (text === "/clear" || text.startsWith("/clear@")) {
    await clearUserToken(env, userId);
    return send(env, chat, "🗑️ Cleared saved Hotstar token.");
  }

  if (text === "/live" || text.startsWith("/live ") || text.startsWith("/live@")) {
    const status = await send(env, chat, "📡 <b>Fetching Hotstar live events…</b>");
    try {
      const token = await getUserToken(env, userId);
      const events = await fetchHotstarLiveEvents(token);
      if (!events.length) {
        return send(env, chat, "❌ <b>No live events returned</b> (check token or Hotstar response).", status?.message_id);
      }
      const lines = events.slice(0, 20).map((ev, i) =>
        `${i + 1}. <b>${esc(ev.line1)}</b>: ${esc(ev.line2)}\n<code>${esc(ev.url)}</code>`
      );
      return send(env, chat, `✅ <b>Live Events (${events.length})</b>\n\n${lines.join("\n\n")}`, status?.message_id);
    } catch (err) {
      return send(env, chat, `❌ <b>Live fetch failed:</b> ${esc(String(err.message).slice(0, 300))}`, status?.message_id);
    }
  }

  const url = text.match(/https?:\/\/\S+/i)?.[0];
  if (!url) {
    return send(env, chat, "Send a full URL starting with http:// or https://, or use /settoken or /live.");
  }

  const wantJson = /^\/json(?:@\w+)?\b/i.test(text);
  const wantJhs = /^\/jhs(?:@\w+)?\b/i.test(text);
  const wantM3u = /^\/m3u(?:@\w+)?\b/i.test(text);
  const useJhs = wantJhs || wantM3u || isHotstarUrl(url);

  if (useJhs) {
    const token = await getUserToken(env, userId);
    if (!token) {
      return send(env, chat, "⚠️ No Hotstar token saved yet. Send <code>/settoken &lt;token&gt;</code> first.");
    }
    const status = await send(env, chat, "⚡ <b>Extracting JHS manifest…</b>");
    const langs = parseLangs(text);
    try {
      const res = await fetchHotstarStreams(url, langs, token);
      if (!res.streams.length) {
        return send(
          env,
          chat,
          "❌ <b>No manifest returned.</b> Token may be expired/geo-locked, or Cloudflare edge IP was blocked.",
          status?.message_id
        );
      }
      if (wantM3u) {
        await sendFile(env, chat, "hotstar.m3u", buildM3u(res.title, res.logo, res.streams));
        return send(env, chat, `✅ <b>${esc(res.title)}</b> (${res.streams.length} streams)`, status?.message_id);
      }
      const blocks = res.streams.slice(0, 8).map((s, i) => {
        const tok = extractHdntl(s.url);
        return `${i + 1}. <b>${esc(s.lang)}</b> (${s.type})\n<code>${esc(s.url)}</code>` +
          (tok ? `\nCookie: <code>hdntl=${esc(tok)}</code>` : "");
      });
      let out = `✅ <b>${esc(res.title)}</b>`;
      for (const b of blocks) if (out.length + b.length < 3800) out += "\n\n" + b;
      await send(env, chat, out, status?.message_id);
      if (res.streams.length > 3) {
        await sendFile(env, chat, "hotstar.m3u", buildM3u(res.title, res.logo, res.streams));
      }
      return;
    } catch (err) {
      return send(env, chat, `❌ <b>JHS failed:</b> ${esc(String(err.message).slice(0, 300))}`, status?.message_id);
    }
  }

  const status = await send(env, chat, "🔎 <b>Sniffing…</b> about 20 seconds");
  const started = Date.now();

  try {
    const r = await sniff(url, env);
    const info = `<b>Page:</b> ${esc(r.title || "untitled")}\n<b>HTTP:</b> ${r.code || "?"} · <b>Time:</b> ${Math.round((Date.now() - started) / 1000)}s`;

    if (wantJson) {
      if (!r.json.length) return send(env, chat, `❌ <b>No JSON found</b>\n${info}`, status?.message_id);
      await sendFile(env, chat, "capture.json", JSON.stringify(r.json, null, 2));
      return send(env, chat, `✅ <b>${r.json.length} JSON responses captured</b>\n${info}`, status?.message_id);
    }

    if (!r.found.size) {
      return send(env, chat, `❌ <b>No manifest found</b>\n<b>Reason:</b> ${esc(reason(r))}\n${info}`, status?.message_id);
    }

    const list = [...r.found].sort((a, b) => MEDIA_URL.test(a[0]) - MEDIA_URL.test(b[0])).slice(0, 5);
    const blocks = list.map(([link, m], i) =>
      `🎬 <b>${i + 1}. ${label(link, m.body)}</b>${details(m.body)}\n` +
      `<code>${esc(link)}</code>\nReferer: <code>${esc((m.referer || "none").slice(0, 150))}</code>`
    );
    const buttons = list
      .filter(([link]) => link.length <= 256)
      .map(([link], i) => [{ text: `Copy link ${i + 1}`, copy_text: { text: link } }]);

    let out = `✅ <b>Found ${r.found.size}</b>\n${info}`;
    for (const b of blocks) if (out.length + b.length < 3600) out += "\n\n" + b;
    out += `\n\n<b>User-Agent:</b>\n<code>${esc(r.agent)}</code>`;
    await send(env, chat, out, status?.message_id, buttons);
    if (r.found.size > 5 || list.some(([link]) => !out.includes(esc(link)))) {
      await sendFile(env, chat, "links.txt", [...r.found.keys()].join("\n\n"));
    }
  } catch (err) {
    console.error(err);
    const msg = String(err.message);
    const why = /429|limit/i.test(msg)
      ? "Cloudflare browser limit reached. Wait 20 seconds or try /jhs."
      : msg.slice(0, 300);
    return send(env, chat, `❌ <b>Failed</b>\n<b>Reason:</b> ${esc(why)}`, status?.message_id);
  }
}

async function saveUserToken(env, userId, token) {
  await env.TOKEN_KV.put(`hs_tok:${userId}`, token.trim(), { expirationTtl: 60 * 60 * 24 * 7 });
}

async function getUserToken(env, userId) {
  const saved = await env.TOKEN_KV?.get(`hs_tok:${userId}`);
  return (saved || env.HOTSTAR_TOKEN || "").trim();
}

async function clearUserToken(env, userId) {
  await env.TOKEN_KV?.delete(`hs_tok:${userId}`);
}

function isHotstarUrl(url) {
  try {
    return /(?:^|\.)hotstar\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function parseLangs(text) {
  const found = [...text.matchAll(/\b(eng|en|hin|hi|tam|ta|tel|te|kan|kn|mal|ml|ben|bn|mar|mr|guj|gu|pan|pun)\b/gi)]
    .map((m) => m[1].toLowerCase());
  return found.length ? [...new Set(found)] : ["eng", "hin", "tam", "tel", "kan", "mal"];
}

function hotstarHeaders(token) {
  const ver = "26.05.10.2";
  const h = {
    "User-Agent": `Hotstar;in.startv.hotstar.dplus.tv/${ver} (Android/14; tv)`,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en",
    "X-HS-Platform": "androidtv",
    "X-Country-Code": "in",
    "X-HS-Accept-language": "eng",
    "X-HS-Client": `platform:androidtv;app_id:in.startv.hotstar.dplus.tv;app_version:${ver};os:Android;os_version:14;schema_version:0.0.1690`,
    "x-hs-app": "260510002",
    "X-Request-Id": crypto.randomUUID(),
    "x-hs-request-id": crypto.randomUUID(),
    "x-hs-device-id": crypto.randomUUID(),
    "Origin": "https://www.hotstar.com",
    "Referer": "https://www.hotstar.com/in/",
  };
  if (token) h["x-hs-usertoken"] = token;
  return h;
}

async function fetchHotstarJson(url, token) {
  const res = await fetch(url, { headers: hotstarHeaders(token) });
  const raw = await res.text();
  const t = raw.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) {
    throw new Error(`HTTP ${res.status}: ${t.replace(/\s+/g, " ").slice(0, 120)}`);
  }
  try {
    return JSON.parse(t);
  } catch {
    throw new Error(`HTTP ${res.status} invalid JSON`);
  }
}

function extractSlug(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] === "in") parts.shift();
    if (parts[parts.length - 1] === "watch") parts.pop();
    return parts.join("/");
  } catch {
    return "";
  }
}

function rewriteLiveHost(url) {
  try {
    const parsed = new URL(url);
    const ph = parsed.searchParams.get("playback_host") || parsed.hostname;
    const m = ph.match(/^(live\d+)m?p?(?:-|\.|$)/i);
    if (m) {
      parsed.hostname = `${m[1].toLowerCase()}p.hotstar.com`;
      for (const k of ["signature", "expires", "key-pair-id"]) parsed.searchParams.delete(k);
      return parsed.toString();
    }
  } catch {}
  return url;
}

function extractHdntl(url) {
  try {
    const base = String(url || "").split("|")[0];
    const u = new URL(base);
    const tok = u.searchParams.get("hdntl") || u.searchParams.get("hdnea") || "";
    return tok.replace(/^(hdntl|hdnea)=/i, "");
  } catch {
    return "";
  }
}

async function fetchHotstarLiveEvents(token) {
  const caps = encodeURIComponent(JSON.stringify({
    ads: ["non_ssai"],
    audio_channel: ["stereo"],
    container: ["fmp4", "ts"],
    package: ["hls", "dash"],
    resolution: ["sd", "hd", "fhd"],
    video_codec: ["h264"],
  }));
  const data = await fetchHotstarJson(`${HS_LIVE_NOW_API}?client_capabilities=${caps}&lang=eng`, token);
  const spaces = data?.success?.page?.spaces || {};
  const out = [];
  const seen = new Set();

  for (const space of Object.values(spaces)) {
    for (const ww of space?.widget_wrappers || []) {
      const wData = ww?.widget?.data || {};
      const items = [
        ...(Array.isArray(wData.items) ? wData.items : []),
        ...(Array.isArray(wData.cards) ? wData.cards : []),
      ];
      for (const item of items) {
        const card = item?.horizontal_content_card?.data || item?.content_card?.data || item || {};
        const slug = card?.actions?.on_click?.[0]?.page_navigation?.page_slug || card.web_url || card.slug || "";
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        const fullUrl = slug.startsWith("http")
          ? slug
          : `https://www.hotstar.com${slug.startsWith("/") ? "" : "/in/"}${slug}`;
        out.push({
          line1: card.title_line1 || card.line1 || "LIVE",
          line2: card.title_line2 || card.line2 || card.title || slug,
          url: fullUrl,
        });
      }
    }
  }
  return out;
}

async function fetchHotstarStreams(url, langs, token) {
  const slug = extractSlug(url);
  if (!slug) throw new Error("Could not parse Hotstar slug from URL");
  const caps = encodeURIComponent(JSON.stringify({
    ads: ["non_ssai", "ssai"],
    audio_channel: ["stereo"],
    container: ["fmp4", "ts"],
    dvr: ["short"],
    dynamic_range: ["sdr", "hdr"],
    encryption: ["widevine", "plain"],
    ladder: ["web", "tv", "phone"],
    package: ["hls", "dash"],
    resolution: ["sd", "hd", "fhd"],
    video_codec: ["h264", "h265"],
  }));

  const streams = [];
  const seenUrl = new Set();
  let title = slug.split("/").slice(-2, -1)[0]?.replace(/-/g, " ").toUpperCase() || "HOTSTAR";
  let logo = "";

  for (const lang of langs) {
    const apiUrl = `${HS_WATCH_API.replace("{slug}", slug)}?search_query=live&client_capabilities=${caps}&lang=${lang}`;
    let data;
    try {
      data = await fetchHotstarJson(apiUrl, token);
    } catch {
      continue;
    }
    const spaces = data?.success?.page?.spaces || {};
    for (const sec of Object.values(spaces)) {
      for (const ww of sec?.widget_wrappers || []) {
        const pc = ww?.widget?.data?.player_config;
        if (!pc) continue;
        const assets = [
          pc.media_asset,
          ...(Array.isArray(pc.media_asset_v2) ? pc.media_asset_v2 : [pc.media_asset_v2]),
        ].filter(Boolean);
        for (const asset of assets) {
          for (const variant of ["primary", "fallback"]) {
            const rawUrl = asset?.[variant]?.content_url;
            if (!rawUrl || (!rawUrl.includes(".m3u8") && !rawUrl.includes(".mpd"))) continue;
            const finalUrl = rewriteLiveHost(rawUrl);
            if (seenUrl.has(finalUrl)) continue;
            seenUrl.add(finalUrl);
            streams.push({
              lang: LANG_MAP[lang] || lang.toUpperCase(),
              type: rawUrl.includes(".mpd") ? "DASH" : "HLS",
              url: finalUrl,
            });
          }
        }
        const imgSrc = pc?.image?.src || "";
        if (!logo && imgSrc) {
          logo = imgSrc.startsWith("http")
            ? imgSrc
            : `https://img1.hotstarext.com/image/upload/${imgSrc.replace(/^\/+/, "")}`;
        }
      }
    }
  }

  return { title, logo, streams };
}

function buildM3u(title, logo, streams) {
  const out = ["#EXTM3U", `#EXTM3U-TITLE:${title}`, ""];
  streams.forEach((s, i) => {
    const tok = extractHdntl(s.url);
    out.push(`#EXTINF:-1 tvg-id="${i + 1}" tvg-name="${title}"${logo ? ` tvg-logo="${logo}"` : ""} group-title="${title}", ${s.lang} ${s.type} @g4rvx7`);
    out.push(`#EXTHTTP:{"Origin":"https://www.hotstar.com/","Referer":"https://www.hotstar.com/"${tok ? `,"Cookie":"hdntl=${tok}"` : ""}}`);
    out.push(s.url);
    out.push("");
  });
  return out.join("\n");
}

function reason(r) {
  if (r.code === 403 || r.code === 429 || /just a moment|access denied/i.test(r.title)) return "The site blocked the bot’s browser.";
  if (r.code >= 400) return `The page returned error ${r.code}.`;
  if (!r.hasVideo) return "No video player seen. It may need login, extra clicks, or be the wrong page.";
  return "A player was seen but requested no manifest. It may use a direct file, or did not start.";
}

function label(link, body = "") {
  if (/\.mpd/i.test(link) || body.includes("<MPD")) return "DASH";
  return MEDIA_URL.test(link) ? "Video file" : "HLS";
}

function details(body = "") {
  const quality = [...new Set([...body.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) => m[1] + "p"))];
  const drm = /ContentProtection|SAMPLE-AES/.test(body);
  return (quality.length ? ` · ${quality.join(", ")}` : "") + (drm ? " · 🔒 DRM protected" : "");
}

async function sendFile(env, chat, name, content) {
  const form = new FormData();
  form.append("chat_id", chat);
  form.append("document", new Blob([content]), name);
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  if (!res.ok) throw new Error("Telegram could not send the file");
}

async function deleteMessage(env, chat_id, message_id) {
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id, message_id }),
  }).catch(() => {});
}

async function sniff(url, env) {
  const browser = await puppeteer.launch(env.MYBROWSER);
  const r = { found: new Map(), json: [], title: "", code: 0, hasVideo: false, agent: "" };
  const pending = [];
  const add = (link, info = {}) => {
    if (!/^https?:/i.test(link) || AD_URL.test(link) || r.found.size >= 50) return;
    const old = r.found.get(link) || {};
    r.found.set(link, { referer: info.referer || old.referer, body: info.body || old.body });
  };
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    r.agent = await browser.userAgent();

    const inspect = async (res) => {
      const headers = res.headers();
      const type = headers["content-type"] || "";
      const kind = res.request().resourceType();
      const referer = res.request().headers().referer;
      const isManifest = MANIFEST_URL.test(res.url()) || MANIFEST_TYPE.test(type);
      if (isManifest || /^video\/(mp4|webm|x-matroska)/i.test(type)) add(res.url(), { referer });
      if (!isManifest && !["xhr", "fetch", "document"].includes(kind)) return;
      if (Number(headers["content-length"] || 0) > 2000000) return;

      const body = await res.text().catch(() => "");
      if (body.startsWith("#EXTM3U") || /^\s*(<\?xml[^>]*>\s*)?<MPD[\s>]/.test(body)) {
        add(res.url(), { referer, body });
      } else if (/json/i.test(type) && r.json.length < 20 && body.length < 200000) {
        let data = body;
        try { data = JSON.parse(body); } catch {}
        r.json.push({ url: res.url(), status: res.status(), data });
      }
    };
    page.on("request", (req) => {
      if (MANIFEST_URL.test(req.url()) || MEDIA_URL.test(req.url())) add(req.url(), { referer: req.headers().referer });
    });
    page.on("response", (res) => pending.push(inspect(res).catch(() => {})));
    page.on("popup", (popup) => popup?.close().catch(() => {}));

    const main = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch((err) => {
      if (err.name !== "TimeoutError" && !r.found.size) throw err;
    });
    r.code = main?.status();
    await sleep(3000);

    for (let tap = 0; tap < 5; tap++) {
      await page.bringToFront().catch(() => {});
      await page.mouse.click(640, 360).catch(() => {});
      for (const frame of page.frames()) {
        const seen = await frame.evaluate(() => {
          document.querySelector(".vjs-big-play-button, .jw-icon-display, .plyr__control--overlaid, [aria-label=\"Play\"]")?.click();
          const videos = [...document.querySelectorAll("video")];
          videos.forEach((v) => { v.muted = true; v.play().catch(() => {}); });
          const html = document.documentElement.innerHTML.replace(/\\\//g, "/").replace(/&amp;/g, "&");
          const links = [
            ...(html.match(/https?:\/\/[^\s"'<>\\]+\.(m3u8|mpd|mp4)[^\s"'<>\\]*/gi) || []),
            ...performance.getEntriesByType("resource").map((x) => x.name).filter((n) => /\.(m3u8|mpd|mp4)(\?|#|$)/i.test(n)),
            ...videos.map((v) => v.currentSrc).filter(Boolean),
          ];
          return { hasVideo: videos.length > 0, links, referer: location.href };
        }).catch(() => null);
        if (!seen) continue;
        r.hasVideo ||= seen.hasVideo;
        seen.links.filter((l) => MANIFEST_URL.test(l) || MEDIA_URL.test(l))
          .forEach((l) => add(l, { referer: seen.referer }));
      }
      await sleep(2500);
    }
    r.title = await page.title().catch(() => "");
    await Promise.race([Promise.allSettled(pending), sleep(2000)]);
  } finally {
    await browser.close();
  }
  return r;
}

async function send(env, chat_id, html, message_id, buttons) {
  const call = async (text) => {
    const res = await fetch(
      `https://api.telegram.org/bot${env.BOT_TOKEN}/${message_id ? "editMessageText" : "sendMessage"}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id, message_id, text, parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: Array.isArray(buttons) ? { inline_keyboard: buttons } : buttons,
        }),
      }
    );
    return res.json();
  };
  let data = await call(html);
  if (!data.ok) data = await call(html.replace(/<\/?tg-emoji[^>]*>/g, ""));
  if (!data.ok) console.error(data.description);
  return data.result;
}
