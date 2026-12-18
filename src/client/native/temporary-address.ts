import { z } from "zod";
import { siteEntryURL } from "../lib/site-address";

const failureSchema = z.object({
  reason: z.string(), status: z.number().int().nullish(),
  provider: z.object({
    stage: z.string(), httpStatus: z.number().int().min(100).max(599).optional(), errorCode: z.number().int().optional(),
  }).optional(),
});
const knownAddressSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("acquiring"), attempt: z.number().int().positive(), lastFailure: failureSchema.optional(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    manualRetryAfterMs: z.number().int().nonnegative().optional(),
  }),
  z.object({ state: z.literal("published"), origin: z.string().url(), reachable: z.boolean().nullable() }),
  failureSchema.extend({ state: z.literal("unavailable") }),
]);
const knownStates = new Set<string>(knownAddressSchema.options.map(option => option.shape.state.value));

export const temporaryAddressSchema = knownAddressSchema.or(
  z.object({ state: z.string().min(1).refine(state => !knownStates.has(state)) }).transform(() => undefined),
).nullish().transform(address => {
  if (!address || address.state !== "acquiring") return address ?? undefined;
  const { retryAfterMs, manualRetryAfterMs, ...snapshot } = address;
  const now = performance.now();
  return {
    ...snapshot,
    ...(retryAfterMs === undefined ? {} : { retryAt: now + retryAfterMs }),
    ...(manualRetryAfterMs === undefined ? {} : { manualRetryAt: now + manualRetryAfterMs }),
  };
});

export type TemporaryAddress = NonNullable<z.output<typeof temporaryAddressSchema>>;

/** The address a tunnel node keeps for the channel, there while the site last started has one: being connected, open,
 *  kept while the channel is not published through the node, being revoked, or out of the node's reach with its reason.
 *  A revoke stays `retiring` until the node confirms it. Only a site's root is taken as the address. Once an address is
 *  open the App opens it itself, once: it leads to this channel, another Piik answers, or no answer could tell. */
export const tunnelAddressSchema = z.object({
  server: z.string().url(),
  state: z.enum(["connecting", "active", "offline", "retiring", "unavailable"]),
  url: z.string().refine(value => siteEntryURL(value)?.origin === value).optional(),
  reason: z.string().optional(),
  retiring: z.boolean().optional(),
  check: z.enum(["verified", "different_channel", "unverified"]).optional(),
});
export type TunnelAddress = z.output<typeof tunnelAddressSchema>;
/** Ask the node again with the address's key, ask for a new address under a new key, or revoke the address. */
export type TunnelAddressAction = "retry" | "renew" | "retire";
export type TemporaryAddressAction = "check" | "replace" | "retry" | "cancel";

const addressCheck = z.object({ origin: z.string().url(), reachable: z.boolean() });
const addressRequest = z.object({ asked: z.literal(true) });

/** The App took a request about the tunnel node's address; what came of it follows in the address's state. */
export function confirmTunnelAddressAction(reply: unknown): void {
  if (!addressRequest.safeParse(reply).success) throw new Error("invalid_app_response");
}

export function confirmTemporaryAddressAction(action: TemporaryAddressAction, reply: unknown): void {
  const schema = action === "check" ? addressCheck : addressRequest;
  if (!schema.safeParse(reply).success) throw new Error("invalid_app_response");
}
