/** The shop's calendar. Moving it replaces weeks of waiting for orders to age. */
export class Clock {
  #offset = 0;

  now(): number {
    return Date.now() + this.#offset;
  }

  advance(days: number): void {
    this.#offset += days * 86_400_000;
  }
}
