/**
 * Sana: e-commerce sales assistant (Gemini + Express, Node.js).
 *
 * Chalane ka tareeqa:
 *   npm install
 *   .env.example ko copy kar ke .env banayen aur us mein GEMINI_API_KEY likhen
 *   npm start
 * Phir browser mein http://127.0.0.1:5000 kholein.
 *
 * Files:
 *   system_prompt.md  - bot ki shakhsiyat aur sales rules
 *   store_data.json   - aap ka store, policies aur products
 *   index.html        - chat interface
 *   orders.jsonl      - confirm hue orders yahan save hote hain
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import { GoogleGenAI, Type } from "@google/genai";

const BASE = path.dirname(fileURLToPath(import.meta.url));
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error("GEMINI_API_KEY set karein (file ke upar wali hidayat dekhein).");
  process.exit(1);
}

const ORDERS_FILE = process.env.ORDERS_FILE || path.join(BASE, "orders.jsonl");
const MAX_MESSAGE_CHARS = 800;
const MAX_MESSAGES_PER_SESSION = 80;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

const DATA = JSON.parse(fs.readFileSync(path.join(BASE, "store_data.json"), "utf-8"));
const STORE = DATA.store;
const PRODUCTS = new Map(DATA.products.map((p) => [p.id, p]));

// ---------- Gemini ka structured jawab ----------
const STAGES = [
  "greeting",
  "discovery",
  "recommend",
  "objection",
  "closing",
  "order_confirmed",
  "follow_up",
  "handoff",
];

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    reply: { type: Type.STRING },
    quick_replies: { type: Type.ARRAY, items: { type: Type.STRING } },
    product_ids: { type: Type.ARRAY, items: { type: Type.STRING } },
    stage: { type: Type.STRING, enum: STAGES },
    order: {
      type: Type.OBJECT,
      nullable: true,
      properties: {
        customer_name: { type: Type.STRING },
        phone: { type: Type.STRING },
        address: { type: Type.STRING },
        city: { type: Type.STRING },
        items: { type: Type.STRING },
        total_pkr: { type: Type.INTEGER },
      },
      required: ["customer_name", "phone", "address", "city", "items", "total_pkr"],
    },
  },
  required: ["reply", "quick_replies", "product_ids", "stage"],
};

const fmt = (n) => Number(n).toLocaleString("en-US");

function buildKnowledge() {
  const s = STORE;
  const lines = [
    `Store name: ${s.name}`,
    `Tagline: ${s.tagline}`,
    `Delivery: ${s.delivery}`,
    `Payment methods: ${s.payment.join(", ")}`,
    `Return / exchange: ${s.returns}`,
    `Open parcel: ${s.open_parcel}`,
    `Offers: ${s.offers.join("; ")}`,
    `Human support: ${s.support}`,
    "",
    "PRODUCT CATALOG (id | name | price | category | options | stock | description):",
  ];
  for (const p of DATA.products) {
    const old = p.old_price ? ` (pehle PKR ${fmt(p.old_price)})` : "";
    lines.push(
      `- ${p.id} | ${p.name} | PKR ${fmt(p.price)}${old} | ${p.category} | ` +
        `${p.options} | Stock: ${p.stock} | ${p.description}`
    );
  }
  return lines.join("\n");
}

const SYSTEM_PROMPT = fs
  .readFileSync(path.join(BASE, "system_prompt.md"), "utf-8")
  .replace("{{STORE_KNOWLEDGE}}", () => buildKnowledge());

const ai = new GoogleGenAI({ apiKey: API_KEY });

// Test mein isi ko badal kar mock chat lagaya jata hai.
export const deps = {
  createChat: () =>
    ai.chats.create({
      model: MODEL,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0.8,
        maxOutputTokens: 1500,
      },
    }),
};

// ---------- Sessions (memory mein; server restart par reset ho jate hain) ----------
const SESSIONS = new Map();
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function getSession(sid) {
  const now = Date.now();
  for (const [k, v] of SESSIONS) {
    if (now - v.last > SESSION_TTL_MS) SESSIONS.delete(k);
  }
  let sess = SESSIONS.get(sid);
  if (!sess) {
    sess = { chat: deps.createChat(), count: 0, last: now, lastOrder: null };
    SESSIONS.set(sid, sess);
  }
  sess.last = now;
  return sess;
}

function saveOrder(order, sid, sess) {
  const key = JSON.stringify(order);
  if (sess.lastOrder && sess.lastOrder.key === key) return sess.lastOrder.id; // wohi order dobara save na ho
  const id = "ORD-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  const record = {
    order_id: id,
    time: new Date().toISOString().slice(0, 19),
    session: sid,
    ...order,
    status: "new",
  };
  fs.appendFileSync(ORDERS_FILE, JSON.stringify(record) + "\n", "utf-8");
  sess.lastOrder = { key, id };
  return id;
}

const asStrings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

function normalizeOrder(o) {
  if (!o || typeof o !== "object") return null;
  const str = (x) => String(x ?? "").trim();
  const order = {
    customer_name: str(o.customer_name),
    phone: str(o.phone),
    address: str(o.address),
    city: str(o.city),
    items: str(o.items),
    total_pkr: Math.round(Number(o.total_pkr) || 0),
  };
  return order.customer_name && order.phone && order.address ? order : null;
}

function parseReply(rawText) {
  const text = String(rawText ?? "").trim();
  try {
    const j = JSON.parse(text);
    if (typeof j.reply === "string") {
      return {
        reply: j.reply.trim(),
        quick_replies: asStrings(j.quick_replies),
        product_ids: asStrings(j.product_ids),
        stage: STAGES.includes(j.stage) ? j.stage : "discovery",
        order: normalizeOrder(j.order),
      };
    }
  } catch {
    /* neeche plain text fallback */
  }
  return { reply: text, quick_replies: [], product_ids: [], stage: "discovery", order: null };
}

// ---------- Express ----------
export const app = express();
app.use(express.json({ limit: "20kb" }));

app.get("/", (_req, res) => res.sendFile(path.join(BASE, "index.html")));

app.get("/api/config", (_req, res) => {
  const keys = ["name", "tagline", "greeting", "starter_chips", "trust_badges", "support"];
  res.json(Object.fromEntries(keys.map((k) => [k, STORE[k]])));
});

app.post("/api/chat", async (req, res) => {
  const body = req.body || {};
  const text = String(body.message ?? "").trim().slice(0, MAX_MESSAGE_CHARS);
  let sid = String(body.session_id ?? "");
  if (!SID_RE.test(sid)) sid = crypto.randomUUID().replaceAll("-", "");
  if (!text) return res.status(400).json({ error: "Message khaali hai." });

  const sess = getSession(sid);
  if (sess.count >= MAX_MESSAGES_PER_SESSION) {
    return res.json({
      session_id: sid,
      reply: `Aap ki bohat si baatein ho chuki hain. Aage ki madad ke liye hamari team se rabta karein: ${STORE.support}`,
      quick_replies: [],
      products: [],
      stage: "handoff",
      order: null,
    });
  }
  sess.count += 1;

  let reply;
  try {
    const resp = await sess.chat.sendMessage({ message: text });
    reply = parseReply(resp.text);
    if (!reply.reply) throw new Error("empty reply");
  } catch (err) {
    console.error("Gemini error:", err?.message || err);
    return res.json({
      session_id: sid,
      reply:
        "Maazrat, abhi thori technical dikkat aa gayi hai. Dobara koshish karein, ya seedha team se baat karein: " +
        STORE.support,
      quick_replies: [],
      products: [],
      stage: "handoff",
      order: null,
    });
  }

  const products = reply.product_ids
    .filter((id) => PRODUCTS.has(id))
    .slice(0, 3)
    .map((id) => PRODUCTS.get(id));

  let orderOut = null;
  if (reply.order && reply.stage === "order_confirmed") {
    orderOut = { ...reply.order, order_id: saveOrder(reply.order, sid, sess) };
  }

  res.json({
    session_id: sid,
    reply: reply.reply,
    quick_replies: reply.quick_replies
      .map((q) => q.trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 4),
    products,
    stage: reply.stage,
    order: orderOut,
  });
});

// Kharab JSON bhejne par saaf 400
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: "Request theek nahi thi." });
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 5000);
  app.listen(port, "127.0.0.1", () => {
    console.log(`Sana chal rahi hai: http://127.0.0.1:${port}`);
  });
}
