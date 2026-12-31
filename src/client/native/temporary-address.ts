import { z } from "zod";
import { siteEntryURL } from "../lib/site-address";

const failureSchema = z.object({
  reason: z.string(), status: z.number().int().nullish(),
  provider: z.object({
    stage: z.string(), httpStatus: z.number().int().min(100).max(599).optional(), errorCode: z.number().int().optional(),
  }).optional(),
});
const retryTimes = {
  retryAfterMs: z.number().int().nonnegative().optional(),
  manualRetryAfterMs: z.number().int().nonnegative().optional(),
};
const knownAddressSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("acquiring"), attempt: z.number().int().positive(), lastFailure: failureSchema.optional(), ...retryTimes,
  }),
  z.object({ state: z.literal("published"), origin: z.string().url(), reachable: z.boolean().nullish() }),
  failureSchema.extend({ state: z.literal("unavailable") }),
]);
/** The App reports the time left; the page counts down to a moment of its own clock. */
function onPageClock<Snapshot extends { retryAfterMs?: number; manualRetryAfterMs?: number }>(address: Snapshot) {
  const { retryAfterMs, manualRetryAfterMs, ...snapshot } = address;
  const now = performance.now();
  return {
    ...snapshot,
    ...(retryAfterMs === undefined ? {} : { retryAt: now + retryAfterMs }),
    ...(manualRetryAfterMs === undefined ? {} : { manualRetryAt: now + manualRetryAfterMs }),
  };
}
const knownStates = new Set<string>(knownAddressSchema.options.map(option => option.shape.state.value));

export const temporaryAddressSchema = knownAddressSchema.or(
  z.object({ state: z.string().min(1).refine(state => !knownStates.has(state)) }).transform(() => undefined),
).nullish().transform(address => address?.state === "acquiring" ? onPageClock(address) : address ?? undefined);

export type TemporaryAddress = NonNullable<z.output<typeof temporaryAddressSchema>>;

/** What asking an address by its public name from this device found: it leads to this channel, another Piik answers, or
 *  no answer could tell. */
export const addressCheckSchema = z.enum(["verified", "different_channel", "unverified"]);
export type AddressCheck = z.output<typeof addressCheckSchema>;
export const ownAddressCheckSchema = z.object({ origin: z.string(), check: addressCheckSchema });
export type OwnAddressCheck = z.output<typeof ownAddressCheckSchema>;

/** The address a tunnel node keeps for the channel, there while the site last started has one: being connected, open,
 *  kept while the channel is not published through the node, being revoked, or out of the node's reach with its reason.
 *  A revoke stays `retiring` until the node confirms it, and is `replacing` too where a new address follows. Only a
 *  site's root is taken as the address. The App checks the address again once if it gets no response. A node out of reach is asked again by the App only while it gives a
 *  time for it; a node that limits requests also says when the person may ask. */
export const tunnelAddressSchema = z.object({
  server: z.string().url(),
  state: z.enum(["connecting", "active", "offline", "retiring", "unavailable"]),
  url: z.string().refine(value => siteEntryURL(value)?.origin === value).optional(),
  reason: z.string().optional(),
  retiring: z.boolean().optional(),
  replacing: z.boolean().optional(),
  check: addressCheckSchema.optional(),
  ...retryTimes,
}).transform(onPageClock);
export type TunnelAddress = z.output<typeof tunnelAddressSchema>;
/** Ask the node again with the address's key, ask for a new address under a new key, or revoke the address. */
export type TunnelAddressAction = "retry" | "renew" | "retire";
/** The launcher alone also asks for another address in place of the running channel's. */
export type LauncherTunnelAction = TunnelAddressAction | "replace";
export type TemporaryAddressAction = "replace" | "retry" | "cancel";

const addressRequest = z.object({ asked: z.literal(true) });

/** The App took a request about an address; what came of it follows in the address's state. */
export function confirmAddressAction(reply: unknown): void {
  if (!addressRequest.safeParse(reply).success) throw new Error("invalid_app_response");
}
