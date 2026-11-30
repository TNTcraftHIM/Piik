import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {createServer} from "node:net";
import {join} from "node:path";
import {mkdirSync,readFileSync,existsSync,writeFileSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {localTlsOrigin} from "./local-tls-origin.mjs";
import {checkBaselineDifference} from "./network-receipt.mjs";

const [app, server, web, address, cert, key, work, receipt] = process.argv.slice(2);
assert(process.platform === "win32" && process.env.RUNNER_OS === "Windows" && process.env.GITHUB_ACTIONS === "true");
const children=[], relays=[];
const localOnly="localhost,127.0.0.1,::1,"+address;
const common={...process.env, PIIK_CHANNEL_ICE_SERVERS:"[]", NO_PROXY:localOnly, no_proxy:localOnly,
  HTTPS_PROXY:"http://127.0.0.1:1",HTTP_PROXY:"http://127.0.0.1:1",ALL_PROXY:"http://127.0.0.1:1"};
delete common.PIIK_CHANNEL_APP_NO_BROWSER;
async function port() {
  const listener=createServer();
  listener.listen(0,"127.0.0.1");
  await once(listener,"listening");
  const selected=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  return selected;
}
function start(exe,args,env) {
  const child=spawn(exe,args,{env:{...common,...env},windowsHide:true,
    stdio:["ignore","ignore",exe===server ? "pipe" : "ignore"]});
  if (child.stderr) {
    let tail="";
    child.stderr.setEncoding("utf8").on("data",chunk=>{
      tail=(tail+chunk).slice(-4096);
      // Emit a known startup diagnostic only. Other lines may contain owner links.
      for (const message of ["invalid_owner_key","frontend directory must contain index.html",
        "invalid_site_origin","No Server UDP listener available"]) {
        if (tail.includes(message)) child.startupDiagnostic=message;
      }
    });
  }
  children.push(child);
  child.on("error",error=>{child.startError=error;});
  return child;
}
async function wait(url, child) {
  const end=Date.now()+30000;
  while(Date.now()<end) {
    if(child.startError) throw child.startError;
    assert(child.exitCode===null && child.signalCode===null,"fixture process exited before "+url.pathname+
      " ("+(child.startupDiagnostic ?? "unclassified")+"; exit="+child.exitCode+")");
    try {const response=await fetch(url,{signal:AbortSignal.timeout(800)});await response.body?.cancel();if(response.ok) return;} catch {}
    await sleep(150);
  }
  throw Error("Timeout waiting for "+url.pathname);
}
mkdirSync(work);
const closeErrors=[];
try {
  for(const name of ["A","B"]) {
    const backend=await port();
    const relay=await localTlsOrigin({address,port:0,backend,cert,key});
    relays.push(relay);
    const domain=start(server,[],{PIIK_CHANNEL_OWNER_KEY:randomUUID(),PIIK_CHANNEL_WEB_ORIGIN:relay.origin,PIIK_CHANNEL_WEB_DIR:web,
      PIIK_CHANNEL_BIND_ADDRESS:"127.0.0.1",PIIK_CHANNEL_PORT:String(backend),
      PIIK_CHANNEL_UDP_BIND_ADDRESS:"127.0.0.1",PIIK_CHANNEL_UDP_PORT:String(backend),
      PIIK_CHANNEL_SERVICE_TRANSIT:"false",PIIK_CHANNEL_DATA_DIR:join(work,name)});
    await wait(new URL("http://127.0.0.1:"+backend+"/healthz"),domain);
  }
  const control=await port();
  const launcher="http://127.0.0.1:"+control+"/client";
  const debug=await port();
  const endpoint="http://127.0.0.1:"+debug;
  if(debug===control) throw Error("Control and inspector ports coincide");
  const desktop=start(app,[],{PIIK_CHANNEL_APP_PORT:String(control),PIIK_CHANNEL_APP_WEB_DIR:web,
    PIIK_CHANNEL_APP_DATA_DIR:join(work,"app"),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+debug});
  await wait(new URL(launcher),desktop);
  await wait(new URL("/json/version",endpoint),desktop);
  const driver=start(process.execPath,[join(import.meta.dirname,"hosted-scenario.mjs"),endpoint,launcher,
    ...relays.map(r=>r.origin),receipt],{});
  const exited=once(driver,"exit").then(([code])=>code);
  const watchdog=setTimeout(()=>driver.kill(),240000);
  let code;
  try {code=await exited;} finally {clearTimeout(watchdog);}
  assert(existsSync(receipt),"Driver did not write a receipt");
  if(code!==0) {
    const detail=JSON.parse(readFileSync(receipt,"utf8"));
    assert(detail.failures?.length,"Missing assertion failure");
    checkBaselineDifference(detail.receipt,relays[0].origin,relays[1].origin);
    process.exitCode=10;
  }
} finally {
  for(const child of children.reverse()) {
    if(!child.pid || child.exitCode!==null || child.signalCode!==null) continue;
    const done=once(child,"exit");
    const killed=spawnSync("taskkill.exe",["/PID",String(child.pid),"/T","/F"],{windowsHide:true,stdio:"ignore"});
    if(killed.status!==0 && child.exitCode===null) closeErrors.push("could not stop owned pid "+child.pid);
    else await done;
  }
  for(const relay of relays) { try {await relay.close();} catch {closeErrors.push("TLS listener did not close");} }
  writeFileSync(join(work,"cleanup.json"),JSON.stringify({children:children.map(p=>({pid:p.pid,exit:p.exitCode,signal:p.signalCode,startupDiagnostic:p.startupDiagnostic})),closeErrors}));
  assert.deepEqual(closeErrors,[]);
}
