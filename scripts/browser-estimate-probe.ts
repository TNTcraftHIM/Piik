// What a page's own bandwidth estimate reads beside what its copies send: the Browser control for automatic
// sender admission (ADR-0018, decision 5). One headless page on loopback holds every sender and receiver; no ICE
// server is configured. A run's shape is the network conditions requested from DevTools for that page; the
// driver does not establish that they act as one bottleneck shared by the page's connections.
//
//   npx tsx scripts/browser-estimate-probe.ts '<run>' ['<run>' ...]
//
// A run is a JSON object: copies, copyKbps (each sender's maximum), seconds; optional warm (seconds left out of
// the summary, 15), hint (the track's contentHint), mime, askAt/askEnd/askKbps/askPair (raise one sender's
// maximum for a while) and shape {kbps, latency, queue, loss}. Without shape no condition is requested.
// A run whose page reports an error is saved and ends the invocation as failed.
//
// It measures Chrome's encoder on a canvas track. It does not cover the product's pooled encoded frames, where
// an output's own encoding parameters are the allocation, nor a real link. Results stay in build/.
import { createServer } from 'node:http';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { CdpConnection, cleanupRun, createPage, evaluate, launchChrome, reservePort, waitForVersion } from './browser-gate-harness';

interface Shape { kbps: number; latency?: number; queue?: number; loss?: number }
interface Run { copies: number; copyKbps: number; seconds: number; warm?: number; shape?: Shape }
type Series = Array<number | null>;
interface PairReport {
    route: string | null; freezes: number; lost: number; limited: string;
    available: Series; media: Series; payload: Series; transport: Series; target: Series; received: Series; fps: Series;
}
interface Report { pairs: PairReport[]; error?: string }

const texts = process.argv.slice(2);
if (!texts.length) throw Error('Expected at least one run as a JSON object');
const runs = texts.map(text => {
    const run = JSON.parse(text) as Run;
    for (const key of ['copies', 'copyKbps', 'seconds'] as const)
        if (!Number.isInteger(run[key]) || run[key] <= 0) throw Error(`${key} must be a positive integer: ${text}`);
    if (run.shape && !(run.shape.kbps > 0)) throw Error(`shape.kbps must be positive: ${text}`);
    return run;
});
const median = (values: Series) => {
    const sorted = values.filter(value => value !== null).sort((x, y) => x - y);
    if (!sorted.length) return null;
    const upper = sorted[Math.floor(sorted.length / 2)];
    return sorted.length % 2 ? upper : (sorted[sorted.length / 2 - 1] + upper) / 2;
};
/** The pair's readings after the warm-up: medians, and in how many seconds the spare covered one more copy. */
function summary(pair: PairReport, warm: number) {
    const cost = median(pair.media.slice(warm));
    const spare = pair.available.map((value, at) => {
        const sent = pair.media[at];
        return value === null || sent === null ? null : value - sent;
    }).slice(warm).filter(value => value !== null);
    return { available: median(pair.available.slice(warm)), media: cost, transport: median(pair.transport.slice(warm)),
        received: median(pair.received.slice(warm)), spare: median(spare),
        secondsWithRoom: cost === null ? 0 : spare.filter(value => value >= cost).length, secondsRead: spare.length };
}

const root = resolve(import.meta.dirname, '..');
const body = await readFile(join(root, 'scripts/browser-estimate-page.js'));
const server = createServer((request, response) => {
    const script = new URL(request.url!, 'http://127.0.0.1').pathname === '/probe.js';
    response.setHeader('Content-Type', script ? 'text/javascript' : 'text/html');
    response.end(script ? body
        : '<!doctype html><meta charset=utf-8><title>Browser estimate</title><script type=module src=/probe.js></script>');
});
let cdp: CdpConnection | null = null, chrome: ChildProcessWithoutNullStreams | null = null, profile: string | null = null;
let port = 0, debugPort = 0;
const result: Record<string, unknown> = { runs: [] };
try {
    await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    port = (server.address() as { port: number }).port;
    debugPort = await reservePort();
    profile = await mkdtemp(join(tmpdir(), 'piik-browser-estimate-'));
    chrome = await launchChrome(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', debugPort, profile,
        ['--headless=new', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
            '--disable-background-timer-throttling', '--disable-renderer-backgrounding']);
    chrome.stdout.resume(); chrome.stderr.resume();
    const version = await waitForVersion(debugPort, chrome);
    result.browser = version.Browser;
    cdp = await CdpConnection.connect(version.webSocketDebuggerUrl, Date.now() + 5000);
    const page = await createPage(cdp, `http://127.0.0.1:${port}/`);
    await cdp.call('Network.enable', {}, page.sessionId, Date.now() + 3000);
    for (const [index, run] of runs.entries()) {
        const shape = run.shape;
        await cdp.call('Network.emulateNetworkConditions', shape
            ? { offline: false, latency: shape.latency ?? 0, downloadThroughput: shape.kbps * 125, uploadThroughput: shape.kbps * 125,
                packetLoss: shape.loss ?? 0, packetQueueLength: shape.queue ?? 0, packetReordering: false }
            : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, page.sessionId, Date.now() + 3000);
        const report = await evaluate<Report>(cdp, page, `window.estimateProbe(${texts[index]})`, Date.now() + (run.seconds + 20) * 1000);
        const summaries = report.pairs.map(pair => summary(pair, run.warm ?? 15));
        (result.runs as unknown[]).push({ ...report, summaries });
        console.log(JSON.stringify({ run, error: report.error ?? null, routes: report.pairs.map(pair => pair.route), summaries }));
        if (report.error) throw Error(`run ${index + 1}: ${report.error}`);
    }
} catch (error) {
    result.error = String(error);
} finally {
    result.cleanup = await cleanupRun({ cdp, chrome,
        server: { close: () => new Promise<void>((done, fail) => {
            if (!server.listening) { done(); return; }
            server.close(error => error ? fail(error) : done());
        }) },
        profile, ports: [port, debugPort].filter(Boolean) });
    await mkdir(join(root, 'build/browser-estimate'), { recursive: true });
    const output = join(root, 'build/browser-estimate', Date.now() + '.json');
    await writeFile(output, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ error: result.error ?? null, output, cleanup: result.cleanup }));
    if (result.error || Object.values(result.cleanup as Record<string, boolean>).some(value => !value)) process.exitCode = 1;
}
