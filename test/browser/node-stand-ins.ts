// What the conformance checks use of node:test, node:assert, node:fs and node:util, so that a page can run them.
type Context = {
  after: (cleanup: () => void) => void;
  diagnostic: () => void;
  todo: () => void;
  mock: { method: (target: Record<string, unknown>, name: string, replacement: unknown) => void };
  test: (name: string, options: Options, body?: Body) => Promise<void>;
};
type Body = (t: Context) => unknown;
type Options = { skip?: unknown };
export type Report = { passed: number; skipped: string[]; failed: string[] };

const page = globalThis as unknown as Record<string, unknown> & { suiteFiles: Record<string, string> };
const tests: { name: string; options: Options; body: Body }[] = [];
let suite = "";

export function describe(name: string, body: () => void) {
  suite = `${name} > `;
  body();
  suite = "";
}

export function it(name: string, ...rest: [Body] | [Options, Body]) {
  const [options, body] = rest.length === 1 ? [{}, rest[0]] : rest;
  tests.push({ name: suite + name, options, body });
}

async function run(name: string, { skip }: Options, body: Body, report: Report) {
  if (skip) return void report.skipped.push(name);
  const cleanups: (() => void)[] = [];
  const context: Context = {
    after: (cleanup) => void cleanups.push(cleanup),
    diagnostic() {},
    todo() {},
    mock: {
      method(target, method, replacement) {
        const original = target[method];
        target[method] = replacement;
        cleanups.push(() => {
          target[method] = original;
        });
      },
    },
    test: (step, options, stepBody = () => {}) => run(`${name} > ${step}`, options, stepBody, report),
  };
  try {
    await body(context);
    report.passed++;
  } catch (error) {
    report.failed.push(`${name}: ${error}`);
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

page.runTests = async () => {
  const report: Report = { passed: 0, skipped: [], failed: [] };
  for (const { name, options, body } of tests) await run(name, options, body, report);
  return report;
};

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]))
  );
}

function ok(value: unknown, message = "not truthy") {
  if (!value) throw new Error(message);
}
const compare =
  (equals: (a: unknown, b: unknown) => boolean) =>
  (actual: unknown, expected: unknown, message = "") =>
    ok(equals(actual, expected), `${message} got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
export default { ok, equal: compare(Object.is), deepEqual: compare(same) };

const suitePath = (url: URL) => url.pathname.slice("/conformance-suite/".length);

export function readFileSync(url: URL, encoding?: "utf8") {
  const file = page.suiteFiles[suitePath(url)];
  if (file === undefined) throw new Error(`no suite file ${url.pathname}`);
  const bytes = Uint8Array.from(atob(file), (char) => char.charCodeAt(0));
  return encoding ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) : bytes;
}

export const readdirSync = (url: URL) =>
  Object.keys(page.suiteFiles)
    .filter((path) => path.startsWith(suitePath(url)))
    .map((path) => path.slice(suitePath(url).length));

export const inspect = (value: unknown) =>
  value instanceof Error ? `${value} ${value.stack} ${value.cause}` : `${value} ${JSON.stringify(value)}`;

// A turn lasts until every response body being read has arrived, which takes some browsers several tasks. Timers of 0 ms
// are held back to 4 ms when nested, which would add minutes to the run.
const reading = new Set<Promise<unknown>>();
const readBody = Response.prototype.arrayBuffer;
Response.prototype.arrayBuffer = function () {
  const read = readBody.call(this);
  const done = () => void reading.delete(read);
  reading.add(read);
  read.then(done, done);
  return read;
};
const task = new MessageChannel();
const waiting: (() => void)[] = [];
task.port1.onmessage = async () => {
  const callback = waiting.shift();
  await Promise.allSettled(reading);
  callback?.();
};
page.setImmediate = (callback: () => void) => {
  waiting.push(callback);
  task.port2.postMessage(null);
};
page.process = { env: {} };
