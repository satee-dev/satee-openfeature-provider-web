import assert from "node:assert/strict";
import { inspect } from "node:util";
import type { Logger } from "@openfeature/web-sdk";
import type { Page } from "../../src/provider.ts";
import { publicPathId } from "../../src/public-key.ts";
import { readSuiteJson } from "../suite.ts";

export type Capability =
  | "status"
  | "events"
  | "stale"
  | "logs"
  | "non-string-targeting-key"
  | "request-headers"
  | "retry-after"
  | "visibility"
  | "storage"
  | "development-warning"
  | "context";
export const CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  "status",
  "events",
  "stale",
  "logs",
  "non-string-targeting-key",
  "retry-after",
  "visibility",
  "storage",
  "development-warning",
  "context",
]);

const publicPaths = new Map(
  readSuiteJson<{ vectors: { body: string; path: string }[] }>("vectors/public-path-ids.json").vectors.map((v) => [
    v.body,
    v.path,
  ]),
);
/** Where a provider started with the public key whose body is `body` keeps its stored copy. */
export function storageKeyFor(body: string): string {
  if (!publicPaths.has(body)) throw new Error(`vectors/public-path-ids.json has no body ${body}`);
  return `satee:v2:${publicPathId(body)}`;
}

/** The public key a browser provider starts with in place of a scenario's server key, and the path it must ask for. */
export function publicKeyFor(serverKey: string): { publicKey: string; path: string | undefined } {
  const body = serverKey.slice("satee_server_".length);
  return { publicKey: `satee_client_${body}`, path: publicPaths.get(body) };
}

type Answer = { file: { bytes: Uint8Array } } | { status: number; retryAfter?: () => string } | { hang: true };
export type RecordedRequest = { method: string; url: URL; init: RequestInit };

/**
 * Stands in for the global fetch as page script sees it once the flag host exposes Retry-After: no ETag, so never a
 * 304, and a Retry-After header where the answer gives one.
 */
export class FakeFlagServer {
  answer: Answer | undefined;
  readonly requests: RecordedRequest[] = [];
  /** Requests whose answer the provider has not yet read to the end or cancelled. A hanging request is not counted. */
  unfinished = 0;

  fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    this.requests.push({ method: init.method ?? "GET", url: new URL(String(input)), init });
    this.unfinished++;
    const answer = this.answer;
    if (!answer || "hang" in answer) this.unfinished--;
    if (!answer) throw new Error("the scenario served nothing");
    if ("file" in answer) {
      return this.#answer(answer.file.bytes, { status: 200, headers: { "content-type": "application/json" } });
    }
    if ("status" in answer) {
      const headers = answer.retryAfter ? { "retry-after": answer.retryAfter() } : undefined;
      return this.#answer(new Uint8Array(), { status: answer.status, headers });
    }
    const signal = init.signal;
    return new Promise((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  #answer(bytes: Uint8Array, init: ResponseInit): Response {
    let open = true;
    const finish = () => {
      if (open) this.unfinished--;
      open = false;
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          if (bytes.length > 0) controller.enqueue(bytes);
        },
        pull: (controller) => {
          controller.close();
          finish();
        },
        cancel: finish,
      },
      { highWaterMark: 0 },
    );
    return new Response(body, init);
  }
}

/** Fails unless the request is a plain GET: no header, no credentials or referrer, and a revalidating cache mode. */
export function assertPlainRequest(name: string, { method, url, init }: RecordedRequest) {
  assert.equal(method, "GET", `${name}: method`);
  assert.equal(url.search, "", `${name}: query string`);
  assert.deepEqual([...new Headers(init.headers).keys()], [], `${name}: headers`);
  assert.equal(init.credentials, "omit", `${name}: credentials`);
  assert.equal(init.referrerPolicy, "no-referrer", `${name}: referrer policy`);
  assert.equal(init.cache, "no-cache", `${name}: cache mode`);
}

// The provider's log lines carry no category, so the harness tells it by each line's fixed opening words.
const CATEGORIES: [RegExp, string][] = [
  [/^Satee: Could not load flags yet/, "not-ready"],
  [/^Satee: Public key (not found|no longer valid)/, "key-not-found"],
  [/^Satee: Request refused/, "request-refused"],
  [/^Satee: Could not refresh flags/, "stale"],
  [/^Satee: ignored a flag file/, "file-rejected"],
  [/^Satee: flags for .* are loading again/, "recovered"],
  [/^Satee: (Satee public key is missing|This is a server key|Satee key is not a public key)/, "key-refused"],
  [/^Satee: ".*" is not in the public file/, "flag-not-public"],
];
export type LogLine = { level: "debug" | "info" | "warn" | "error"; message: string };
export const categoryOf = (message: string) =>
  CATEGORIES.find(([opening]) => opening.test(message))?.[1] ?? `uncategorized: ${message}`;

export function recordingLogger(lines: LogLine[]): Logger {
  const at =
    (level: LogLine["level"]) =>
    (...args: unknown[]) =>
      void lines.push({ level, message: args.map((arg) => (typeof arg === "string" ? arg : inspect(arg))).join(" ") });
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

/** Fails if any line names the key, its body, the path ID or the request path. */
export function assertNoLeaks(lines: LogLine[], publicKey: string, path: string | undefined) {
  const secrets = [publicKey, publicKey.slice("satee_client_".length), path, path?.split("/")[2]].filter(
    (s): s is string => !!s,
  );
  for (const { level, message } of lines) {
    for (const secret of secrets) assert.ok(!message.includes(secret), `a ${level} line leaks a secret: ${message}`);
  }
}

/** Storage as the scenario's page has it: working, throwing on every access, missing, or refusing writes. */
export class FakeStorage {
  readonly items = new Map<string, string>();
  readonly mode: string;
  constructor(mode: string) {
    this.mode = mode;
  }
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => {
    if (this.mode === "full") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    this.items.set(key, value);
  };
  removeItem = (key: string) => void this.items.delete(key);
}

/** A page the harness hides and shows, with the scenario's storage. */
export class FakePage implements Page {
  #visible: boolean;
  readonly #listeners = new Set<() => void>();
  readonly #storage: FakeStorage;
  constructor(visible: boolean, storage: FakeStorage) {
    this.#visible = visible;
    this.#storage = storage;
  }
  visible = () => this.#visible;
  storage = () => {
    if (this.#storage.mode === "throws") throw new DOMException("The operation is insecure.", "SecurityError");
    return this.#storage.mode === "missing" ? null : this.#storage;
  };
  watch = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  get watchers() {
    return this.#listeners.size;
  }
  set(visible: boolean) {
    this.#visible = visible;
    for (const listener of this.#listeners) listener();
  }
}
