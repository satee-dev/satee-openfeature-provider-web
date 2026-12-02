import type { Clock } from "../src/provider.ts";

type Timer = { at: number; seq: number; fire: () => void };

/** A clock that moves only when a test moves it. */
export class VirtualClock implements Clock {
  #now = Date.UTC(2026, 10, 30);
  #seq = 0;
  readonly #timers = new Set<Timer>();

  now = () => this.#now;
  setTimeout = (callback: () => void, ms: number) => {
    const timer = { at: this.#now + Math.max(0, ms), seq: this.#seq++, fire: callback };
    this.#timers.add(timer);
    return timer;
  };
  clearTimeout = (timer: unknown) => void this.#timers.delete(timer as Timer);

  /** Fires the earliest timer due at or before `until`, moving the clock to it. Returns false when none is due. */
  fireNext(until = this.#now): boolean {
    let next: Timer | undefined;
    for (const t of this.#timers) {
      if (t.at <= until && (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
    }
    if (!next) return false;
    this.#timers.delete(next);
    this.#now = Math.max(this.#now, next.at);
    next.fire();
    return true;
  }

  moveTo(time: number) {
    this.#now = time;
  }

  get pending() {
    return this.#timers.size;
  }
}
