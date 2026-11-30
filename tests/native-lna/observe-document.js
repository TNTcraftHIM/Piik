// Call through MainWindow.content.evaluate_script after the normal ChannelPage has settled.
// The input is the fixture-owned App port obtained from ServiceEvent::Ready.launcher.
async function observeDocument(port) {
  if (!isSecureContext || window.piikNativeWindow !== "integrated") throw Error("fixture-context");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw Error("fixture-port");
  const toolbar = document.querySelector(".lr-app-connect");
  if (!toolbar) throw Error("missing-app-control");
  const ready = toolbar.classList.contains("is-ready");
  const activated = navigator.userActivation.hasBeenActive;
  async function query(name) {
    try { return (await navigator.permissions.query({name})).state; }
    catch { return "unsupported"; }
  }
  const permission = {
    loopback: await query("loopback-network"),
    legacy: await query("local-network-access")
  };
  async function fetchProbe(path) {
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/" + path,
        {cache:"no-store", signal:AbortSignal.timeout(6000)});
      const body = response.ok ? await response.json() : null;
      return {status:response.status, ownApp:body?.port === port,
        hasToken:typeof body?.token === "string" && body.token.length > 0};
    } catch (e) { return {status:null, error:e.name, ownApp:false, hasToken:false}; }
  }
  return {origin:location.origin, activated, ready, permission,
    discovery:await fetchProbe("connect-discovery"), health:await fetchProbe("health")};
}
