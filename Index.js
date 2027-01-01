import puppeteer from "@cloudflare/puppeteer";

const WELCOME =
  "Hello guys welcome to sniffer bot by @g4rvx7\n\nSend me a page URL and I will look for M3U8/MPD manifests.";
const MANIFEST_URL = /\.(m3u8|mpd)(\?|#|$)|manifest|playlist|master/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml|octet-stream|text\/plain|json/i;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") return new Response("Sniffer bot is running");
    if (
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !==
      env.WEBHOOK_SECRET
    ) {
      return new Response("Forbidden", { status: 403 });
    }

    try {
      const update = await request.json();
      const message = update?.message;
      if (message?.text) {
        ctx.waitUntil(handle(message, env));
      }
    } catch (err) {
      console.error(err);
    }
    return new Response("OK");
  },
};

async function handle(message, env) {
  const chat = message.chat.id;
  const text = message.text.trim();
  if (text.startsWith("/start")) return send(env, chat, WELCOME);

  if (env.ALLOWED_ID && String(message.from?.id) !== env.ALLOWED_ID) {
    return send(env, chat, "This bot is private.");
  }

  const url = text.match(/https?:\/\/\S+/i)?.[0];
  if (!url || !isSafeHttpUrl(url)) {
    return send(env, chat, "Send a valid public http:// or https:// URL.");
  }

  await send(env, chat, "Sniffing... checking page & frames.");
  try {
    const found = await sniff(url, env);
    if (!found.size) return send(env, chat, "No manifest found on this page.");

    const list = [...found]
      .slice(0, 10)
      .map(
        ([link, meta], i) =>
          `${i + 1}. ${link}\nReferer: ${meta.referer || "none"}${meta.hasCookie ? " (cookie-gated)" : ""}`
      )
      .join("\n\n");

    return send(env, chat, `Found ${found.size}:\n\n${list}`);
  } catch (err) {
    console.error(err);
    return send(env, chat, "Failed: " + String(err.message || err).slice(0, 300));
  }
}

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase();
    return (
      h !== "localhost" &&
      !h.startsWith("127.") &&
      !h.startsWith("10.") &&
      !h.startsWith("192.168.") &&
      !h.startsWith("169.254.")
    );
  } catch {
    return false;
  }
}

async function sniff(url, env) {
  const browser = await puppeteer.launch(env.MYBROWSER); //
  const found = new Map(); // manifest URL -> { referer, hasCookie }

  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA); //
    await page.setViewport({ width: 1280, height: 720 });
    await page.setRequestInterception(true);

    page.on("request", (req) => {
      const reqUrl = req.url();
      const headers = req.headers();
      const resourceType = req.resourceType();

      // Block heavy non-media noise to speed up loads without breaking players
      if (["image", "font", "stylesheet"].includes(resourceType)) {
        return req.abort().catch(() => {});
      }

      if (/\.(m3u8|mpd)(\?|#|$)/i.test(reqUrl)) {
        found.set(reqUrl, {
          referer: headers.referer || url,
          hasCookie: Boolean(headers.cookie),
        });
      }
      req.continue().catch(() => {});
    });

    page.on("response", async (res) => {
      const resUrl = res.url();
      const headers = res.headers();
      const ct = (headers["content-type"] || "").toLowerCase();
      const reqHeaders = res.request().headers();

      if (
        /\.(m3u8|mpd)(\?|#|$)/i.test(resUrl) ||
        /mpegurl|dash\+xml/i.test(ct)
      ) {
        found.set(resUrl, {
          referer: reqHeaders.referer || url,
          hasCookie: Boolean(reqHeaders.cookie),
        });
        return;
      }

      // Inspect extensionless manifest/JSON responses when small
      if (MANIFEST_URL.test(resUrl) && MANIFEST_TYPE.test(ct)) {
        try {
          const body = await res.text();
          if (body.includes("#EXTM3U") || body.includes("<MPD")) {
            found.set(resUrl, {
              referer: reqHeaders.referer || url,
              hasCookie: Boolean(reqHeaders.cookie),
            });
          }
          for (const m of body.matchAll(/https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mpd)(?:\?[^\s"'<>\\]*)?/gi)) {
            found.set(m[0], {
              referer: reqHeaders.referer || url,
              hasCookie: Boolean(reqHeaders.cookie),
            });
          }
        } catch {
          // Ignore unreadable/streamed bodies
        }
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 }).catch((e) => {
      if (e.name !== "TimeoutError") throw e;
    });

    await sleep(2500);
    await triggerPlayers(page);
    await sleep(6000);
    await triggerPlayers(page);
    await sleep(4000);
  } finally {
    await browser.close(); //
  }

  return found;
}

async function triggerPlayers(page) {
  for (const frame of page.frames()) {
    await frame
      .evaluate(() => {
        const selectors = [
          "button[aria-label*='play' i]",
          ".vjs-big-play-button",
          ".jw-icon-playback",
          ".plyr__control--overlaid",
          "[class*='play']",
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el instanceof HTMLElement) el.click();
        }
        for (const v of document.querySelectorAll("video")) {
          v.muted = true;
          v.play().catch(() => {});
        }
      })
      .catch(() => {});
  }
  await page.mouse.click(640, 360).catch(() => {});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(env, chat_id, text) {
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id,
      text: text.slice(0, 4096),
      link_preview_options: { is_disabled: true },
    }),
  });
}
