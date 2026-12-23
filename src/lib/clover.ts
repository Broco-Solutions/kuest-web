import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { products } from "../data/products";
import { validateCart, cartTotal } from "./cart";

const json = (data: object, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const id = /^[a-zA-Z0-9_-]{8,128}$/;
function configuration() {
  const { CLOVER_MODE: mode, CLOVER_MERCHANT_ID: merchant, CLOVER_API_KEY: key,
    CLOVER_WEBHOOK_SECRET: secret, SITE_URL: site, UPSTASH_REDIS_REST_URL: db,
    UPSTASH_REDIS_REST_TOKEN: token } = process.env;
  if (!merchant || !key || !secret || !site || !db || !token || !/^https:\/\/[a-z0-9.-]+\.upstash\.io$/.test(db)) return null;
  if (mode === "live") {
    if (process.env.VERCEL_ENV !== "production" || process.env.CLOVER_LIVE_ENABLED !== "true" ||
        site !== "https://kuest-electric.com") return null;
  } else if (mode !== "sandbox" || process.env.VERCEL_ENV === "production" ||
    !/^https:\/\/[a-z0-9.-]+$/.test(site) || site === "https://kuest-electric.com") return null;
  const base = mode === "live" ? "https://api.clover.com" : "https://apisandbox.dev.clover.com";
  return { mode, merchant, key, secret, site, db, token, base };
}
type Config = NonNullable<ReturnType<typeof configuration>>;
export function cloverSlugs() {
  if (!configuration()) return [];
  const enabled = process.env.CLOVER_PRODUCT_SLUGS?.split(",").map(s => s.trim()) ?? [];
  return products.filter(p => enabled.includes(p.slug)).map(p => p.slug);
}

// Only emit allowlisted categories, never provider text, keys, URLs or order data.
function providerError(value: unknown) {
  if (typeof value !== "string") return "unclassified";
  const code = value.trim().split(/[ :]/, 1)[0].toUpperCase();
  return ["WRONGPASS", "NOAUTH", "NOPERM", "WRONGTYPE", "OOM", "ERR",
    "UNAUTHORIZED", "FORBIDDEN", "INVALID_REQUEST", "INVALID_TOKEN", "BAD_REQUEST",
    "NOT_FOUND", "RATE_LIMITED", "VALIDATION_ERROR"].includes(code) ? code : "unclassified";
}

type RedisTrace = { report?: (status: number, result: string) => void };
async function redis(c: Config & RedisTrace, cmd: string, key: string, ...args: string[]): Promise<string | null> {
  const response = await fetch(c.db, {
    method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(4000),
    headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" },
    body: JSON.stringify([cmd, "kuest:" + c.mode + ":" + c.merchant + ":" + key, ...args]),
  });
  if (!response.ok && !c.report) throw new Error("Store unavailable");
  const data = await response.json().catch((error: unknown) => {
    c.report?.(response.status, error instanceof SyntaxError ? "invalid_json" : "body_read_failed");
    throw error;
  });
  const result = data?.result;
  const error = data?.error;
  const valid = result === null || typeof result === "string";
  c.report?.(response.status, error ? providerError(error) : !data ? "invalid_json" :
    !response.ok ? "http_error" : !valid ? "invalid_result" : result === null ? "empty" : "ok");
  if (!response.ok) throw new Error("Store unavailable");
  if (error || !valid) throw new Error("Store error");
  return result;
}

export async function createCloverCheckout(request: Request) {
  const traceId = randomUUID();
  const started = Date.now();
  let stage = "configuration";
  const trace = (status: number, result: string) =>
    console.info("checkout_stage", { traceId, stage, status, result, elapsedMs: Date.now() - started });
  const c = configuration();
  if (!c) {
    console.error("checkout_failed", { traceId, stage, status: 503 });
    return json({ error: "Online checkout is unavailable." }, 503);
  }
  stage = "validation";
  console.info("checkout_started", { traceId, stage });
  if (request.headers.get("origin") !== c.site) return json({ error: "Invalid origin." }, 403);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return json({}, 415);
  const attempt = request.headers.get("idempotency-key") ?? "";
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(attempt)) return json({}, 400);
  if (Number(request.headers.get("content-length")) > 4096) return json({}, 413);
  let items: ReturnType<typeof validateCart>;
  let customer: { firstName: string; lastName: string; email: string };
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw) > 4096) return json({}, 413);
    const body = JSON.parse(raw);
    items = validateCart(body.items);
    if (Object.keys(body).some(k => !["items", "customer"].includes(k))) return json({}, 400);
    const { firstName, lastName, email } = body.customer;
    if (![firstName, lastName, email].every(v => typeof v === "string" && v.trim() && v.length <= 128) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Check your name and email." }, 400);
    customer = { firstName: firstName.trim(), lastName: lastName.trim(), email };
  } catch { return json({ error: "Please check your bag and contact details." }, 400); }
  const allowed = cloverSlugs();
  if (items.some(i => !allowed.includes(i.slug))) return json({ error: "Item unavailable." }, 409);
  const lineItems = items.map(i => {
    const p = products.find(p => p.slug === i.slug)!;
    return { name: p.name, note: ["Miami showroom pickup", i.color].filter(Boolean).join(" / "),
      price: Math.round(p.price * 100), unitQty: i.quantity };
  });
  const hash = createHash("sha256").update(JSON.stringify({ lineItems, customer })).digest("hex");
  const lock = "attempt:" + attempt;
  // Log only fixed stage names and HTTP codes. Provider errors may contain customer data.
  const store = { ...c, report: trace };
  stage = "redis_lock";
  let cloverHttpStatus: number | null = null;
  try {
    if (!await redis(store, "SET", lock, "busy", "NX", "EX", "45")) {
      stage = "redis_read_attempt";
      const cached = await redis(store, "GET", lock);
      if (!cached || cached === "busy") return json({ error: "Please wait before retrying." }, 409);
      stage = "cached_session";
      const prior = JSON.parse(cached);
      if (prior.hash !== hash) return json({}, 409);
      stage = "redis_read_payment";
      if (await redis(store, "GET", "paid:" + prior.sessionId)) return json({}, 409);
      stage = "complete";
      trace(200, "cached_checkout");
      return json({ url: prior.url, sessionId: prior.sessionId });
    }
    stage = "clover_request";
    const response = await fetch(c.base + "/invoicingcheckoutservice/v1/checkouts", {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + c.key, "X-Clover-Merchant-Id": c.merchant, "Content-Type": "application/json" },
      body: JSON.stringify({ customer, tips: { enabled: false }, shoppingCart: { lineItems },
        redirectUrls: { success: c.site + "/checkout/success?session_id={CHECKOUT_SESSION_ID}", failure: c.site + "/cart" } }),
    });
    cloverHttpStatus = response.status;
    const payload = await response.json().catch((error: unknown) => {
      trace(response.status, error instanceof SyntaxError ? "invalid_json" : "body_read_failed");
      throw error;
    });
    if (!response.ok) {
      trace(response.status, payload ? providerError(payload.code ?? payload.error?.code ?? payload.error) : "invalid_json");
      throw new Error("Checkout unavailable");
    }
    stage = "clover_session";
    const href = payload?.href;
    const sessionId = payload?.checkoutSessionId;
    trace(response.status, !payload ? "invalid_json" : typeof href !== "string" ? "missing_href" :
      typeof sessionId !== "string" || !id.test(sessionId) ? "invalid_session_id" : "fields_present");
    if (typeof href !== "string") throw new Error("Invalid session");
    stage = "clover_redirect";
    const url = new URL(href);
    if (typeof sessionId !== "string" || !id.test(sessionId) || url.protocol !== "https:" ||
      !url.hostname.endsWith(".clover.com") || url.port || url.username || url.password) throw new Error("Invalid session");
    trace(response.status, "validated");
    stage = "redis_save_order";
    const order = JSON.stringify({ items, cents: cartTotal(items), created: Date.now() });
    if (!await redis(store, "SET", "order:" + sessionId, order, "NX", "EX", "604800")) throw new Error("Duplicate session");
    stage = "redis_save_attempt";
    await redis(store, "SET", lock, JSON.stringify({ hash, url: url.href, sessionId }), "EX", "840");
    stage = "complete";
    trace(200, "checkout_ready");
    return json({ url: url.href, sessionId });
  } catch (error) {
    const timeout = error instanceof Error && error.name === "TimeoutError";
    console.error("checkout_failed", { traceId, stage, status: 502, cloverHttpStatus, timeout, elapsedMs: Date.now() - started });
    return json({ error: "Unable to open checkout. Please wait a minute and retry." }, 502);
  }
}

export async function cloverWebhook(request: Request) {
  const c = configuration();
  if (!c) return json({}, 503);
  const header = request.headers.get("clover-signature") ?? "";
  const t = header.match(/(?:^|,\s*)t=(\d+)(?:,|$)/)?.[1];
  const signature = header.match(/(?:^|,\s*)v1=([\da-f]{64})(?:,|$)/i)?.[1];
  if (!t || !signature || Math.abs(Date.now() / 1000 - Number(t)) > 300) return json({}, 401);
  const raw = await request.text();
  const expected = createHmac("sha256", c.secret).update(t + "." + raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return json({}, 401);
  let event;
  try { event = JSON.parse(raw); } catch { return json({}, 400); }
  if (event?.merchantId !== c.merchant || event.type !== "PAYMENT" || typeof event.data !== "string" ||
    !id.test(event.data) || typeof event.id !== "string" || !id.test(event.id)) return json({}, 400);
  if (event.status !== "APPROVED") return json({ received: true });
  try {
    const session = event.data;
    if (!await redis(c, "GET", "order:" + session)) return json({}, 404);
    const inserted = await redis(c, "SET", "paid:" + session, event.id, "NX", "EX", "604800");
    if (!inserted && await redis(c, "GET", "paid:" + session) !== event.id) return json({}, 409);
    return json({ received: true });
  } catch { return json({}, 503); }
}

export async function cloverStatus(session?: string): Promise<"paid" | "pending" | "failed" | "unavailable"> {
  const c = configuration();
  if (!c || !session || !id.test(session)) return "unavailable";
  try {
    if (!await redis(c, "GET", "order:" + session)) return "unavailable";
    return await redis(c, "GET", "paid:" + session) ? "paid" : "pending";
  } catch { return "unavailable"; }
}
