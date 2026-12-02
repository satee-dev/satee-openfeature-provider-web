import {
  DefaultLogger,
  ErrorCode,
  type EvaluationContext,
  type JsonValue,
  type Logger,
  OpenFeatureEventEmitter,
  type Provider,
  ProviderEvents,
  type ResolutionDetails,
  SafeLogger,
  StandardResolutionReasons,
} from "@openfeature/web-sdk";
import { evaluate, type FlagType } from "./evaluate.ts";
import { changedKeys, FlagFileError, type FlagSet, parseFlagFile } from "./flag-file.ts";
import { checkPublicKey, publicFilePath, publicPathId, REFUSAL_MESSAGES } from "./public-key.ts";
import { retryAfterMs } from "./retry-after.ts";
import { type StorageLike, StoredCopy } from "./stored-copy.ts";

const MAX_TIMER_MS = 2 ** 31 - 1;
const MIN_POLL_MS = 1000;
const STARTUP_MS = 5000;
const STARTUP_RETRY_MS = 1000;
const KEY_ERROR_BACK_OFF_MS = 60_000;
const REQUEST_MS = 5000;
const STALE_MARGIN_MS = 3 * REQUEST_MS;
const SHOWN_STALE_DELAY_MS = REQUEST_MS;
const LATE_TIMER_MS = 1000;
const NOT_LOADED_MESSAGE = "Could not load flags yet";
const STALE_MESSAGE = "Could not refresh flags; serving the last good values";
const REFUSED_MESSAGE = "Request refused (403). Check the public key and the base URL.";

export type SateeWebProviderOptions = {
  /** The public key from the Setup page in Satee, starting with `satee_client_`. */
  publicKey: string | undefined;
  /** Time between polls in ms; values below 1000 are raised to 1000. */
  pollIntervalMs?: number;
  /** Keep a copy of the flags in the browser's storage for the next page load; `false` reads and writes nothing. */
  storage?: boolean;
  /** Another host to read the public file from, such as a local server in tests. */
  baseUrl?: string;
  logger?: Logger;
  /**
   * Warn when code evaluates a key the public file lacks. Defaults to the build's development mode, read from
   * `process.env.NODE_ENV` as bundlers set it, and to off where nothing sets it.
   */
  development?: boolean;
};

declare const process: { env: { NODE_ENV?: string } };
// `process.env.NODE_ENV` is written out in full so that bundlers' defines replace it. Where nothing set it, the build
// has no development mode, and where `process` does not exist at all, reading it throws.
function inDevelopment(): boolean {
  try {
    const mode = process.env.NODE_ENV;
    return mode !== undefined && mode !== "production";
  } catch {
    return false;
  }
}

/** Lets tests run the provider on a virtual clock. */
export const testClock: unique symbol = Symbol("satee.testClock");
export type Clock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
};
const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer as number),
};

type PollResult =
  | { kind: "loaded"; changed: string[] }
  | { kind: "refused"; status: 403 | 404 }
  | { kind: "failed"; reason: string; ignoredFile?: boolean; retryAfterMs?: number | undefined };
type Finished = { result: PollResult; finishedAt: number };
/** Lets tests stand in for the page's visibility and storage. */
export const testPage: unique symbol = Symbol("satee.testPage");
export type Page = {
  visible(): boolean;
  /** The storage the copy is kept in; it may throw, as browsers do when storage is blocked. */
  storage(): StorageLike | null | undefined;
  /** Calls `listener` whenever the page may have become visible or hidden, until the returned function is called. */
  watch(listener: () => void): () => void;
};
// Where there is no document, as in a worker or on a server, the page counts as visible.
const REAL_PAGE: Page = {
  visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
  storage: () => globalThis.localStorage,
  watch(listener) {
    if (typeof document === "undefined") return () => {};
    document.addEventListener("visibilitychange", listener);
    globalThis.addEventListener?.("pageshow", listener);
    return () => {
      document.removeEventListener("visibilitychange", listener);
      globalThis.removeEventListener?.("pageshow", listener);
    };
  },
};

type Episode = { kind: "error" | "stale" | "fatal"; message: string; errorCode?: ErrorCode };

// Never the message of other errors: some engines put the URL, path ID included, in it.
const describeFailure = (error: unknown) =>
  error instanceof FlagFileError ? error.message : error instanceof Error ? error.name : "unknown error";

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export class SateeWebProvider implements Provider {
  readonly metadata = { name: "Satee" } as const;
  readonly runsOn = "client";
  readonly events = new OpenFeatureEventEmitter();

  readonly #key: ReturnType<typeof checkPublicKey>;
  readonly #url: string;
  readonly #keyHint: string;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #clock: Clock;
  readonly #page: Page;
  #run = new AbortController();
  #held: FlagSet | undefined;
  #rejected: { bytes: Uint8Array; reason: string } | undefined;
  #pollTimer: unknown;
  #staleTimer: unknown;
  #lastFailure: string | undefined;
  #lastSuccessAt: number | undefined;
  #nextPoll: { dueAt: number; signal: AbortSignal } | undefined;
  #staleFloor = 0;
  #stopWatching = () => {};
  readonly #copy: StoredCopy | undefined;
  // Whether the held flags came from the stored copy: the first file from the network replaces them whatever its
  // revision, since a floor taken from storage would outlive a reload.
  #fromCopy = false;
  readonly #development: boolean;
  readonly #warned = new Set<string>();
  #episode: Episode | undefined;

  // Never throws, since a page often creates its provider as a module loads: a refused key is reported at start.
  constructor(options: SateeWebProviderOptions) {
    const { publicKey, pollIntervalMs, baseUrl, logger, storage, development } = options ?? {};
    this.#development = typeof development === "boolean" ? development : inDevelopment();
    this.#key = checkPublicKey(publicKey);
    const body = "body" in this.#key ? this.#key.body : "";
    const path = publicFilePath(body);
    this.#url = `${String(baseUrl ?? "https://flags.satee.dev").replace(/\/+$/, "")}${path}`;
    this.#keyHint = `key ending ${body.slice(-4)}`;
    this.#logger = new SafeLogger(logger ?? new DefaultLogger());
    const seams = options as { [testClock]?: Clock; [testPage]?: Page } | undefined;
    this.#clock = seams?.[testClock] ?? REAL_CLOCK;
    const page = seams?.[testPage] ?? REAL_PAGE;
    this.#page = page;
    const debug = (message: string) => this.#logger.debug(message);
    this.#copy =
      storage === false || !body ? undefined : new StoredCopy(() => page.storage(), publicPathId(body), debug);
    const interval = typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) ? pollIntervalMs : 5000;
    this.#pollIntervalMs = Math.min(MAX_TIMER_MS, Math.max(MIN_POLL_MS, interval));
  }

  async initialize(): Promise<void> {
    this.onClose();
    const run = new AbortController();
    this.#run = run;
    const { signal } = run;
    this.#episode = undefined;
    // The SDK marks the provider ready once initialize resolves, so each start-up outcome is reported after that.
    const afterStart = (report: () => void) =>
      this.#clock.setTimeout(() => {
        try {
          if (!signal.aborted) report();
        } catch {
          // A throwing event handler must not escape a timer.
        }
      }, 0);
    const held = this.#held;
    if (held) afterStart(() => this.#held === held && this.#armStaleTimer(signal));
    if ("refused" in this.#key) {
      const message = REFUSAL_MESSAGES[this.#key.refused];
      this.#logger.error(`Satee: ${message}`);
      afterStart(() => this.#begin("fatal", message));
      return;
    }
    this.#stopWatching = this.#page.watch(() => this.#visibilityChanged(signal));
    // Only a page load starts from the copy: on a restart the flags in memory are at least as new.
    const copy = this.#held ? undefined : this.#readCopy();
    if (copy) {
      this.#held = copy.flags;
      this.#fromCopy = true;
      this.#lastSuccessAt = copy.savedAt;
      this.#staleFloor = this.#clock.now() + SHOWN_STALE_DELAY_MS;
      // A valid copy ends startup at once; its first request still goes out at once, even on a hidden page.
      afterStart(async () => {
        this.#armStaleTimer(signal);
        this.#settle(await this.#poll(signal), signal, false);
      });
      return;
    }
    const deadline = this.#clock.now() + STARTUP_MS;
    let endWait = () => {};
    const waitRunsOut = new Promise<undefined>((resolve) => {
      const timer = this.#clock.setTimeout(() => resolve(undefined), STARTUP_MS);
      endWait = () => {
        this.#clock.clearTimeout(timer);
        resolve(undefined);
      };
    });
    signal.addEventListener("abort", endWait);
    try {
      for (;;) {
        const request = this.#poll(signal);
        const first = await Promise.race([request, waitRunsOut]);
        if (signal.aborted) return;
        if (!first) {
          afterStart(() => {
            request.then((late) => this.#settle(late, signal, false));
            this.#reportNoFlagsAtStartup("a request is still in flight");
          });
          return;
        }
        const { result, finishedAt } = first;
        const retryAt = finishedAt + this.#delayAfter(result, STARTUP_RETRY_MS);
        if (result.kind === "failed" && retryAt < deadline) {
          this.#logFailedPoll(result);
          await this.#sleep(retryAt - this.#clock.now(), signal);
          if (signal.aborted) return;
          continue;
        }
        if (result.kind === "failed") await waitRunsOut;
        afterStart(() => this.#settle(first, signal, true));
        return;
      }
    } finally {
      endWait();
      signal.removeEventListener("abort", endWait);
    }
  }

  #readCopy(): { savedAt: number; flags: FlagSet } | undefined {
    const copy = this.#copy?.read(this.#clock.now());
    if (!copy) return;
    try {
      return { savedAt: copy.savedAt, flags: parseFlagFile(copy.body) };
    } catch {
      this.#logger.debug("Satee: removed a stored copy that is not a valid flag file");
      this.#copy?.remove();
    }
  }

  // The web SDK sets the status to READY on every context change, after this returns. Evaluation needs nothing reloaded,
  // so the only work is to report a problem that is still going on again, once the SDK has reset the status.
  onContextChange(): void {
    const episode = this.#episode;
    if (!episode) return;
    queueMicrotask(() => {
      if (this.#episode !== episode) return;
      const { message, errorCode } = episode;
      if (episode.kind === "stale") this.events.emit(ProviderEvents.Stale, { message });
      else this.events.emit(ProviderEvents.Error, { message, errorCode });
    });
  }

  async onClose(): Promise<void> {
    this.#run.abort();
    this.#clock.clearTimeout(this.#pollTimer);
    this.#clock.clearTimeout(this.#staleTimer);
    this.#stopWatching();
  }

  #visibilityChanged(signal: AbortSignal): void {
    if (signal.aborted) return;
    if (this.#page.visible()) this.#staleFloor = this.#clock.now() + SHOWN_STALE_DELAY_MS;
    this.#armPoll();
    this.#armStaleTimer(signal);
  }

  #sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const onAbort = () => {
        this.#clock.clearTimeout(timer);
        resolve();
      };
      const timer = this.#clock.setTimeout(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        Math.max(0, ms),
      );
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  // Each start owns its signal, so a poll that outlives a close cannot revive polling after a restart.
  #scheduleNextPoll(signal: AbortSignal, { result, finishedAt }: Finished): void {
    if (signal.aborted) return;
    this.#nextPoll = { dueAt: finishedAt + this.#delayAfter(result, this.#pollIntervalMs), signal };
    this.#armPoll();
  }

  // Polls only while the page is visible; a poll that fell due while it was hidden goes out as soon as it is shown.
  #armPoll(): void {
    this.#clock.clearTimeout(this.#pollTimer);
    const next = this.#nextPoll;
    if (!next || next.signal.aborted || !this.#page.visible()) return;
    this.#pollTimer = this.#clock.setTimeout(
      async () => {
        this.#nextPoll = undefined;
        this.#settle(await this.#poll(next.signal), next.signal, false);
      },
      Math.max(0, next.dueAt - this.#clock.now()),
    );
  }

  #keyErrorBackOffMs(): number {
    return Math.max(this.#pollIntervalMs, KEY_ERROR_BACK_OFF_MS);
  }

  // The margin covers the timeouts of a failed poll and its successor plus one for a late timer, so a single failed poll
  // never reports Stale.
  #staleBoundMs(): number {
    return this.#pollIntervalMs + this.#keyErrorBackOffMs() + STALE_MARGIN_MS;
  }

  // Never while the page is hidden, and never sooner than a request timeout after it is shown, so the poll sent on
  // showing it has its chance. A timer that fires late, as on a device waking from sleep, counts as the page being shown.
  #armStaleTimer(signal: AbortSignal): void {
    this.#clock.clearTimeout(this.#staleTimer);
    if (signal.aborted || this.#lastSuccessAt === undefined || !this.#page.visible()) return;
    const dueAt = Math.max(this.#lastSuccessAt + this.#staleBoundMs(), this.#staleFloor);
    // Re-armed until due, since a timer longer than MAX_TIMER_MS would fire at once.
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, dueAt - this.#clock.now()));
    const firesAt = this.#clock.now() + wait;
    this.#staleTimer = this.#clock.setTimeout(() => {
      if (signal.aborted) return;
      const now = this.#clock.now();
      const late = now > firesAt + LATE_TIMER_MS;
      if (late) this.#staleFloor = now + SHOWN_STALE_DELAY_MS;
      if (late || now < dueAt) return this.#armStaleTimer(signal);
      try {
        this.#begin("stale", STALE_MESSAGE, this.#lastFailure);
      } catch {
        // A throwing event handler must not escape a timer.
      }
    }, wait);
  }

  #delayAfter(result: PollResult, usual: number): number {
    const backOff = this.#keyErrorBackOffMs();
    if (result.kind === "refused") return backOff;
    if (result.kind === "failed" && result.retryAfterMs !== undefined) {
      return Math.max(usual, Math.min(result.retryAfterMs, backOff));
    }
    return usual;
  }

  #settle(finished: Finished, signal: AbortSignal, atStartup: boolean): void {
    if (signal.aborted) return;
    const { result, finishedAt } = finished;
    if (result.kind === "loaded") {
      this.#lastFailure = undefined;
      this.#lastSuccessAt = finishedAt;
      this.#armStaleTimer(signal);
    }
    try {
      this.#report(result, atStartup);
    } catch {
      // A throwing event handler must not stop polling.
    } finally {
      this.#scheduleNextPoll(signal, finished);
    }
  }

  #reportNoFlagsAtStartup(reason: string): void {
    if (!this.#held) this.#begin("error", NOT_LOADED_MESSAGE, reason);
  }

  #report(result: PollResult, atStartup: boolean): void {
    if (result.kind === "loaded") {
      if (this.#episode) {
        this.#episode = undefined;
        this.#logger.info(`Satee: flags for ${this.#keyHint} are loading again`);
        this.events.emit(ProviderEvents.Ready);
      }
      if (!atStartup && result.changed.length > 0) {
        this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged: result.changed });
      }
      return;
    }
    if (result.kind === "refused") {
      if (result.status === 403) this.#begin("error", REFUSED_MESSAGE);
      else this.#begin("error", this.#held ? "Public key no longer valid" : "Public key not found. Check the key.");
      return;
    }
    this.#logFailedPoll(result);
    if (!this.#held && atStartup) this.#begin("error", NOT_LOADED_MESSAGE, result.reason);
  }

  #logFailedPoll(result: { reason: string; ignoredFile?: boolean }): void {
    this.#lastFailure = result.reason;
    if (result.ignoredFile) this.#logger.warn(`Satee: ignored a flag file for ${this.#keyHint} (${result.reason})`);
    else this.#logger.debug(`Satee: poll failed for ${this.#keyHint} (${result.reason})`);
  }

  // An episode runs from the report of a problem to the next successful poll. A problem is not reported again while it
  // persists, Stale never replaces an Error, and a new cause of an Error is logged without a second event.
  #begin(kind: Episode["kind"], message: string, reason?: string): void {
    const current = this.#episode;
    if (current && (kind === "stale" || current.message === message)) return;
    if (kind === "fatal") {
      this.#episode = { kind, message, errorCode: ErrorCode.PROVIDER_FATAL };
      this.events.emit(ProviderEvents.Error, { message, errorCode: ErrorCode.PROVIDER_FATAL });
      return;
    }
    const line = `Satee: ${message} (${this.#keyHint}${reason ? `, ${reason}` : ""})`;
    if (kind === "stale") {
      this.#episode = { kind, message };
      this.#logger.warn(line);
      this.events.emit(ProviderEvents.Stale, { message });
      return;
    }
    this.#logger.error(line);
    if (current?.kind === "error") {
      current.message = message;
      return;
    }
    const errorCode = this.#held ? ErrorCode.GENERAL : ErrorCode.PROVIDER_NOT_READY;
    this.#episode = { kind, message, errorCode };
    this.events.emit(ProviderEvents.Error, { message, errorCode });
  }

  async #poll(signal: AbortSignal): Promise<Finished> {
    const request = new AbortController();
    const abort = () => request.abort();
    signal.addEventListener("abort", abort);
    const timer = this.#clock.setTimeout(
      () => request.abort(new DOMException("The request timed out", "TimeoutError")),
      REQUEST_MS,
    );
    let bytes: Uint8Array | undefined;
    let result: PollResult;
    try {
      // A plain GET with no headers, cookies or referrer: anything more makes the browser send a CORS preflight,
      // which the flag host refuses. The browser's HTTP cache revalidates the file itself.
      const response = await fetch(this.#url, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-cache",
        referrerPolicy: "no-referrer",
        signal: request.signal,
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        const { status } = response;
        if (status === 404) this.#copy?.remove();
        if (status === 403 || status === 404) result = { kind: "refused", status };
        else {
          // Readable only where the flag host exposes the header to page script.
          const asked = status === 429 || status === 503 ? response.headers.get("retry-after") : null;
          result = { kind: "failed", reason: `HTTP ${status}`, retryAfterMs: retryAfterMs(asked, this.#clock.now()) };
        }
      } else {
        bytes = new Uint8Array(await response.arrayBuffer());
        const rejected = this.#rejected;
        // Page script cannot read the ETag, so a file served again is told by its bytes.
        if (rejected && sameBytes(bytes, rejected.bytes)) result = { kind: "failed", reason: rejected.reason };
        else {
          const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
          const next = parseFlagFile(text, this.#fromCopy ? undefined : this.#held?.revision);
          if (signal.aborted) result = { kind: "failed", reason: "closed" };
          else {
            const changed = this.#held ? changedKeys(this.#held.flags, next.flags) : [];
            if (this.#fromCopy && this.#held && next.revision < this.#held.revision) {
              this.#logger.debug("Satee: the network file's revision is lower than the stored copy's; using it");
            }
            this.#held = next;
            this.#fromCopy = false;
            this.#rejected = undefined;
            this.#copy?.write(text, this.#clock.now());
            result = { kind: "loaded", changed };
          }
        }
      }
    } catch (error) {
      const reason = describeFailure(error);
      const ignoredFile = error instanceof FlagFileError;
      if (ignoredFile && bytes) this.#rejected = { bytes, reason };
      result = { kind: "failed", reason, ignoredFile };
    } finally {
      this.#clock.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    return { result, finishedAt: this.#clock.now() };
  }

  resolveBooleanEvaluation(key: string, defaultValue: boolean, context: EvaluationContext) {
    return this.#resolve(key, "boolean", defaultValue, context);
  }

  resolveStringEvaluation(key: string, defaultValue: string, context: EvaluationContext) {
    return this.#resolve(key, "string", defaultValue, context);
  }

  resolveNumberEvaluation(key: string, defaultValue: number, context: EvaluationContext) {
    return this.#resolve(key, "number", defaultValue, context);
  }

  resolveObjectEvaluation<T extends JsonValue>(key: string, defaultValue: T, context: EvaluationContext) {
    return this.#resolve(key, "object", defaultValue, context);
  }

  // Answers in every state itself: the web SDK sets the status to READY on each context change, so its own
  // short-circuit for a provider that is not ready cannot be relied on.
  #resolve<T>(key: string, type: FlagType, defaultValue: T, context: EvaluationContext): ResolutionDetails<T> {
    const error = (errorCode: ErrorCode) => ({
      value: defaultValue,
      reason: StandardResolutionReasons.ERROR,
      errorCode,
    });
    if ("refused" in this.#key) return error(ErrorCode.PROVIDER_FATAL);
    const held = this.#held;
    if (!held) return error(ErrorCode.PROVIDER_NOT_READY);
    const flag = held.flags.get(key);
    if (!flag && this.#development && !this.#warned.has(key)) {
      this.#warned.add(key);
      this.#logger.warn(
        `Satee: "${key}" is not in the public file, so it returns the default value set in your code. The flag may not be public: tick Public on its edit page in Satee.`,
      );
    }
    return evaluate(flag, type, defaultValue, context?.targetingKey) as ResolutionDetails<T>;
  }
}
