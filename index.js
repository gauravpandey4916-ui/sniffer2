import puppeteer from "@cloudflare/puppeteer";

const WELCOME = "Hello guys welcome to sniffer bot by @g4rvx7";
const HELP = "🔎 Send a page URL to find video manifests.\n🧩 /json URL captures the JSON the page loads.\n📊 /usage shows your daily limit.\n❓ /help shows this message.";
const EXT = "m3u8|mpd|f4m|mp4|webm|mkv|m4v|mov|flv|avi|3gp|mp3|m4a|aac|ogg|opus|wav|flac|vtt|srt|ass|ttml";
const MANIFEST_URL = /\.(m3u8|mpd|f4m)(\?|#|$)|\.ism[l]?\/manifest/i;
const MEDIA_URL = new RegExp(`\\.(${EXT})(\\?|#|$)`, "i");
const DAILY = 600; // free browser seconds per day
const MANIFEST_TYPE = /mpegurl|dash\+xml|f4m|vnd\.ms-sstr/i;
const MEDIA_TYPE = /^(video\/(?!mp2t|iso\.segment)|audio\/|text\/vtt)/i;
const AD_URL = /doubleclick\.|googlesyndication|googleadservices|imasdk\.|adnxs\.|popads|popcash|propellerads|exoclick|hesads\.|black_screen|\/(ads|vast|vmap|preroll)\//i;
const BUDGET = 25000; // total sniffing time, including browser start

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

async function handle(message, env) {
  const chat = message.chat.id;
  const text = message.text.trim();
  if (text.startsWith("/start")) return send(env, chat, `${WELCOME}\n\n${HELP}`);
  if (text.startsWith("/help")) return send(env, chat, HELP);
  if (env.ALLOWED_ID && String(message.from?.id) !== env.ALLOWED_ID) return send(env, chat, "🔒 This bot is private.");
  if (text.startsWith("/usage")) return send(env, chat, meter(await usage(env)));

  const urls = [...text.matchAll(/https?:\/\/\S+/gi)].map((m) => m[0]).slice(0, 3);
  if (!urls.length) return send(env, chat, "⚠️ Send a full URL starting with http:// or https://");
  const wantJson = text.startsWith("/json");

  if (urls.length > 1) {
    await send(env, chat, `📋 <b>Queued ${urls.length} links</b>, one at a time…`);
    for (const one of urls) await sniffOne(one, wantJson, env, chat);
    return;
  }
  return sniffOne(urls[0], wantJson, env, chat);
}

async function sniffOne(url, wantJson, env, chat) {
  const started = Date.now();
  const status = await send(env, chat, "🔎 <b>Sniffing…</b> usually under 30 seconds");
  const edit = (html, buttons) => send(env, chat, html, status?.message_id, buttons);

  try {
    // A manifest link needs no browser
    const direct = !wantJson && (MANIFEST_URL.test(url) || MEDIA_URL.test(url));
    if (!direct && (await usage(env))?.used >= DAILY) return edit(limitText());
    const r = direct ? { found: new Map([[url, {}]]), json: [] } : await sniff(url, env);
    const stats = meter(await usage(env));
    const info = `📄 ${esc((r.title || "untitled").slice(0, 100))}\n⏱ ${Math.round((Date.now() - started) / 1000)}s` +
      (r.code ? ` · HTTP ${r.code}` : "") + `\n\n${stats}`;

    if (wantJson) {
      if (!r.json.length) return edit(`❌ <b>No JSON found</b>\n${info}\n\n<b>Reason:</b> ${r.code >= 400 || r.timedOut ? reason(r) : "The page loaded no JSON responses."}`);
      await sendFile(env, chat, "capture.json", JSON.stringify(r.json, null, 2));
      return edit(`✅ <b>${r.json.length} JSON responses captured</b>\n${info}`);
    }
    if (!r.found.size) return edit(`❌ <b>No manifest found</b>\n${info}\n\n<b>Reason:</b> ${reason(r)}`);

    // Master playlists first, direct video files last
    const rank = ([link, m]) => (/#EXT-X-STREAM-INF|<MPD/.test(m.body) ? 0 : MEDIA_URL.test(link) ? 2 : 1);
    const all = [...r.found].sort((a, b) => rank(a) - rank(b));
    let out = `✅ <b>Found ${all.length}</b>\n${info}`;
    const buttons = [];
    let shown = 0;
    for (const [link, m] of all.slice(0, 10)) {
      const block = `\n\n🎬 <b>${shown + 1}. ${label(link, m.body)}</b>${details(m.body)}\n<code>${esc(link)}</code>` +
        (m.referer ? `\nReferer: <code>${esc(m.referer.slice(0, 200))}</code>` : "");
      if (out.length + block.length > 3600) break;
      out += block;
      shown++;
      if (link.length <= 256) buttons.push([{ text: `📋 Copy link ${shown}`, copy_text: { text: link } }]);
    }
    if (r.agent) out += `\n\n<b>User-Agent:</b>\n<code>${esc(r.agent)}</code>`;
    await edit(out, buttons);
    if (shown < all.length) await sendFile(env, chat, "links.txt", all.map(([link]) => link).join("\n\n"));
  } catch (err) {
    console.error(err);
    if (/time limit exceeded|limit exceeded for today/i.test(String(err.message))) {
      await usage(env, DAILY);
      return edit(limitText());
    }
    return edit(`❌ <b>Failed</b>\n<b>Reason:</b> ${esc(explain(String(err.message)))}`);
  }
}

function explain(msg) {
  if (/429|rate limit/i.test(msg)) return "Browser limit hit. Retry after 20 seconds. If it keeps failing, today’s limit is used up.";
  if (/NAME_NOT_RESOLVED/.test(msg)) return "That website address does not exist.";
  if (/CERT|SSL/.test(msg)) return "The website has a broken security certificate.";
  if (/CONNECTION|ADDRESS_UNREACHABLE/.test(msg)) return "The website refused or dropped the connection.";
  if (/start in time/.test(msg)) return "The browser was slow to start. Try again.";
  return msg.replace(/cloudflare/gi, "server").slice(0, 300);
}

// Daily usage, counted by the bot (approximate). add = seconds just used
async function usage(env, add = 0) {
  if (!env.USAGE) return null;
  const key = new Date().toISOString().slice(0, 10); // resets at 00:00 UTC
  try {
    const u = (await env.USAGE.get(key, "json")) || { used: 0, count: 0 };
    if (add) {
      u.used = Math.min(DAILY, u.used + add);
      if (add < DAILY) u.count++;
      await env.USAGE.put(key, JSON.stringify(u), { expirationTtl: 172800 });
    }
    return u;
  } catch (err) {
    console.error(err);
    return null;
  }
}

function resetIn() {
  const mins = Math.ceil((86400000 - (Date.now() % 86400000)) / 60000);
  return `${Math.floor(mins / 60)}h ${mins % 60}m (00:00 UTC)`;
}

function meter(u) {
  if (!u) return "📊 Usage tracking is not available.";
  const left = Math.max(0, DAILY - u.used);
  const bar = "▰".repeat(Math.round((u.used / DAILY) * 10)).padEnd(10, "▱");
  const average = u.count ? u.used / u.count : 15;
  return `📊 ${bar} ${Math.round(u.used / 60 * 10) / 10}/10 min used\n🔁 About ${Math.floor(left / average)} sniffs left\n♻️ Resets in ${resetIn()}`;
}

const limitText = () => `⛔ <b>Daily limit reached</b>\n♻️ Resets in ${resetIn()}`;

function reason(r) {
  if ([401, 403, 429].includes(r.code) || /just a moment|access denied|captcha/i.test(r.title)) return "The site blocked the bot or needs a login.";
  if (r.code >= 400) return `The page returned error ${r.code}.`;
  if (r.timedOut) return "The page was too slow and the time limit was reached.";
  if (!r.hasVideo) return "No video player was seen. Check that this is the page that plays the video.";
  return "A player was seen but no manifest loaded. It may need a login or extra steps.";
}

function label(link, body = "") {
  if (body.includes("<MPD")) return "DASH";
  if (body.startsWith("#EXTM3U")) return "HLS";
  if (/\.ism[l]?\/manifest/i.test(link)) return "Smooth Streaming";
  const ext = link.match(MEDIA_URL)?.[1]?.toLowerCase();
  if (!ext) return "Stream";
  if (/vtt|srt|ass|ttml/.test(ext)) return `Subtitle (${ext})`;
  return ext === "m3u8" ? "HLS" : ext === "mpd" ? "DASH" : ext.toUpperCase();
}

function details(body = "") {
  const quality = [...new Set([...body.matchAll(/RESOLUTION=\d+x(\d+)|height="(\d+)"/g)].map((m) => (m[1] || m[2]) + "p"))];
  return (quality.length ? ` · ${quality.join(", ")}` : "") + (/ContentProtection|SAMPLE-AES/.test(body) ? " · 🔒 DRM" : "");
}

async function sniff(url, env) {
  const deadline = Date.now() + BUDGET;
  const left = () => Math.max(0, deadline - Date.now());
  const r = { found: new Map(), json: [], title: "", code: 0, hasVideo: false, agent: "", timedOut: false };
  let firstHit = 0, master = false, loaded = 0; // loaded = time the page opened

  const launching = puppeteer.launch(env.MYBROWSER);
  const browser = await Promise.race([launching, sleep(12000)]);
  if (!browser) {
    launching.then((b) => b.close()).catch(() => {});
    throw new Error("Browser did not start in time");
  }

  const opened = Date.now(); // browser time starts here
  const add = (link, info = {}) => {
    if (!/^https?:/i.test(link) || AD_URL.test(link) || r.found.size >= 50) return;
    const old = r.found.get(link) || {};
    r.found.set(link, { referer: info.referer || old.referer, body: info.body || old.body || "" });
    firstHit ||= Date.now();
    if (/#EXT-X-STREAM-INF|<MPD/.test(info.body || "")) master = true;
  };
  // Finish early once the main playlist is in
  const done = () => left() === 0 ||
    (firstHit ? Date.now() - firstHit > (master ? 1500 : 6000) : !r.hasVideo && Date.now() - loaded > 10000);

  const explore = async () => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    r.agent = await browser.userAgent();

    // Block ads, heavy files, and ad redirects that leave the page
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const link = req.url();
      const redirect = loaded && req.isNavigationRequest() && req.frame() === page.mainFrame();
      if (redirect || AD_URL.test(link) || ["image", "font"].includes(req.resourceType())) {
        return void req.abort().catch(() => {});
      }
      if (MANIFEST_URL.test(link) || MEDIA_URL.test(link)) add(link, { referer: req.headers().referer });
      req.continue().catch(() => {});
    });
    page.on("popup", (popup) => popup?.close().catch(() => {}));
    page.on("dialog", (dialog) => dialog.dismiss().catch(() => {}));

    page.on("response", async (res) => {
      try {
        const headers = res.headers();
        const type = headers["content-type"] || "";
        const referer = res.request().headers().referer;
        const isManifest = MANIFEST_URL.test(res.url()) || MANIFEST_TYPE.test(type);
        if (isManifest || MEDIA_TYPE.test(type)) add(res.url(), { referer });
        if (!isManifest && !["xhr", "fetch", "document"].includes(res.request().resourceType())) return;
        if (Number(headers["content-length"] || 0) > 2000000) return;

        const body = await res.text();
        if (body.startsWith("#EXTM3U") || /^\s*(<\?xml[^>]*>\s*)?<MPD[\s>]/.test(body)) {
          add(res.url(), { referer, body });
        } else if (/json/i.test(type) && r.json.length < 20 && body.length < 200000) {
          let data = body;
          try { data = JSON.parse(body); } catch {}
          r.json.push({ url: res.url(), status: res.status(), data });
        }
      } catch {} // redirects and closed pages have no body
    });

    const main = await page.goto(url, { waitUntil: "domcontentloaded", timeout: Math.min(12000, left() || 1) }).catch((err) => {
      if (err.name !== "TimeoutError" && !r.found.size) throw err;
    });
    r.code = main?.status() || 0;
    r.title = await page.title().catch(() => "");
    loaded = Date.now();
    if (r.code >= 400) return;
    await sleep(1500);

    while (!done()) {
      if (!firstHit) await page.mouse.click(640, 360).catch(() => {});
      await Promise.all(page.frames().map(async (frame) => {
        const seen = await Promise.race([frame.evaluate(scan, EXT), sleep(1500)]).catch(() => null);
        if (!seen) return;
        r.hasVideo ||= seen.hasVideo;
        seen.links.filter((l) => MANIFEST_URL.test(l) || MEDIA_URL.test(l))
          .forEach((l) => add(l, { referer: seen.referer }));
      }));
      await sleep(1500);
    }
    r.title = (await page.title().catch(() => "")) || r.title;
  };

  try {
    await Promise.race([explore(), sleep(left()).then(() => { r.timedOut = !loaded; })]);
  } finally {
    await Promise.race([browser.close().catch(() => {}), sleep(3000)]);
    // Count the time whether the sniff passed or failed
    await usage(env, Math.max(1, (Date.now() - opened) / 1000));
  }
  return r;
}

// Runs inside each frame: press play, then collect links
function scan(ext) {
  const pattern = new RegExp(`https?://[^\\s"'<>\\\\]+(\\.(${ext})|\\.isml?/manifest)[^\\s"'<>\\\\]*`, "gi");
  document.querySelector('.vjs-big-play-button, .jw-icon-display, .plyr__control--overlaid, [aria-label="Play"]')?.click();
  const videos = [...document.querySelectorAll("video")];
  videos.forEach((v) => { v.muted = true; if (v.paused) v.play().catch(() => {}); });
  const html = document.documentElement.innerHTML.replace(/\\\//g, "/").replace(/&amp;/g, "&");
  return {
    hasVideo: videos.length > 0,
    referer: location.href,
    links: [
      ...(html.match(pattern) || []),
      ...[...document.querySelectorAll("source[src], track[src]")].map((x) => x.src),
      ...performance.getEntriesByType("resource").map((x) => x.name),
      ...videos.map((v) => v.currentSrc),
    ],
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Sends a message, or edits one when message_id is given
async function send(env, chat_id, text, message_id, buttons) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${message_id ? "editMessageText" : "sendMessage"}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      chat_id, message_id, text, parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: buttons && { inline_keyboard: buttons },
    }),
  });
  const data = await res.json();
  if (!data.ok) console.error(data.description);
  return data.result;
}

async function sendFile(env, chat, name, content) {
  const form = new FormData();
  form.append("chat_id", chat);
  form.append("document", new Blob([content]), name);
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error("Telegram could not send the file");
}
