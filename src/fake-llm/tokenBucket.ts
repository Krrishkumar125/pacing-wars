/**
 * A continuously refilling token bucket. `capacity` units refill evenly over
 * `windowMs`. Pure: time is always passed in, so tests need no fake timers.
 */
export class TokenBucket {
  private level: number;
  private updatedAt: number;

  constructor(
    readonly capacity: number,
    readonly windowMs: number,
    now: number,
  ) {
    if (capacity <= 0 || windowMs <= 0) throw new Error('capacity and windowMs must be positive');
    this.level = capacity;
    this.updatedAt = now;
  }

  private refill(now: number): void {
    if (now > this.updatedAt) {
      this.level = Math.min(this.capacity, this.level + ((now - this.updatedAt) * this.capacity) / this.windowMs);
      this.updatedAt = now;
    }
  }

  available(now: number): number {
    this.refill(now);
    return this.level;
  }

  /** Milliseconds until `amount` units are available (0 if they are now). */
  waitFor(amount: number, now: number): number {
    this.refill(now);
    if (this.level >= amount) return 0;
    return Math.ceil(((amount - this.level) * this.windowMs) / this.capacity);
  }

  take(amount: number, now: number): void {
    this.refill(now);
    this.level -= amount;
  }

  /**
   * Charge a penalty (a rejected request) without letting the debt grow past one
   * full window. Like a sliding-window counter: a client that stops sending is
   * clear again within at most two windows, however hard it hammered.
   */
  charge(amount: number, now: number): void {
    this.refill(now);
    this.level = Math.max(-this.capacity, this.level - amount);
  }

  /** Milliseconds until the bucket is full again. */
  msUntilFull(now: number): number {
    this.refill(now);
    return Math.ceil(((this.capacity - this.level) * this.windowMs) / this.capacity);
  }
}
