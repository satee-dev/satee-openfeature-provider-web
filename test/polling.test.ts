import assert from "node:assert/strict";
import { afterEach, it, type TestContext } from "node:test";
import { OpenFeature, ProviderEvents, ProviderStatus } from "@openfeature/web-sdk";
import { SateeWebProvider } from "../src/index.ts";
import { type Page, testClock, testPage } from "../src/provider.ts";
import { VirtualClock } from "./virtual-clock.ts";

const file = (revision: number, defaultVariant: "on" | "off") =>
  JSON.stringify({
    metadata: { revision },
    flags: { "new-checkout": { state: "ENABLED", variants: { on: true, off: false }, defaultVariant } },
  });

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function setUp(t: TestContext, first: { body: string } | { status: number }, page?: Page) {
  const clock = new VirtualClock();
  let answer = first;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return "body" in answer ? new Response(answer.body) : new Response(null, { status: answer.status });
  });
  const provider = new SateeWebProvider({
    publicKey: "satee_client_7Rq2mXv9KpL4nTz8WbY3cHd6",
    logger,
    storage: page !== undefined,
    [testClock]: clock,
    [testPage]: page,
  } as never);
  const settle = async () => {
    for (let quiet = 0; quiet < 3; ) {
      await new Promise((resolve) => setImmediate(resolve));
      quiet = clock.fireNext() ? 0 : quiet + 1;
    }
  };
  const advance = async (ms: number) => {
    const target = clock.now() + ms;
    while (clock.fireNext(target)) await settle();
    clock.moveTo(target);
    await settle();
  };
  return {
    provider,
    advance,
    settle,
    now: () => clock.now(),
    /** Moves the clock as a sleeping device does, so every timer due meanwhile fires late. */
    sleep: async (ms: number) => {
      clock.moveTo(clock.now() + ms);
      await settle();
    },
    requests: () => requests,
    serve: (next: typeof answer) => {
      answer = next;
    },
  };
}

afterEach(() => OpenFeature.clearProviders());

it("polls every 5 s and swaps in a changed file, naming the changed keys", async (t) => {
  const { provider, serve, advance, requests } = setUp(t, { body: file(1, "on") });
  await OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  const changed: unknown[] = [];
  client.addHandler(ProviderEvents.ConfigurationChanged, (details) => changed.push(details?.flagsChanged));
  serve({ body: file(2, "off") });
  await advance(4999);
  assert.equal(requests(), 1);
  await advance(1);
  assert.equal(requests(), 2);
  assert.equal(client.getBooleanValue("new-checkout", true), false);
  assert.deepEqual(changed, [["new-checkout"]]);
});

it("serves defaults with PROVIDER_NOT_READY when no file loads within the startup wait, and recovers later", async (t) => {
  const { provider, serve, settle, advance, requests } = setUp(t, { status: 500 });
  const ready = OpenFeature.setProviderAndWait(provider);
  await settle();
  await advance(5000);
  await ready;
  await settle();
  const client = OpenFeature.getClient();
  assert.equal(client.providerStatus, ProviderStatus.ERROR);
  assert.deepEqual(client.getBooleanDetails("new-checkout", true).errorCode, "PROVIDER_NOT_READY");
  assert.equal(requests(), 5, "a retry every second within the wait");
  serve({ body: file(1, "on") });
  await advance(5000);
  assert.equal(client.providerStatus, ProviderStatus.READY);
  assert.equal(client.getBooleanValue("new-checkout", false), true);
});

it("reports STALE after a restart that keeps the held flags while every poll fails", async (t) => {
  const { provider, serve, settle, advance } = setUp(t, { body: file(1, "on") });
  await OpenFeature.setProviderAndWait(provider);
  await settle();
  serve({ status: 500 });
  await OpenFeature.setProviderAndWait(new SateeWebProvider({ publicKey: undefined, logger }));
  const ready = OpenFeature.setProviderAndWait(provider);
  await settle();
  await advance(5000);
  await ready;
  const client = OpenFeature.getClient();
  assert.equal(client.providerStatus, ProviderStatus.READY, "the held flags still serve");
  await advance(74_999);
  assert.equal(client.providerStatus, ProviderStatus.READY);
  await advance(1);
  assert.equal(client.providerStatus, ProviderStatus.STALE, "80 s after the last good file");
  assert.equal(client.getBooleanValue("new-checkout", false), true);
});

it("after the device sleeps past the stale bound, gives the poll sent on waking a request timeout before STALE", async (t) => {
  const { provider, serve, settle, advance, sleep } = setUp(t, { body: file(1, "on") });
  await OpenFeature.setProviderAndWait(provider);
  await settle();
  serve({ status: 500 });
  await sleep(10 * 60_000);
  const client = OpenFeature.getClient();
  assert.equal(client.providerStatus, ProviderStatus.READY, "a late timer counts as the page being shown");
  await advance(4999);
  assert.equal(client.providerStatus, ProviderStatus.READY);
  await advance(1);
  assert.equal(client.providerStatus, ProviderStatus.STALE);
});

it("keeps serving newer flags held in memory over an older stored copy after a restart", async (t) => {
  const items = new Map<string, string>();
  const full = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    },
    removeItem: (key: string) => void items.delete(key),
  };
  const page: Page = { visible: () => true, storage: () => full, watch: () => () => {} };
  const { provider, serve, settle, advance, now } = setUp(t, { body: file(2, "off") }, page);
  items.set("satee:v2:c51592ec9a9486ce36157ffb2d31d0e8", JSON.stringify({ savedAt: now(), body: file(1, "on") }));
  await OpenFeature.setProviderAndWait(provider);
  await settle();
  const client = OpenFeature.getClient();
  assert.equal(client.getBooleanValue("new-checkout", true), false, "the network file replaced the copy in memory");
  serve({ status: 500 });
  await OpenFeature.setProviderAndWait(new SateeWebProvider({ publicKey: undefined, logger }));
  const ready = OpenFeature.setProviderAndWait(provider);
  await settle();
  await advance(5000);
  await ready;
  assert.equal(client.getBooleanValue("new-checkout", true), false, "still the network file, not the older copy");
});
