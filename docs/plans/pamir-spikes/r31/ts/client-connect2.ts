// Spike 31b: the Connect client (@connectrpc/connect-node speaking gRPC,
// protoc-gen-es) through spike 31's cases. node client-connect2.js <mode> <socket> [...]
//   env WINDOW=<bytes>: HTTP/2 stream window (Node's settings.initialWindowSize)
//       and the connection window (session.setLocalWindowSize, by wrapping
//       http2.connect, since Connect has no option for it)
//   env PING="interval,timeout,idle" (ms, ms, 0|1), IDLE=<ms>: Connect's ping
//       and idle-connection options; READMAX=<bytes>: readMaxBytes
import * as net from "node:net";
import type * as http2 from "node:http2";
declare const require: any;
import { createClient, ConnectError, Code } from "@connectrpc/connect";
import { createGrpcTransport, Http2SessionManager } from "@connectrpc/connect-node";
import { create, toBinary } from "@bufbuild/protobuf";
import { Pamir, ExecInputSchema, ExecInput, ChunkSchema, ListPodsResponseSchema } from "./gen-connect/pamir_pb";

const [, , mode, sock, ...rest] = process.argv;
const WIN = process.env.WINDOW ? Number(process.env.WINDOW) : 0;
if (WIN) {
  // the module object connect-node itself calls through
  const h2 = require("http2");
  const orig = h2.connect;
  h2.connect = (...a: any[]) => {
    const s: http2.ClientHttp2Session = (orig as any)(...a);
    s.once("connect", () => { s.setLocalWindowSize(WIN); if (process.env.SHOWWIN) console.log("session window:", JSON.stringify(s.state)); });
    return s;
  };
}
const ping = process.env.PING ? process.env.PING.split(",").map(Number) : undefined;
let conns = 0;
const transport = () => createGrpcTransport({
  baseUrl: "http://pamir.invalid",
  nodeOptions: { createConnection: () => { conns++; return net.connect(sock); }, ...(WIN ? { settings: { initialWindowSize: WIN } } : {}) },
  ...(ping ? { pingIntervalMs: ping[0], pingTimeoutMs: ping[1], pingIdleConnection: !!ping[2] } : {}),
  ...(process.env.IDLE ? { idleConnectionTimeoutMs: Number(process.env.IDLE) } : {}),
  ...(process.env.READMAX ? { readMaxBytes: Number(process.env.READMAX) } : {}),
});
const mk = () => createClient(Pamir, transport());
const now = () => performance.now();
const wallNs = () => (performance.timeOrigin + performance.now()) * 1e6;
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
const q = (v: number[], p: number) => { const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]; };
const stats = (v: number[]) => `n=${v.length} median ${q(v, 0.5).toFixed(2)} ms, p99 ${q(v, 0.99).toFixed(2)}, max ${Math.max(...v).toFixed(2)}`;
const stamp = () => new Date().toISOString().slice(11, 23);
const code = (e: any) => (e instanceof ConnectError ? Code[e.code] + ": " + e.rawMessage : String(e));
const enc = new TextEncoder();

/** An input stream the caller pushes into; end() finishes it. */
function pushable<T>() {
  const buf: T[] = []; let wake: (() => void) | null = null; let done = false;
  return {
    push(v: T) { buf.push(v); wake?.(); },
    end() { done = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (buf.length) yield buf.shift()!;
        if (done) return;
        await new Promise<void>((r) => (wake = r)); wake = null;
      }
    },
  };
}
const start = (pod: string, argv: string[], tty: boolean, rows = 24, cols = 80) =>
  create(ExecInputSchema, { msg: { case: "start", value: { pod, container: "app", argv, tty, size: { rows, cols } } } });
const input = (s: string) => create(ExecInputSchema, { msg: { case: "input", value: enc.encode(s) } });

async function restart() {
  const pod = rest[0]; const secs = Number(rest[1] || 30); const c = mk();
  const t0 = Date.now(); const rel = () => ((Date.now() - t0) / 1000).toFixed(3);
  let lastErr = 0;
  const who = async () => { try { const w = await c.whoAmI({}, { timeoutMs: 3000 }); return `connection ${w.connection}, ${w.caller}`; } catch (e) { return code(e); } };
  // The driver's own loop: Connect has no wait-for-ready and no backoff, so
  // a failed (re)subscribe waits and tries again, 50 ms doubling to 2 s.
  const watchLoop = async () => {
    let backoff = 50; let attempts = 0;
    for (;;) {
      try {
        let first = true;
        for await (const _ of c.watch({ namespace: "ns1", intervalMs: 200 })) {
          if (first) {
            first = false; backoff = 50;
            console.log(`${rel()} s: watch delivering${lastErr ? ` again, ${((Date.now() - lastErr) / 1000).toFixed(3)} s after it ended, ${attempts} failed attempts between` : ""} (${await who()}; ${conns} connections dialled so far)`);
            attempts = 0;
          }
        }
        console.log(`${rel()} s: watch ended cleanly`);
      } catch (e) {
        if (attempts === 0 || process.env.VERBOSE) console.log(`${rel()} s: watch ${attempts === 0 ? "ended" : `attempt ${attempts} failed`}: ${code(e)} (${conns} connections dialled)`);
        if (attempts === 0) lastErr = Date.now();
        attempts++;
      }
      await sleep(backoff); backoff = Math.min(2000, backoff * 2);
    }
  };
  const execOnce = async () => {
    const inp = pushable<ExecInput>(); inp.push(start(pod, ["sleep", "1000"], true));
    try { for await (const m of c.exec(inp)) { if (m.msg.case === "exitStatus") console.log(`${rel()} s: exec exit ${m.msg.value}`); } console.log(`${rel()} s: exec ended cleanly`); }
    catch (e) { console.log(`${rel()} s: exec ended: ${code(e)}`); }
  };
  console.log(`${rel()} s: start at epoch ${(t0 / 1000).toFixed(3)}, ${await who()}`);
  watchLoop(); execOnce();
  await sleep(secs * 1000);
  console.log(`${rel()} s: done, ${await who()}; ${conns} connections dialled`);
  process.exit(0);
}

async function idle() {
  const secs = Number(rest[0] || 600); const c = mk();
  console.log(`${stamp()} watch open, nothing happening; PING=${process.env.PING ?? "default"} IDLE=${process.env.IDLE ?? "default"}`);
  try { for await (const _ of c.watch({ namespace: "ns1", intervalMs: 0 })) { /* none */ } console.log(`${stamp()} watch ended cleanly`); }
  catch (e) { console.log(`${stamp()} watch ended: ${code(e)}`); process.exit(0); }
  await sleep(secs * 1000); process.exit(0);
}

/** A unary call, then nothing open: does the idle timeout close the connection? */
async function idleNoCall() {
  const secs = Number(rest[0] || 10); const c = mk();
  const w = await c.whoAmI({}); console.log(`${stamp()} WhoAmI on connection ${w.connection}; now no call open for ${secs} s`);
  await sleep(secs * 1000);
  const w2 = await c.whoAmI({}); console.log(`${stamp()} WhoAmI on connection ${w2.connection} (${conns} dialled)`);
  process.exit(0);
}

async function rtt() {
  const pod = rest[0]; const N = Number(rest[1] || 300); const c = mk();
  const ks: number[] = [];
  {
    const inp = pushable<ExecInput>(); inp.push(start(pod, ["sh", "-c", "cat > /dev/null"], true));
    const it = c.exec(inp)[Symbol.asyncIterator]();
    await sleep(800);
    for (let i = 0; i < N; i++) {
      const t0 = now(); inp.push(input("x"));
      for (;;) { const r = await it.next(); if (r.done || r.value.msg.case === "stdout") break; }
      ks.push(now() - t0); await sleep(5);
    }
    inp.end(); it.return?.();
  }
  console.log("keystroke through exec (terminal echo):", stats(ks));
  const eg: number[] = [];
  {
    const inp = pushable<any>(); const it = c.echo(inp)[Symbol.asyncIterator]();
    for (let i = 0; i < N; i++) { const t0 = now(); inp.push(create(ChunkSchema, { data: new Uint8Array(16).fill(120) })); await it.next(); eg.push(now() - t0); await sleep(5); }
    inp.end(); it.return?.();
  }
  console.log("16 bytes through gRPC Echo:", stats(eg));
  process.exit(0);
}

async function tput() {
  const pod = rest[0]; const mb = Number(rest[1] || 256); const c = mk();
  for (let k = 0; k < 2; k++) {
    let bytes = 0; const t0 = now();
    const inp = pushable<ExecInput>(); inp.push(start(pod, ["head", "-c", String(mb << 20), "/dev/zero"], false));
    for await (const m of c.exec(inp)) { if (m.msg.case === "stdout") bytes += m.msg.value.length; if (m.msg.case === "exitStatus") inp.end(); }
    console.log(`exec output, ${(bytes / 1048576).toFixed(0)} MiB: ${(bytes / 1048576 / ((now() - t0) / 1000)).toFixed(0)} MiB/s`);
    const total = mb << 20; let got = 0; const t1 = now();
    const ein = pushable<any>(); const chunk = new Uint8Array(65536);
    (async () => { let sent = 0; while (sent < total) { ein.push(create(ChunkSchema, { data: chunk })); sent += chunk.length; if ((sent >> 16) % 16 === 0) await sleep(0); } })();
    for await (const m of c.echo(ein)) { got += m.data.length; if (got >= total) { ein.end(); break; } }
    console.log(`gRPC Echo, ${mb} MiB each way: ${(got / 1048576 / ((now() - t1) / 1000)).toFixed(0)} MiB/s`);
  }
  process.exit(0);
}

async function cancel() {
  const pod = rest[0]; const c = mk(); const ac = new AbortController();
  const inp = pushable<ExecInput>(); inp.push(start(pod, ["sleep", "1000"], false));
  setTimeout(() => { console.log(`cancelling an exec of sleep 1000 at ${(Date.now() / 1000).toFixed(3)} (epoch s)`); ac.abort(); }, 1000);
  try { for await (const _ of c.exec(inp, { signal: ac.signal })) { /* */ } } catch (e) { console.log(`the client's call ended: ${code(e)}`); }
  await sleep(1500); process.exit(0);
}

/** One form of the listing per process, so its peak memory is its own. */
async function list() {
  const form = rest[0]; const n = Number(rest[1]); const c = mk();
  await c.whoAmI({});
  const base = process.memoryUsage().rss; let peakHeap = 0;
  const tick = setInterval(() => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); }, 2);
  const t0 = now(); let pods = 0; let bytes = 0; let version = "";
  try {
    if (form === "one") { const r = await c.listPods({ namespace: "ns1", count: n }); pods = r.pods.length; bytes = toBinary(ListPodsResponseSchema, r).length; }
    else { for await (const m of c.listPodsStream({ namespace: "ns1", count: n })) { if (m.item.case === "pod") pods++; else if (m.item.case === "version") version = m.item.value; } }
  } catch (e) { console.log(`${form} ${n}: ${code(e)}`); process.exit(0); }
  const ms = now() - t0; clearInterval(tick);
  const hwm = (await import("node:fs")).readFileSync("/proc/self/status", "utf8").match(/VmHWM:\s+(\d+)/)![1];
  console.log(`${form} ${n}: ${pods} pods${bytes ? `, ${(bytes / 1e6).toFixed(1)} MB` : ""}${version ? `, then version ${version}` : ""} in ${ms.toFixed(0)} ms; peak heap ${(peakHeap / 1048576).toFixed(0)} MiB, peak RSS ${(Number(hwm) / 1024).toFixed(0)} MiB (RSS before the call ${(base / 1048576).toFixed(0)} MiB)`);
  process.exit(0);
}

/** A watch re-subscribed every 15 ms after any failure, on a session manager
 *  of our own whose state is logged on each failure; a run of failures with
 *  no new dial is reported as stuck, and then a fresh transport is tried. */
async function stress() {
  const secs = Number(rest[0] || 150); const t0 = Date.now(); const rel = () => ((Date.now() - t0) / 1000).toFixed(3);
  const mkc = () => {
    const sm = new Http2SessionManager("http://pamir.invalid", ping ? { pingIntervalMs: ping[0], pingTimeoutMs: ping[1] } : {}, { createConnection: () => { conns++; return net.connect(sock); } });
    return { sm, c: createClient(Pamir, createGrpcTransport({ baseUrl: "http://pamir.invalid", sessionManager: sm })) };
  };
  let { sm, c } = mkc();
  let drops = 0, recovered = 0, stuck = 0, fails = 0, connsAtFail = 0, delivering = false;
  let lastEvent = Date.now(), inCall = false, hungSince = 0, hangs = 0;
  setInterval(() => {
    const quiet = Date.now() - lastEvent;
    if (inCall && quiet > 3000 && !hungSince) { hungSince = lastEvent; hangs++; console.log(`${rel()} s: HUNG: a watch call open with no event and no error for ${(quiet / 1000).toFixed(1)} s; manager ${sm.state()}; ${conns} dialled`);  if (hungSince && process.env.RECOVER) { console.log(`${rel()} s: aborting the session to go on counting`); sm.abort(new Error("hung")); } }
    if (hungSince && quiet <= 3000) { console.log(`${rel()} s: the hung call moved again after ${((Date.now() - hungSince) / 1000).toFixed(1)} s`); hungSince = 0; }
  }, 500);
  const end = Date.now() + secs * 1000;
  while (Date.now() < end) {
    try {
      inCall = true; lastEvent = Date.now();
      for await (const _ of c.watch({ namespace: "ns1", intervalMs: 200 })) {
        lastEvent = Date.now();
        if (!delivering) { delivering = true; if (drops) recovered++; if (process.env.VERBOSE) console.log(`${rel()} s: delivering after ${fails} failures; ${conns} dialled`); fails = 0; }
        if (Date.now() > end) break;
      }
    } catch (e) {
      inCall = false;
      if (delivering) { drops++; delivering = false; connsAtFail = conns; }
      fails++;
      const st = `${sm.state()}${sm.error() ? " (" + sm.error()!.message + ")" : ""}`;
      if (process.env.VERBOSE) console.log(`${rel()} s: fail ${fails}: ${code(e)}; manager ${st}; ${conns} dialled`);
      if (fails >= 40 && conns - connsAtFail < fails / 4) {
        stuck++; console.log(`${rel()} s: STUCK: ${fails} failures since drop ${drops}, only ${conns - connsAtFail} dials; manager ${st}; last ${code(e)}. Trying a fresh transport.`);
        ({ sm, c } = mkc()); fails = 0; connsAtFail = conns;
      }
      await sleep(15);
    }
  }
  console.log(`${rel()} s: done: ${drops} drops, ${recovered} recovered, ${stuck} stuck, ${hangs} hung calls; ${conns} dials`);
  process.exit(0);
}

({ stress, restart, idle, idleNoCall, rtt, tput, cancel, list } as Record<string, () => Promise<void>>)[mode]().catch((e) => { console.error("failed:", e); process.exit(1); });
