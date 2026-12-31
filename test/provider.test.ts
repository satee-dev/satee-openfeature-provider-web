import assert from "node:assert/strict";
import { afterEach, describe, it, type TestContext } from "node:test";
import { type Logger, OpenFeature, ProviderStatus } from "@openfeature/web-sdk";
import { SateeWebProvider } from "../src/index.ts";

const PUBLIC_KEY = "satee_client_7Rq2mXv9KpL4nTz8WbY3cHd6";
const PATH = "/v3/c51592ec9a9486ce36157ffb2d31d0e8/flags.json";
const FILE = JSON.stringify({
  metadata: { revision: 1 },
  flags: {
    "new-checkout": { state: "ENABLED", variants: { on: true, off: false }, defaultVariant: "on" },
    "for-beta": {
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "off",
      targeting: {
        if: [{ some: [{ merge: [{ var: "groups" }] }, { or: [{ "===": [{ var: "" }, "beta"] }] }] }, "on", null],
      },
    },
  },
});

type Sent = { url: string; init: RequestInit | undefined };

function setUp(t: TestContext, { publicKey }: { publicKey: unknown } = { publicKey: PUBLIC_KEY }) {
  const sent: Sent[] = [];
  const lines: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url, init });
    return new Response(FILE, { status: 200 });
  });
  const at = (level: string) => (message: string) => void lines.push(`${level}: ${message}`);
  const logger: Logger = { debug() {}, info: at("info"), warn: at("warn"), error: at("error") };
  return { provider: new SateeWebProvider({ publicKey, logger } as never), sent, lines };
}

afterEach(async () => {
  await OpenFeature.clearProviders();
  await OpenFeature.clearContexts();
});

describe("a refused key", () => {
  it("is never thrown, even with no options at all", () => {
    assert.doesNotThrow(() => new (SateeWebProvider as new () => SateeWebProvider)());
  });

  for (const [key, wording] of [
    [undefined, /public key is missing/],
    ["satee_server_7Rq2mXv9KpL4nTz8WbY3cHd6", /This is a server key/],
    ["satee_client_short", /not a public key/],
  ] as const) {
    it(`${String(key)}: logs one error, sends nothing, and answers every flag with PROVIDER_FATAL`, async (t) => {
      const { provider, sent, lines } = setUp(t, { publicKey: key });
      await OpenFeature.setProviderAndWait(provider);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const client = OpenFeature.getClient();
      assert.equal(client.providerStatus, ProviderStatus.FATAL);
      const details = client.getBooleanDetails("new-checkout", true);
      assert.deepEqual([details.value, details.reason, details.errorCode], [true, "ERROR", "PROVIDER_FATAL"]);
      assert.equal(sent.length, 0);
      assert.equal(lines.length, 1);
      assert.match(lines[0] ?? "", wording);
      assert.match(lines[0] ?? "", /^error: /);
      assert.ok(!lines[0]?.includes("7Rq2mXv9KpL4nTz8WbY3cHd6"));
    });
  }
});

describe("an accepted key", () => {
  it("reads the public file with a plain GET that carries nothing about the visitor", async (t) => {
    const { provider, sent } = setUp(t);
    await OpenFeature.setProviderAndWait(provider);
    assert.equal(sent.length, 1);
    const [{ url, init } = { url: "", init: undefined }] = sent;
    assert.equal(url, `https://flags.satee.dev${PATH}`);
    assert.deepEqual(
      { ...init, signal: undefined },
      {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-cache",
        referrerPolicy: "no-referrer",
        signal: undefined,
      },
    );
  });

  it("serves the file's flags once ready", async (t) => {
    const { provider } = setUp(t);
    await OpenFeature.setProviderAndWait(provider);
    assert.equal(OpenFeature.getClient().getBooleanValue("new-checkout", false), true);
  });
});

it("matches rules on the attributes of the context the SDK holds, without another request", async (t) => {
  const { provider, sent } = setUp(t);
  await OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  assert.equal(client.getBooleanValue("for-beta", true), false);
  await OpenFeature.setContext({ groups: ["staff", "beta"] });
  assert.equal(client.getBooleanValue("for-beta", false), true);
  await OpenFeature.setContext({ groups: ["staff"] });
  assert.equal(client.getBooleanValue("for-beta", true), false);
  assert.equal(sent.length, 1);
});

describe("the development warning", () => {
  for (const [nodeEnv, warned] of [
    [undefined, false],
    ["development", true],
    ["production", false],
  ] as const) {
    it(`follows the build's NODE_ENV (${String(nodeEnv)}) unless told otherwise`, async (t) => {
      const previous = process.env.NODE_ENV;
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
      t.after(() => {
        if (previous === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previous;
      });
      const { provider, lines } = setUp(t);
      await OpenFeature.setProviderAndWait(provider);
      const client = OpenFeature.getClient();
      client.getBooleanValue("not-public", false);
      client.getBooleanValue("not-public", false);
      const warnings = lines.filter((line) => line.startsWith("warn:"));
      assert.equal(warnings.length, warned ? 1 : 0, "one warning per key, and only in development");
    });
  }
});
