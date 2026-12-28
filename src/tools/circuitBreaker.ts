import type { CircuitState } from "@/lib/types";

export class CircuitBreaker {
  failures = 0;
  private openedAt = 0;
  private state: CircuitState = "CLOSED";
  readonly transitions: Array<{ from: CircuitState; to: CircuitState; at: number }> = [];

  constructor(
    readonly name: string,
    private readonly failureThreshold = 3,
    private readonly openMs = 250,
    private readonly now: () => number = () => Date.now(),
  ) {}

  snapshot(): CircuitState {
    this.maybeHalfOpen();
    return this.state;
  }

  canExecute(): boolean {
    this.maybeHalfOpen();
    return this.state !== "OPEN";
  }

  recordSuccess(): CircuitState {
    const from = this.state;
    this.failures = 0;
    this.state = "CLOSED";
    if (from !== "CLOSED") this.transitions.push({ from, to: "CLOSED", at: this.now() });
    return this.state;
  }

  recordFailure(): CircuitState {
    this.maybeHalfOpen();
    const from = this.state;
    this.failures += 1;
    if (this.state === "HALF_OPEN" || this.failures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = this.now();
    }
    if (from !== this.state) this.transitions.push({ from, to: this.state, at: this.now() });
    return this.state;
  }

  private maybeHalfOpen(): void {
    if (this.state === "OPEN" && this.now() - this.openedAt >= this.openMs) {
      this.transitions.push({ from: "OPEN", to: "HALF_OPEN", at: this.now() });
      this.state = "HALF_OPEN";
    }
  }
}

export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly failureThreshold = 3,
    private readonly openMs = 250,
  ) {}

  get(name: string): CircuitBreaker {
    const existing = this.breakers.get(name);
    if (existing) return existing;
    const created = new CircuitBreaker(name, this.failureThreshold, this.openMs);
    this.breakers.set(name, created);
    return created;
  }

  snapshots() {
    return [...this.breakers.values()].map((breaker) => ({
      tool: breaker.name,
      state: breaker.snapshot(),
      failures: breaker.failures,
    }));
  }
}
