import { UsageError } from "../args.ts";
import { EXIT, type Ctx } from "../context.ts";

export async function leaseLimit(ctx: Ctx): Promise<number> {
  if (ctx.args.pos[1] !== undefined) throw new UsageError("lease-limit is no longer configurable: this holder does not limit own-machine hand-outs");
  ctx.out(ctx.json ? JSON.stringify({ own_machine_holder_limit_per_hour: null,
    teammate_launched_and_other_person_per_node_per_hour: 10,
    local_request_burst: 3600, local_request_refill_per_second: 1 })
    : "This vault holder has no hand-out limit for your own machines, except teammate-launched seats. Teammate-launched seats and other people are limited to 10 per machine/hour. The requesting machine's local route has a 3600-request burst, refilling at one per second. Older vault holders may enforce different limits. Account policy and host seat caps still apply.");
  return EXIT.ok;
}
