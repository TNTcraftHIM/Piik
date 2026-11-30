/** Send launcher POSTs with the JSON body required by the App's origin guard. */
export function launcherPost(path: string, body: unknown = {}, signal?: AbortSignal): Promise<Response> {
  return fetch(`/api/client-launcher/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
}
