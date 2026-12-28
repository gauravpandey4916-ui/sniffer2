import puppeteer from "@cloudflare/puppeteer";

const WELCOME = "Hello guys welcome to sniffer bot by @g4rvx7\n\nSend me a page URL and I will look for M3U8/MPD manifests.";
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

async function handle(message, env) {
  const chat = message.chat.id;
  const text = message.text.trim();
  if (text.startsWith("/start")) return send(env, chat, WELCOME);

  // Optional: set ALLOWED_ID to your Telegram user ID to protect your quota
  if (env.ALLOWED_ID && String(message.from?.id) !== env.ALLOWED_ID) {
    return send(env, chat, "This bot is private.");
  }

  const url = text.match(/https?:\/\/\S+/i)?.[0];
  if (!url) return send(env, chat, "Send a full URL starting with http:// or https://");

  await send(env, chat, "Sniffing... this takes about 20 seconds.");
  try {
    const found = await sniff(url, env);
    if (!found.size) return send(env, chat, "No manifest found on this page.");
    const list = [...found].slice(0, 10)
      .map(([link, referer], i) => `${i + 1}. ${link}\nReferer: ${referer || "none"}`)
      .join("\n\n");
    return send(env, chat, `Found ${found.size}:\n\n${list}`);
  } catch (err) {
    console.error(err);
    return send(env, chat, "Failed: " + String(err.message).slice(0, 300));
  }
}

async function sniff(url, env) {
  const browser = await puppeteer.launch(env.MYBROWSER);
  const found = new Map(); // manifest URL -> referer
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });

    // Same idea as Eruda's Network tab
    page.on("request", (req) => {
      if (MANIFEST_URL.test(req.url())) found.set(req.url(), req.headers().referer);
    });
    page.on("response", (res) => {
      if (MANIFEST_TYPE.test(res.headers()["content-type"] || "")) {
        found.set(res.url(), res.request().headers().referer);
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch((e) => {
      if (e.name !== "TimeoutError") throw e;
    });
    await sleep(3000);

    // Try to start the player
    await page.mouse.click(640, 360).catch(() => {});
    for (const frame of page.frames()) {
      frame.evaluate(() => {
        const v = document.querySelector("video");
        if (v) { v.muted = true; v.play().catch(() => {}); }
      }).catch(() => {});
    }
    await sleep(7000);
  } finally {
    await browser.close();
  }
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(env, chat_id, text) {
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id, text: text.slice(0, 4096), link_preview_options: { is_disabled: true } }),
  });
}
