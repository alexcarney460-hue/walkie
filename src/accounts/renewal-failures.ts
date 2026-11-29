import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "./store.ts";

const FILE = "codex-renewal-failures.json";

/** Only account IDs and opaque credential generations are stored, never credentials or error text. */
export function readRenewalFailures(home: string): Map<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(home, FILE), "utf8"));
    if (!Array.isArray(value)) return new Map();
    return new Map(value.filter((row): row is [string, string] => Array.isArray(row) && row.length === 2
      && typeof row[0] === "string" && /^[0-9a-f]{24}$/.test(row[0])
      && typeof row[1] === "string" && /^[0-9a-f]{1,32}$/.test(row[1])));
  } catch { return new Map(); }
}

export function writeRenewalFailures(home: string, failures: ReadonlyMap<string, string>): void {
  writeDurable(join(home, FILE), JSON.stringify([...failures]));
}
