export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private state: CircuitState = "CLOSED";

  constructor(
    readonly name: string,
    private readonly failureThreshold = 3,
    private readonly openMs = 1200,
  ) {}

  snapshot(): CircuitState {
    this.maybeHalfOpen();
    return this.state;
  }

  canExecute(): boolean {
    this.maybeHalfOpen();
    return this.state !== "OPEN";
  }

  recordSuccess(): void {
    this.failures = 0;
    this.state = "CLOSED";
  }

  recordFailure(now = Date.now()): CircuitState {
    this.failures += 1;
    if (this.state === "HALF_OPEN" || this.failures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = now;
    }
    return this.state;
  }

  private maybeHalfOpen(now = Date.now()): void {
    if (this.state === "OPEN" && now - this.openedAt >= this.openMs) {
      this.state = "HALF_OPEN";
    }
  }
}

export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly failureThreshold = 3,
    private readonly openMs = 1200,
  ) {}

  get(name: string): CircuitBreaker {
    const existing = this.breakers.get(name);
    if (existing) return existing;
    const created = new CircuitBreaker(name, this.failureThreshold, this.openMs);
    this.breakers.set(name, created);
    return created;
  }
}
