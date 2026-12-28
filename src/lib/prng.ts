/** Mulberry32 seeded PRNG. Same seed always yields the same sequence. */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }

  next(): number {
    this.state |= 0;
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  float(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)] as T;
  }

  jitter(base: number, spread: number): number {
    return Math.max(0, Math.round(base + (this.next() * 2 - 1) * spread));
  }
}

export function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export class IdFactory {
  private n = 0;
  constructor(private readonly rng: SeededRng, private readonly prefix: string) {}

  next(kind: string): string {
    this.n += 1;
    const salt = this.rng.int(1000, 9999).toString(36);
    return `${this.prefix}_${kind}_${this.n.toString(36)}_${salt}`;
  }
}
