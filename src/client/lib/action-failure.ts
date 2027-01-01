import { isDeferredModuleFailure } from "./deferred-module-failure";

/** The code a failed operation is worded by, or null for a cancellation. */
export function actionFailureCode(error: unknown): string | null {
  if (error instanceof DOMException && error.name === "AbortError") return null;
  if (isDeferredModuleFailure(error)) return "deferred_module_load_failed";
  const code = error instanceof DOMException ? error.name : error instanceof Error ? error.message : undefined;
  return code || "operation_failed";
}
