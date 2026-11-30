import assert from "node:assert/strict";

// Accept events only from the main content WebView. No bodies, headers, request
// URLs or WebSocket subprotocols are retained. ExtraInfo can precede its request.
export function collectNetwork(origin, port) {
  const requests = new Map();
  const clock = new URL("http://127.0.0.1:" + port);
  function observe(method, p) {
    if (!p.requestId || !["Network.requestWillBeSent","Network.requestWillBeSentExtraInfo",
      "Network.responseReceivedExtraInfo","Network.loadingFailed"].includes(method)) return;
    const row = requests.get(p.requestId) ?? {};
    requests.set(p.requestId,row);
    if (method === "Network.requestWillBeSent") {
      const dest = new URL(p.request.url);
      const relevant = new URL(p.documentURL).origin === origin && dest.origin === clock.origin
        && p.request.method === "GET" && ["/health","/connect-discovery"].includes(dest.pathname);
      row.endpoint = relevant ? dest.pathname : undefined;
    } else if (method === "Network.requestWillBeSentExtraInfo") {
      row.sourceSpace = p.clientSecurityState?.initiatorIPAddressSpace;
      row.secure = p.clientSecurityState?.initiatorIsSecureContext;
    } else if (method === "Network.responseReceivedExtraInfo") {
      row.targetSpace = p.resourceIPAddressSpace;
      row.status = p.statusCode;
    } else {
      row.cors = p.corsErrorStatus?.corsError;
      row.blocked = p.blockedReason;
    }
  }
  return {observe, finish: () => [...requests.values()].filter(row=>row.endpoint)};
}

export function checkPhase({origin, approved, reopened, document, network}, expectedReady=approved) {
  assert.equal(document.origin,origin);
  if (reopened) assert.equal(document.activated,false,"unexpected activation before passive reopen");
  const canonical = network.filter(row => row.secure === true &&
    ["Local","Private"].includes(row.sourceSpace) && row.targetSpace === "Loopback");
  assert(canonical.some(row=>row.endpoint === "/connect-discovery" && row.status === 200),
    "Need observed HTTPS Local → Loopback discovery GET 200");
  assert.equal(document.discovery.status,200);
  assert.equal(document.discovery.ownApp,true);
  assert.equal(document.discovery.hasToken,false);
  assert(canonical.some(row=>row.endpoint === "/health" && row.status === (approved ? 200 : 403)),
    "Need server authorization status for this origin's actual health request");
  assert.equal(document.health.hasToken,approved);
  if (approved) assert.equal(document.health.ownApp,true);
  assert.equal(document.ready,expectedReady);
}

export function checkBaselineDifference(rows, siteA, siteB) {
  const states = rows.map(({origin,approved,reopened})=>[origin,approved,reopened]);
  // When the old client shows no review affordance, approval occurs on the
  // main launcher and the next observation is a fresh Site A document.
  const expected = [[siteA,false,false],[siteA,true,true],[siteB,false,false]];
  if (rows.length===4) expected.splice(1,0,[siteA,true,false]);
  assert.deepEqual(states,expected);
  for (const row of rows) {
    if (row.reopened) {
      const {loopback,legacy}=row.document.permission;
      assert.equal(loopback==="unsupported" ? legacy : loopback,"prompt");
      assert.equal(row.reached,false);
      checkPhase(row,false);
    } else {
      checkPhase(row);
      if(row.approved) assert.equal(row.reached,true);
    }
  }
}
