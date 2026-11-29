import { createHash } from "node:crypto";

/** In-memory safe verdicts only. The verifier must be pure and stable for this cache's lifetime. */
export class EligibilityCache<T> {
  private readonly safeKeys = new Map<string, true>();

  constructor(private readonly verify: (row: T) => boolean, private readonly maxEntries: number) {}

  safe(id: number, row: T): boolean {
    const key = createHash("sha256").update(JSON.stringify([id, row])).digest("hex");
    if (this.safeKeys.has(key)) {
      this.safeKeys.delete(key);
      this.safeKeys.set(key, true);
      return true;
    }
    if (!this.verify(row)) return false;
    if (this.maxEntries > 0) {
      if (this.safeKeys.size >= this.maxEntries) this.safeKeys.delete(this.safeKeys.keys().next().value as string);
      this.safeKeys.set(key, true);
    }
    return true;
  }
}
