export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A copy saved later than this ahead of now is not trusted: its age, and with it the 7-day limit and the stale bound,
// would count from a time that has not come.
const CLOCK_SKEW_MS = 60_000;

/**
 * The last accepted file, kept in the browser's storage so the next page load can start from it. Storage can throw on
 * any access, be missing or refuse writes; every failure leaves the provider working from memory, logged at debug.
 */
export class StoredCopy {
  readonly #storage: () => StorageLike | null | undefined;
  readonly #key: string;
  readonly #debug: (message: string) => void;
  #reportedMissing = false;

  constructor(storage: () => StorageLike | null | undefined, pathId: string, debug: (message: string) => void) {
    this.#storage = storage;
    // Keyed by the path ID, which keeps environments apart and is no secret. The v2 does not follow the file format: a
    // new name would leave every visitor's earlier copy in storage for good.
    this.#key = `satee:v2:${pathId}`;
    this.#debug = debug;
  }

  #use<T>(action: string, use: (storage: StorageLike) => T): T | undefined {
    try {
      const storage = this.#storage();
      if (storage) return use(storage);
      if (!this.#reportedMissing) this.#debug("Satee: no storage, so flags are kept in memory only");
      this.#reportedMissing = true;
    } catch (error) {
      this.#debug(`Satee: could not ${action} the stored copy (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  /** The stored file if it was saved less than 7 days before `now`. An entry that cannot be read is removed. */
  read(now: number): { savedAt: number; body: string } | undefined {
    return this.#use("read", (storage) => {
      const text = storage.getItem(this.#key);
      if (text === null) return;
      let entry: { savedAt?: unknown; body?: unknown } | null = null;
      try {
        entry = JSON.parse(text);
      } catch {}
      const { savedAt, body } = entry ?? {};
      const trusted = typeof savedAt === "number" && Number.isFinite(savedAt) && savedAt <= now + CLOCK_SKEW_MS;
      if (!trusted || typeof body !== "string") return this.#discard(storage);
      if (now - savedAt < MAX_AGE_MS) return { savedAt, body };
    });
  }

  #discard(storage: StorageLike): undefined {
    storage.removeItem(this.#key);
    this.#debug("Satee: removed a stored copy that could not be read");
  }

  write(body: string, now: number): void {
    this.#use("write", (storage) => storage.setItem(this.#key, JSON.stringify({ savedAt: now, body })));
  }

  remove(): void {
    this.#use("remove", (storage) => storage.removeItem(this.#key));
  }
}
