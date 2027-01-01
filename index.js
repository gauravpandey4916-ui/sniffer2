import puppeteer from "@cloudflare/puppeteer";

const WELCOME = "Hello guys welcome to sniffer bot by @g4rvx7\n\nSend a page URL to find manifests.\nSend /json URL to capture JSON data.";
const MANIFEST_URL = /\.(m3u8|mpd)(\?|#|$)/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;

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
    return new Response("OK"); // always 200 so Telegram does not resend
  },
};

const ICON = { search: "🔎", ok: "✅", fail: "❌", link: "🎬" };
const e = (name) => ICON[name];
// Links that are ads or placeholders, not the video
const AD_URL = /hesads\.|black_screen|doubleclick|googlesyndication|\/(ads?|vast|preroll)\//i;
const MEDIA_URL = /\.(mp4|webm|mkv|m4v)(\?|#|$)/i;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function handle(message, env) {
  const chat = message.chat.id;
  const text = message.text.trim();

  if (text.startsWith("/start")) return send(env, chat, WELCOME);
  if (env.ALLOWED_ID && String(message.from?.id) !== env.ALLOWED_ID) {
    return send(env, chat, "This bot is private.");
  }
  const url = text.match(/https?:\/\/\S+/i)?.[0];
  if (!url) return send(env, chat, "Send a full URL starting with http:// or https://");

  const wantJson = text.startsWith("/json");
  const status = await send(env, chat, `${e("search")} <b>Sniffing…</b> about 20 seconds`);
  const edit = (html) => send(env, chat, html, status?.message_id);
  const started = Date.now();

  try {
    const r = await sniff(url, env);
    const info = `<b>Page:</b> ${esc(r.title || "untitled")}\n<b>HTTP:</b> ${r.code || "?"} · <b>Time:</b> ${Math.round((Date.now() - started) / 1000)}s`;

    if (wantJson) {
      if (!r.json.length) return edit(`${e("fail")} <b>No JSON found</b>\n${info}\n\n<b>Reason:</b> ${reason(r)}`);
      await sendFile(env, chat, "capture.json", JSON.stringify(r.json, null, 2));
      return edit(`${e("ok")} <b>${r.json.length} JSON responses captured</b>\n${info}`);
    }

    if (!r.found.size) return edit(`${e("fail")} <b>No manifest found</b>\n${info}\n\n<b>Reason:</b> ${reason(r)}`);

    // Manifests first, direct video files after
    const list = [...r.found].sort((a, b) => MEDIA_URL.test(a[0]) - MEDIA_URL.test(b[0])).slice(0, 5);
    const blocks = list.map(([link, m], i) =>
      `${e("link")} <b>${i + 1}. ${label(link, m.body)}</b>${details(m.body)}\n` +
      `<code>${esc(link)}</code>\nReferer: <code>${esc((m.referer || "none").slice(0, 150))}</code>`);
    // Copy buttons only take up to 256 characters
    const buttons = list.map(([link], i) => [link, i]).filter(([link]) => link.length <= 256)
      .map(([link, i]) => [{ text: `Copy link ${i + 1}`, copy_text: { text: link } }]);

    let out = `${e("ok")} <b>Found ${r.found.size}</b>\n${info}`;
    for (const b of blocks) if (out.length + b.length < 3600) out += "\n\n" + b;
    out += `\n\n<b>User-Agent:</b>\n<code>${esc(r.agent)}</code>`;
    await send(env, chat, out, status?.message_id, buttons);
    // Anything that did not fit in the message goes in a file
    if (r.found.size > 5 || list.some(([link]) => !out.includes(esc(link)))) {
      await sendFile(env, chat, "links.txt", [...r.found.keys()].join("\n\n"));
    }
  } catch (err) {
    console.error(err);
    const msg = String(err.message);
    const why = /429|limit/i.test(msg) ? "Cloudflare browser limit reached. Wait 20 seconds, or until tomorrow if today’s free minutes are used up."
      : /ERR_NAME_NOT_RESOLVED/.test(msg) ? "That website address does not exist."
      : msg.slice(0, 300);
    return edit(`${e("fail")} <b>Failed</b>\n<b>Reason:</b> ${esc(why)}`);
  }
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

async function sendFile(env, chat, name, content) {
  const form = new FormData();
  form.append("chat_id", chat);
  form.append("document", new Blob([content]), name);
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  if (!res.ok) throw new Error("Telegram could not send the file");
}

function details(body = "") {
  const quality = [...new Set([...body.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) => m[1] + "p"))];
  const drm = /ContentProtection|SAMPLE-AES/.test(body);
  return (quality.length ? ` · ${quality.join(", ")}` : "") + (drm ? " · 🔒 DRM protected" : "");
}

async function sniff(url, env) {
  const browser = await puppeteer.launch(env.MYBROWSER);
  const r = { found: new Map(), json: [], title: "", code: 0, hasVideo: false, agent: "" };
  const pending = [];
  // Merge, so a later request does not erase the playlist text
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

    // Ad popups steal the clicks, so close them
    page.on("popup", (popup) => popup?.close().catch(() => {}));

    const main = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch((err) => {
      // A direct file link aborts navigation but is still captured
      if (err.name !== "TimeoutError" && !r.found.size) throw err;
    });
    r.code = main?.status();
    await sleep(3000);

    for (let tap = 0; tap < 5; tap++) {
      await page.bringToFront().catch(() => {});
      await page.mouse.click(640, 360).catch(() => {});
      for (const frame of page.frames()) {
        const seen = await frame.evaluate(() => {
          document.querySelector('.vjs-big-play-button, .jw-icon-display, .plyr__control--overlaid, [aria-label="Play"]')?.click();
          const videos = [...document.querySelectorAll("video")];
          videos.forEach((v) => { v.muted = true; v.play().catch(() => {}); });
          // Also look in the page source and the frame's own network log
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

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Sends a message, or edits one when message_id is given
async function send(env, chat_id, html, message_id, buttons) {
  const call = async (text) => {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${message_id ? "editMessageText" : "sendMessage"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id, message_id, text, parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: Array.isArray(buttons) ? { inline_keyboard: buttons } : buttons,
      }),
    });
    return res.json();
  };
  let data = await call(html);
  // If a premium emoji ID is rejected, retry with normal emoji
  if (!data.ok) data = await call(html.replace(/<\/?tg-emoji[^>]*>/g, ""));
  if (!data.ok) console.error(data.description);
  return data.result;
}
