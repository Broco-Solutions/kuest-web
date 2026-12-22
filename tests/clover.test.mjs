// Run with Node 24: node --test tests/clover.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";

function moduleUrl(name) {
  const src = readFileSync(new URL("../src/" + name + ".ts", import.meta.url), "utf8");
  const code = stripTypeScriptTypes(src).replaceAll('"../data/products"', () => JSON.stringify(moduleUrl("data/products")))
    .replaceAll('"./cart"', () => JSON.stringify(moduleUrl("lib/cart")));
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}
const { cloverStatus, cloverWebhook, createCloverCheckout, cloverSlugs } = await import(moduleUrl("lib/clover"));
const site = "https://test.example.org";
const merchant = "DEMO_MERCHANT";
const session = randomUUID();
const secret = randomUUID();
const key = randomUUID();
const slug = "jasion-thunder-pro";
const customer = { firstName: "Test", lastName: "Shopper", email: "test@example.org" };
const items = [{ slug, color: "Blue", quantity: 2 }];
const store = new Map();
let starts = 0;
Object.assign(process.env, { CLOVER_MODE: "sandbox", SITE_URL: site, VERCEL_ENV: "preview",
  CLOVER_MERCHANT_ID: merchant, CLOVER_API_KEY: randomUUID(), CLOVER_WEBHOOK_SECRET: secret,
  UPSTASH_REDIS_REST_URL: "https://mock.upstash.io", UPSTASH_REDIS_REST_TOKEN: randomUUID(), CLOVER_PRODUCT_SLUGS: slug });
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  if (url === "https://mock.upstash.io") {
    const [cmd, k, v, opt] = body;
    if (cmd === "GET") return Response.json({ result: store.get(k) ?? null });
    assert.equal(cmd, "SET");
    if (opt === "NX" && store.has(k)) return Response.json({ result: null });
    store.set(k, v);
    return Response.json({ result: "OK" });
  }
  assert.equal(url, "https://apisandbox.dev.clover.com/invoicingcheckoutservice/v1/checkouts");
  assert.equal(body.shoppingCart.lineItems[0].price, 340000);
  assert.equal(body.shoppingCart.lineItems[0].unitQty, 2);
  assert.match(body.shoppingCart.lineItems[0].note, /Blue/);
  starts++;
  return Response.json({ href: "https://sandbox.dev.clover.com/checkout/" + session, checkoutSessionId: session });
};
function start(bag = items, origin = site) {
  return createCloverCheckout(new Request(site, { method: "POST", headers: {
    origin, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ items: bag, customer }) }));
}
function notify(fields = {}, signing = secret, time = Math.floor(Date.now()/1000)) {
  const body = JSON.stringify({ status: "APPROVED", type: "PAYMENT", id: "pay_12345678", merchantId: merchant, data: session, ...fields });
  const sig = createHmac("sha256", signing).update(time + "." + body).digest("hex");
  return cloverWebhook(new Request(site, { method: "POST", headers: { "clover-signature": "t=" + time + ",v1=" + sig }, body }));
}
test("preview blocks live mode", () => {
  process.env.CLOVER_MODE = "live";
  assert.deepEqual(cloverSlugs(), []);
  process.env.CLOVER_MODE = "sandbox";
});
test("reject foreign origin and manipulated prices or colors", async () => {
  assert.equal((await start(items, "https://example.org")).status, 403);
  assert.equal((await start([{ ...items[0], price: 1 }])).status, 400);
  assert.equal((await start([{ ...items[0], color: "Invalid" }])).status, 400);
});
test("only one hosted session per retry, server prices and no trust in redirects", async () => {
  assert.equal(await cloverStatus(session), "unavailable");
  assert.equal((await start()).status, 200);
  assert.equal((await start()).status, 200);
  assert.equal(starts, 1);
  assert.equal(await cloverStatus(session), "pending");
});
test("reject invalid signature, stale time, merchant mismatch and unknown sessions", async () => {
  assert.equal((await notify({}, "wrong")).status, 401);
  assert.equal((await notify({}, secret, 1)).status, 401);
  assert.equal((await notify({ merchantId: "other" })).status, 400);
  assert.equal((await notify({ data: randomUUID() })).status, 404);
});
test("decline stays unpaid, duplicate approvals are safe, subsequent declines cannot undo approval", async () => {
  await notify({ status: "DECLINED" });
  assert.equal(await cloverStatus(session), "pending");
  assert.equal((await notify()).status, 200);
  assert.equal((await notify()).status, 200);
  assert.equal((await notify({ id: "pay_other123" })).status, 409);
  await notify({ status: "DECLINED" });
  assert.equal(await cloverStatus(session), "paid");
  assert.equal((await start()).status, 409);
});
