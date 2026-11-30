import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {collectNetwork, checkPhase} from "./network-receipt.mjs";

// CDP belongs to the single disposable App started by the hosted fixture.
// Never auto-attach to installed browsers or search a machine for debuggers.
const [endpoint, launcherURL, siteA, siteB, output] = process.argv.slice(2);
assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_OS === "Windows");
const launcher = new URL(launcherURL), debug = new URL(endpoint);
assert(launcher.hostname === "127.0.0.1" && debug.hostname === "127.0.0.1");
assert.equal(launcher.pathname,"/client");
for (const site of [siteA,siteB]) assert.equal(new URL(site).protocol,"https:");
assert.notEqual(siteA,siteB);
const port = Number(launcher.port);
const script = readFileSync(new URL("observe-document.js",import.meta.url),"utf8");
const sockets = [], receipt = [], failures = [];
let current, version;
async function until(fn, label, timeout=30000) {
  const end = Date.now()+timeout;
  while (Date.now()<end) {const result = await fn(); if (result) return result; await sleep(100);}
  throw Error("Timeout: " + label);
}
async function findTarget(predicate, name) {
  return until(async () => {
    const targets = await (await fetch(new URL("/json/list",debug))).json();
    return targets.find(t=>["page","webview"].includes(t.type) && predicate(new URL(t.url)));
  },name);
}
async function attach(target, observe) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  sockets.push(socket);
  await new Promise((resolve,reject)=>{socket.onopen=resolve; socket.onerror=reject;});
  let serial=0; const pending=new Map();
  socket.onmessage=({data})=>{
    const packet=JSON.parse(data);
    if (packet.id) {pending.get(packet.id)?.(packet); pending.delete(packet.id);}
    else observe?.(packet.method,packet.params);
  };
  async function send(method, params={}) {
    const id=++serial;
    const result=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout: "+method));},20000);
      pending.set(id,p=>{clearTimeout(timer);resolve(p);});
    });
    socket.send(JSON.stringify({id,method,params}));
    const packet=await result;
    if (packet.error) throw Error("CDP failed: "+method+" "+packet.error.code);
    return packet.result;
  }
  async function evaluate(expression) {
    const reply=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if(reply.exceptionDetails) throw Error("Document evaluation failed");
    return reply.result.value;
  }
  async function click(selector) {
    const {root}=await send("DOM.getDocument");
    const {nodeId}=await send("DOM.querySelector",{nodeId:root.nodeId,selector});
    assert(nodeId,"No target: "+selector);
    await send("DOM.scrollIntoViewIfNeeded",{nodeId});
    const point=await until(()=>evaluate(`(() => {
      const matches=document.querySelectorAll(${JSON.stringify(selector)});
      if(matches.length!==1 || matches[0].disabled) return null;
      const e=matches[0],r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      return r.width && r.height && e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
    })()`),"hit-test "+selector);
    await send("Input.dispatchMouseEvent",{type:"mouseMoved",...point});
    await send("Input.dispatchMouseEvent",{type:"mousePressed",button:"left",buttons:1,clickCount:1,...point});
    await send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",buttons:0,clickCount:1,...point});
  }
  return {send,evaluate,click};
}
try {
  const main=await attach(await findTarget(url=>url.origin===launcher.origin && url.pathname==="/client","launcher"),(m,p)=>current?.observe(m,p));
  const runtime=await main.send("Browser.getVersion");
  version={product:runtime.product,userAgent:runtime.userAgent,protocolVersion:runtime.protocolVersion};
  await main.send("Network.enable");
  const phase = async (origin,approved,reopened) => {
    current=collectNetwork(origin,port);
    if(await main.evaluate("location.href") !== launcher.href) {
      await main.send("Page.navigate",{url:launcher.href});
    }
    // Use the real address form so entryURL supplies the session's verified App port.
    const input="document.querySelector('.lr-site-bookmark-open input')";
    await until(()=>main.evaluate("location.href==="+JSON.stringify(launcher.href)+" && Boolean("+input+" && !"+input+".disabled)"),"ordinary launcher address form");
    await main.click(".lr-site-bookmark-open input");
    assert(await main.evaluate("document.activeElement==="+input));
    const selectAll={key:"a",code:"KeyA",windowsVirtualKeyCode:65,modifiers:2};
    await main.send("Input.dispatchKeyEvent",{type:"rawKeyDown",...selectAll});
    await main.send("Input.dispatchKeyEvent",{type:"keyUp",...selectAll});
    await main.send("Input.insertText",{text:origin});
    assert.equal(await main.evaluate(input+".value"),origin);
    const enter={key:"Enter",code:"Enter",windowsVirtualKeyCode:13};
    await main.send("Input.dispatchKeyEvent",{type:"keyDown",text:"\r",...enter});
    await main.send("Input.dispatchKeyEvent",{type:"keyUp",...enter});
    const confirm="document.querySelector(\"dialog:modal button[aria-label='Open']\")";
    await until(()=>main.evaluate("Boolean("+confirm+")"),"confirm address");
    await main.click("dialog:modal button[aria-label='Open']");
    await until(()=>main.evaluate("location.origin==="+JSON.stringify(origin)+" && !!document.querySelector('.lr-app-connect')"),"production Site");
    return inspect(origin,approved,reopened);
  };
  async function inspect(origin,approved,reopened) {
    // For unapproved Sites, wait for the actual automatic decision. An initial idle
    // button exists before native discovery has even begun.
    const state=approved ? "document.querySelector('.lr-app-connect.is-ready')" :
      "document.querySelector(\".lr-app-connect[aria-label='Review App access']\")";
    let reached=true;
    try { await until(()=>main.evaluate("Boolean("+state+")"),"automatic Site state",15000); }
    catch { reached=false; }
    const document=await main.evaluate("("+script+")("+port+")");
    const row={origin,approved,reopened,document,network:current.finish(),reached};
    receipt.push(row);
    try {checkPhase(row);assert(reached,"automatic production Site state");}
    catch(error) {failures.push({origin,approved,reopened,reason:error.message});}
    return reached;
  }
  const offered=await phase(siteA,false,false);
  let popup;
  if (offered) {
    await main.click(".lr-app-connect[aria-label='Review App access']");
    popup=await attach(await findTarget(url=>url.origin===launcher.origin && url.searchParams.get("site")===siteA,"approval window"));
  } else {
    const approval=new URL(launcher.href);
    approval.searchParams.set("site",siteA);
    await main.send("Page.navigate",{url:approval.href});
    popup=main;
  }
  const allow="document.querySelector(\".lr-client-approval-actions button[aria-label='Allow access']\")";
  await until(()=>popup.evaluate("document.querySelector('.lr-client-approval-origin strong')?.textContent==="+JSON.stringify(siteA)+" && Boolean("+allow+")"),"exact approval origin");
  current=collectNetwork(siteA,port);
  await popup.click(".lr-client-approval-actions button[aria-label='Allow access']");
  if (offered) await inspect(siteA,true,false);
  else await until(()=>main.evaluate("Boolean(document.querySelector('.lr-client-approval-check'))"),"launcher saved approval");
  await phase(siteA,true,true);
  await phase(siteB,false,false);
} finally {
  writeFileSync(output,JSON.stringify({version,receipt,failures},null,2));
  for(const socket of sockets) socket.close();
}
assert.equal(failures.length,0,"Inspect stage assertions in the receipt");
