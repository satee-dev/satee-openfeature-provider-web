import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import type { Report } from "./node-stand-ins.ts";
import { type Seen, startFlagServer, startPageServer } from "./servers.ts";

const suite = (path: string) => new URL(`../conformance-suite/${path}`, import.meta.url);
const fixture = (name: string) => readFileSync(suite(`fixtures/flag-files/${name}`), "utf8");
const PUBLIC_PATH = "/v3/c51592ec9a9486ce36157ffb2d31d0e8/flags.json";

type SateeWindow = {
  satee: {
    events: { type: string; errorCode?: string }[];
    ready: Promise<number>;
    variants: (flag: string, keys: string[]) => (string | undefined)[];
  };
};

let bundle: string;
let pageServer: Awaited<ReturnType<typeof startPageServer>>;
let flagServer: Awaited<ReturnType<typeof startFlagServer>>;

test.beforeAll(async () => {
  const result = await build({
    entryPoints: [new URL("app.ts", import.meta.url).pathname],
    bundle: true,
    format: "esm",
    write: false,
    alias: { "@satee/openfeature-web-provider": new URL("../../dist/index.js", import.meta.url).pathname },
  });
  const [output] = result.outputFiles;
  if (!output) throw new Error("esbuild wrote no bundle");
  bundle = output.text;
  pageServer = await startPageServer(bundle);
  flagServer = await startFlagServer();
});
test.afterAll(() => {
  pageServer.close();
  flagServer.close();
});

const STORAGE_MODES = {
  available: "",
  throws: `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("denied", "SecurityError"); } });`,
  missing: `Object.defineProperty(window, "localStorage", { get: () => null });`,
  full: `Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };`,
} as const;
type StorageMode = keyof typeof STORAGE_MODES;
const MODES = Object.keys(STORAGE_MODES) as StorageMode[];

async function open(page: Page, query: Record<string, string>, storageMode: StorageMode = "available") {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  if (STORAGE_MODES[storageMode]) await page.addInitScript(STORAGE_MODES[storageMode]);
  const search = new URLSearchParams({ base: flagServer.origin, ...query });
  await page.goto(`${pageServer.origin}/?${search}`);
  return errors;
}

const ready = (page: Page) => page.evaluate(() => (window as unknown as SateeWindow).satee.ready);
const events = (page: Page) => page.evaluate(() => (window as unknown as SateeWindow).satee.events);

for (const host of ["blocked", "hung", "403"] as const) {
  for (const storageMode of MODES) {
    test(`the page loads and works with the flag host ${host} and storage ${storageMode}`, async ({ page }) => {
      await page.route(`${flagServer.origin}/**`, (route) => {
        if (host === "blocked") return route.abort("blockedbyclient");
        if (host === "403") return route.fulfill({ status: 403, headers: { "access-control-allow-origin": "*" } });
        // hung: never answered
      });
      const errors = await open(page, {}, storageMode);
      await page.click("#button");
      await expect(page.locator("#button")).toHaveText("clicked");
      expect(await ready(page)).toBeLessThan(host === "403" ? 1000 : 6500);
      await expect(page.locator("#flag")).toHaveText("default");
      expect(await events(page)).toContainEqual({ type: "PROVIDER_ERROR", errorCode: "PROVIDER_NOT_READY" });
      expect(errors).toEqual([]);
    });
  }
}

for (const storageMode of MODES) {
  test(`serves a good file with storage ${storageMode}`, async ({ page }) => {
    flagServer.serve(fixture("valid/r42.json"));
    const errors = await open(page, {}, storageMode);
    await expect(page.locator("#flag")).toHaveText("on");
    expect(errors).toEqual([]);
  });
}

test("serves the flags with plain requests only, then from the stored copy when the host goes down", async ({
  page,
  context,
}) => {
  await context.addCookies([{ name: "session", value: "secret", url: flagServer.origin }]);
  flagServer.serve(fixture("valid/r42.json"));
  flagServer.seen.length = 0;
  const errors = await open(page, {});
  await expect(page.locator("#flag")).toHaveText("on");
  const requests: Seen[] = flagServer.seen.filter((r) => r.url === PUBLIC_PATH);
  expect(requests.length).toBeGreaterThan(0);
  expect(flagServer.seen.every((r) => r.method === "GET")).toBe(true);
  for (const { headers } of requests) {
    expect(headers.cookie).toBeUndefined();
    expect(headers.referer).toBeUndefined();
    expect(headers["access-control-request-method"]).toBeUndefined();
  }
  await page.route(`${flagServer.origin}/**`, (route) => route.abort("blockedbyclient"));
  await page.reload();
  await expect(page.locator("#flag")).toHaveText("on");
  expect(errors).toEqual([]);
});

const RETRY_AFTER_CASES = [
  {
    title: "waits the 3 s a 429's Retry-After asks for when the host exposes the header",
    expose: { "access-control-expose-headers": "Retry-After" },
    within: [2900, Number.POSITIVE_INFINITY],
  },
  {
    title: "waits the usual 1 s after a 429 when the host does not expose Retry-After",
    expose: {},
    within: [900, 2000],
  },
] as const;

for (const { title, expose, within } of RETRY_AFTER_CASES) {
  test(title, async ({ page }) => {
    flagServer.serve(fixture("valid/r42.json"));
    flagServer.answerNext({ status: 429, headers: { "retry-after": "3", ...expose } });
    flagServer.seen.length = 0;
    const errors = await open(page, { storage: "off" });
    await expect(page.locator("#flag")).toHaveText("on", { timeout: 10_000 });
    const [first, retry] = flagServer.seen.filter((r) => r.url === PUBLIC_PATH);
    if (!first || !retry) throw new Error("the provider did not retry");
    const wait = retry.at - first.at;
    expect(wait).toBeGreaterThanOrEqual(within[0]);
    expect(wait).toBeLessThan(within[1]);
    expect(errors).toEqual([]);
  });
}

test("buckets the 10,000-key vector exactly like the other providers", async ({ page }) => {
  type ManyKeys = {
    flag: string;
    shares: number[];
    vectors: { targetingKey: string; expect: Record<string, string> }[];
  };
  const many = JSON.parse(readFileSync(suite("vectors/rollout-10000.json"), "utf8")) as ManyKeys;
  const keys = many.vectors.map((v) => v.targetingKey);
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  for (const share of many.shares) {
    flagServer.serve(fixture(`valid/rollout-${share}.json`));
    await page.goto(`${pageServer.origin}/?${new URLSearchParams({ base: flagServer.origin, storage: "off" })}`);
    await ready(page);
    const variants = await page.evaluate(
      ({ flag, keys }) => (window as unknown as SateeWindow).satee.variants(flag, keys),
      { flag: many.flag, keys },
    );
    const mismatches = many.vectors.filter((v, i) => v.expect[share] !== variants[i]).map((v) => v.targetingKey);
    expect(mismatches, `share ${share}`).toEqual([]);
  }
  expect(errors).toEqual([]);
});

test("passes the conformance checks", async ({ page }) => {
  test.setTimeout(120_000);
  const standIns = new URL("node-stand-ins.ts", import.meta.url).pathname;
  const { outputFiles } = await build({
    entryPoints: [new URL("../conformance.test.ts", import.meta.url).pathname],
    bundle: true,
    format: "iife",
    write: false,
    define: { "import.meta.url": '"file:///"' },
    alias: Object.fromEntries(["test", "assert/strict", "fs", "util"].map((name) => [`node:${name}`, standIns])),
  });
  const suiteFiles = Object.fromEntries(
    ["vectors", "fixtures", "scenarios"].flatMap((dir) =>
      readdirSync(suite(dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [relative(fileURLToPath(suite("")), path), readFileSync(path, "base64")];
        }),
    ),
  );
  await page.goto("about:blank");
  await page.evaluate((files) => Object.assign(window, { suiteFiles: files }), suiteFiles);
  await page.addScriptTag({ content: outputFiles[0]?.text });
  const report = await page.evaluate(() => (window as unknown as { runTests: () => Promise<Report> }).runTests());
  expect(report.failed).toEqual([]);
  expect(report.skipped.filter((name) => !name.endsWith("(needs request-headers)"))).toEqual([]);
  const scenarios = Object.keys(suiteFiles).filter((path) => path.startsWith("scenarios/"));
  expect(report.passed).toBeGreaterThan(2 * scenarios.length);
});
