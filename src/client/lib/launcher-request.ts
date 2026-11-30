/**
 * A request that changes something in the App. The App takes these from its own pages as JSON
 * and refuses any other, so every one of them is made here.
 */
export function launcherPost(path: string, body: unknown = {}, signal?: AbortSignal): Promise<Response> {
  return fetch(`/api/client-launcher/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
}
