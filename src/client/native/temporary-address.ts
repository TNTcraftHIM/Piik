import { z } from "zod";

const failureSchema = z.object({
  reason: z.string(), status: z.number().int().nullish(),
  provider: z.object({
    stage: z.string(), httpStatus: z.number().int().min(100).max(599).optional(), errorCode: z.number().int().optional(),
  }).optional(),
});
const knownAddressSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("acquiring"), attempt: z.number().int().positive(), lastFailure: failureSchema.optional(),
    alternativeAvailable: z.boolean().optional(), alternativePending: z.boolean().optional(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    manualRetryAfterMs: z.number().int().nonnegative().optional(),
  }),
  z.object({ state: z.literal("published"), origin: z.string().url(), reachable: z.boolean().nullable() }),
  failureSchema.extend({ state: z.literal("unavailable"), alternativeAvailable: z.boolean().optional() }),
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
export type TemporaryAddressAction = "check" | "replace" | "retry" | "cancel" | "alternative";

const addressCheck = z.object({ origin: z.string().url(), reachable: z.boolean() });
const addressRequest = z.object({ asked: z.literal(true) });

export function confirmTemporaryAddressAction(action: TemporaryAddressAction, reply: unknown): void {
  const schema = action === "check" ? addressCheck : addressRequest;
  if (!schema.safeParse(reply).success) throw new Error("invalid_app_response");
}
