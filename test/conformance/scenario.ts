import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  type Client,
  type EvaluationContext,
  type EventDetails,
  type JsonValue,
  OpenFeature,
  ProviderEvents,
  type ResolutionDetails,
} from "@openfeature/web-sdk";
import { SateeWebProvider } from "../../src/index.ts";
import { testClock, testPage } from "../../src/provider.ts";
import { suiteFile } from "../suite.ts";
import { VirtualClock } from "../virtual-clock.ts";
import {
  assertPlainRequest,
  CAPABILITIES,
  type Capability,
  categoryOf,
  type FakeFlagServer,
  FakePage,
  FakeStorage,
  type LogLine,
  publicKeyFor,
  type RecordedRequest,
  recordingLogger,
  storageKeyFor,
} from "./fakes.ts";

type Evaluation = { value: unknown; reason: string; variant?: string; errorCode?: string };
/** `about` names what a generated step checks, so a failure among thousands of steps can be traced to its data. */
export type Step = { step: string; requires?: Capability[]; about?: string; [field: string]: unknown };
export type Scenario = {
  id: string;
  title: string;
  requires?: Capability[];
  sdkKey: string;
  page?: { visibility?: "visible" | "hidden"; storage?: string; stored?: unknown };
  options?: { pollIntervalMs?: number; storage?: false; development?: boolean };
  steps: Step[];
};
type ExpectedEvent = { type: string; errorCode?: string; flagsChanged?: string[]; optional?: true };
type SeenEvent = { type: string; errorCode?: string; flagsChanged?: string[] };

const WATCHED = [ProviderEvents.Ready, ProviderEvents.Stale, ProviderEvents.Error, ProviderEvents.ConfigurationChanged];

/** `skipped` names each skipped check for the report; `notRun` and `failed` hold labels of whole steps. */
export type Outcome = { skipped: string[]; notRun: string[]; failed: { label: string; error: unknown }[] };

const fixtureText = (fixture: string) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(readFileSync(suiteFile(`fixtures/flag-files/${fixture}`)));

/**
 * Runs one scenario, recording the provider's log lines into `lines`. A failure in a step named in `known` (as
 * "#7 expectStatus") is recorded and the run goes on; a failure in any other step ends the run.
 */
export async function runScenario(
  scenario: Scenario,
  server: FakeFlagServer,
  lines: LogLine[],
  known: ReadonlySet<string> = new Set(),
): Promise<Outcome> {
  const clock = new VirtualClock();
  const storage = new FakeStorage(scenario.page?.storage ?? "available");
  const page = new FakePage(scenario.page?.visibility !== "hidden", storage);
  const { publicKey, path } = publicKeyFor(scenario.sdkKey);
  const ownKey = storageKeyFor(publicKey.slice("satee_client_".length));
  const stored = scenario.page?.stored as
    | { fixture?: string; ageMs?: number; body?: string; unreadable?: true }
    | undefined;
  if (stored?.fixture) {
    const entry = { savedAt: clock.now() - (stored.ageMs ?? 0), body: fixtureText(stored.fixture) };
    storage.items.set(stored.body === undefined ? ownKey : storageKeyFor(stored.body), JSON.stringify(entry));
  } else if (stored?.unreadable) storage.items.set(ownKey, "{not the provider's format");
  const events: SeenEvent[] = [];
  const seen = { requests: 0, events: 0, logs: 0 };
  const skipped: string[] = [];
  const notRun: string[] = [];
  const failed: Outcome["failed"] = [];
  let provider: SateeWebProvider | undefined;
  let client: Client | undefined;
  let context: EvaluationContext = {};
  let startup: "running" | "completed" | undefined;
  const handlers = WATCHED.map(
    (type) =>
      [
        type,
        (details?: EventDetails) =>
          void events.push({
            type,
            errorCode: details?.errorCode as string | undefined,
            flagsChanged: (details as { flagsChanged?: string[] } | undefined)?.flagsChanged,
          }),
      ] as const,
  );

  const progress = () =>
    [
      server.requests.length,
      server.unfinished,
      events.length,
      lines.length,
      clock.pending,
      startup,
      clock.now(),
    ].join();
  // Settled once every answer has been read or cancelled and the work that follows has stopped changing anything.
  const settle = async () => {
    for (let quiet = 0, turns = 0; quiet < 3; turns++) {
      if (turns > 10_000) throw new Error("the provider never settled");
      const before = progress();
      await new Promise((resolve) => setImmediate(resolve));
      const idle = !clock.fireNext() && server.unfinished === 0 && progress() === before;
      quiet = idle ? quiet + 1 : 0;
    }
  };
  const since = (kind: keyof typeof seen, all: { length: number }) => {
    const from = seen[kind];
    seen[kind] = all.length;
    return from;
  };

  try {
    for (const [index, step] of scenario.steps.entries()) {
      const label = `#${index + 1} ${step.step}${step.about ? ` (${step.about})` : ""}`;
      const name = `${scenario.id} ${label}`;
      const missing = step.requires?.filter((c) => !CAPABILITIES.has(c)) ?? [];
      if (missing.length > 0) {
        if (step.step === "expectEvents") since("events", events);
        if (step.step === "expectLogs") since("logs", lines);
        if (step.step === "expectRequests") since("requests", server.requests);
        skipped.push(`${name} (needs ${missing.join(", ")})`);
        notRun.push(label);
        continue;
      }
      try {
        switch (step.step) {
          case "serve": {
            if (step.file) {
              const { fixture } = step.file as { fixture: string };
              server.answer = { file: { bytes: readFileSync(suiteFile(`fixtures/flag-files/${fixture}`)) } };
            } else if (step.status) {
              server.answer = { status: step.status as number };
              if ("retryAfter" in step) server.answer.retryAfter = retryAfterHeader(step.retryAfter, clock);
            } else if (step.hang) server.answer = { hang: true };
            else throw new Error(`${name}: nothing to serve`);
            break;
          }
          case "start": {
            provider = new SateeWebProvider({
              publicKey,
              pollIntervalMs: scenario.options?.pollIntervalMs,
              storage: scenario.options?.storage,
              development: scenario.options?.development ?? false,
              logger: recordingLogger(lines),
              [testClock]: clock,
              [testPage]: page,
            } as never);
            startup = "running";
            const ready = OpenFeature.setProviderAndWait(scenario.id, provider);
            client = OpenFeature.getClient(scenario.id);
            for (const [type, handler] of handlers) client.addHandler(type, handler);
            ready.finally(() => (startup = "completed")).catch(() => {});
            break;
          }
          case "expectStorage": {
            const text = storage.items.get(ownKey);
            if (step.absent) {
              assert.equal(text, undefined, `${name}: no stored copy`);
              break;
            }
            const entry = JSON.parse(text ?? "null") as { savedAt: number; body: string } | null;
            assert.equal(entry?.body, fixtureText(step.fixture as string), `${name}: stored file`);
            if (step.ageMs !== undefined) assert.equal(clock.now() - (entry?.savedAt ?? 0), step.ageMs, `${name}: age`);
            break;
          }
          case "setContext": {
            context = "targetingKey" in step ? { targetingKey: step.targetingKey as string } : {};
            await OpenFeature.setContext(scenario.id, context);
            break;
          }
          case "hide":
          case "show":
            page.set(step.step === "show");
            break;
          case "advance": {
            const target = clock.now() + (step.ms as number);
            while (clock.fireNext(target)) await settle();
            clock.moveTo(target);
            break;
          }
          case "expectStartup":
            assert.equal(startup === "completed", step.completed, `${name}: startup completed`);
            break;
          case "expectRequests": {
            const requests = server.requests.slice(since("requests", server.requests));
            if (step.each && ("headers" in (step.each as object) || "absentHeaders" in (step.each as object))) {
              if (!CAPABILITIES.has("request-headers")) skipped.push(`${name} headers (needs request-headers)`);
            }
            checkRequests(name, step, requests, path);
            break;
          }
          case "evaluate":
            checkEvaluation(name, step, required(client, name), required(provider, name), context);
            break;
          case "expectStatus":
            assert.equal(required(client, name).providerStatus, step.status, `${name}: status`);
            break;
          case "expectEvents":
            checkEvents(name, step.events as ExpectedEvent[], events.slice(since("events", events)));
            break;
          case "expectLogs": {
            const actual = lines
              .slice(since("logs", lines))
              .filter((l) => l.level !== "debug")
              .map((l) => `${l.level} ${categoryOf(l.message)}`);
            const expected = (step.lines as { level: string; category: string }[]).map(
              (l) => `${l.level} ${l.category}`,
            );
            assert.deepEqual(actual.sort(), expected.sort(), `${name}: log lines by level and category`);
            break;
          }
          default:
            throw new Error(`${name}: unknown step`);
        }
      } catch (error) {
        if (!known.has(label)) throw error;
        failed.push({ label, error });
      }
      await settle();
    }
    for (const [i, request] of server.requests.entries())
      assertPlainRequest(`${scenario.id} request ${i + 1}`, request);
  } finally {
    if (client) for (const [type, handler] of handlers) client.removeHandler(type, handler);
    await OpenFeature.clearProviders();
    await OpenFeature.clearContexts();
  }
  assert.equal(page.watchers, 0, `${scenario.id}: the provider stopped watching the page when closed`);
  return { skipped, notRun, failed };
}

/** The header a serve step's retryAfter asks for, as it reads at the virtual time of each response. */
function retryAfterHeader(value: unknown, clock: VirtualClock): () => string {
  if (typeof value === "string") return () => value;
  const { dateInSeconds } = value as { dateInSeconds: number };
  return () => new Date(clock.now() + dateInSeconds * 1000).toUTCString();
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name}: the scenario has not started`);
  return value;
}

function checkRequests(name: string, step: Step, requests: RecordedRequest[], publicPath: string | undefined) {
  if (step.count !== undefined) assert.equal(requests.length, step.count, `${name}: request count`);
  else {
    const [min, max] = [step.min as number, step.max as number];
    assert.ok(requests.length >= min && requests.length <= max, `${name}: ${requests.length} requests`);
  }
  const each = step.each as { path?: string } | undefined;
  for (const request of requests) {
    if (each?.path === undefined) continue;
    assert.ok(publicPath, `${name}: vectors/public-path-ids.json lists the key's body`);
    assert.equal(request.url.pathname, publicPath, `${name}: path`);
  }
}

type Resolver = (key: string, fallback: never, context: EvaluationContext) => ResolutionDetails<unknown>;

function checkEvaluation(
  name: string,
  step: Step,
  client: Client,
  provider: SateeWebProvider,
  held: EvaluationContext,
) {
  const flag = step.flag as string;
  const fallback = step.default as never;
  const type = step.type as "boolean" | "string" | "number" | "object";
  const attributes = (step.attributes ?? {}) as EvaluationContext;
  const context = {
    ...attributes,
    ...("targetingKey" in step ? { targetingKey: step.targetingKey } : {}),
  } as EvaluationContext;
  // The web SDK holds one context, which never has attributes here, so a step with another one asks the provider as the
  // SDK would.
  const throughSdk = context.targetingKey === held.targetingKey && Object.keys(attributes).length === 0;
  const typed = type.charAt(0).toUpperCase() + type.slice(1);
  let details: { value: unknown; reason?: string; variant?: string; errorCode?: string };
  if (throughSdk) {
    const get = (client as unknown as Record<string, (k: string, d: never) => typeof details>)[`get${typed}Details`];
    if (!get) throw new Error(`${name}: unknown type`);
    details = get.call(client, flag, fallback);
  } else {
    const resolve = (provider as unknown as Record<string, Resolver>)[`resolve${typed}Evaluation`];
    if (!resolve) throw new Error(`${name}: unknown type`);
    details = resolve.call(provider, flag, fallback, context);
  }
  const expect = step.expect as Evaluation;
  assert.deepEqual(details.value as JsonValue, expect.value, `${name}: value`);
  assert.equal(details.reason, expect.reason, `${name}: reason`);
  assert.equal(details.variant || undefined, expect.variant, `${name}: variant`);
  assert.equal(details.errorCode || undefined, expect.errorCode, `${name}: errorCode`);
}

function checkEvents(name: string, expected: ExpectedEvent[], seen: SeenEvent[]) {
  const left = [...seen];
  const matches = (want: ExpectedEvent) => (got: SeenEvent) =>
    got.type === want.type &&
    (want.errorCode === undefined || got.errorCode === want.errorCode) &&
    (want.flagsChanged === undefined ||
      JSON.stringify([...(got.flagsChanged ?? [])].sort()) === JSON.stringify([...want.flagsChanged].sort()));
  // A more specific entry picks first, so a looser one of the same type cannot take the event it needs.
  const specificity = (e: ExpectedEvent) => Number(e.errorCode !== undefined) + Number(e.flagsChanged !== undefined);
  const ordered = [...expected].sort(
    (a, b) => Number(!!a.optional) - Number(!!b.optional) || specificity(b) - specificity(a),
  );
  for (const want of ordered) {
    const at = left.findIndex(matches(want));
    if (at >= 0) left.splice(at, 1);
    else assert.ok(want.optional, `${name}: no ${JSON.stringify(want)} among ${JSON.stringify(seen)}`);
  }
  assert.deepEqual(left, [], `${name}: unexpected events`);
}
