import type { AccountProvider } from "../protocol/accounts.ts";

/** Only these provider-authored messages prove that a login itself was refused. */
export function namedAccountRefusal(provider: AccountProvider, message: string): boolean {
  if (provider === "claude") return /\bauthentication_failed\b/i.test(message);
  if (provider === "codex") return /\brefresh_token_invalidated\b|your session has ended|workspace routing discovery unauthorized(?:\s*\(401\))?/i.test(message);
  return false;
}
