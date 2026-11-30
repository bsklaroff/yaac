Spike 31 follow-up: the Connect client, and the watchdog

**Connect holds up through restarts on two conditions: the driver retries on `Canceled` as well as `Unavailable`, and it turns Connect's ping on.**

1. **`Canceled`, not `Unavailable`.** A connection that drops under a call reaches a Connect client as **`Canceled`** ("http/2 stream closed with error code CANCEL"), not the `Unavailable` grpc-js gives. A driver loop that retries only on `Unavailable` would stop for good. (That is for an abrupt close; I didn't try a graceful shutdown.)
2. **A ping.** With the stand-in restarted again and again under it, **12 of 19 re-subscribes made just after a restart hung for good:** an open call with no event, no error and no end. With `pingIntervalMs` 3 s and `pingTimeoutMs` 2 s, **none of 23 did.**
   - The hang is not Connect's. netshim held the pod's side of the connection, its connection on to the relay had lost its peer, and it never saw an end of file; the relay held nothing for it.
   - So a hang is possible on the spike's import path through netshim and the relay, and any client with no ping would sit in it, grpc-js included. Its cause in that path is not found (details in 1), and Pamir's netshim and relay need the same check.
   - The first watchdog run, which never recovered, was most likely this.

Otherwise:
- With a retry loop of its own, the watch delivered again **0.36–0.38 s** after the stand-in or the relay restarted. Those figures are my backoff schedule (50 + 100 + 200 ms), not Connect's.
- It came back on a new HTTP/2 session that the stand-in logged as stamped by the calling pod.
- Each attempt after a drop dialled a new connection.

**Nothing pings by default.** connect-node's defaults:
- `pingIntervalMs` is infinite;
- `pingIdleConnection` is false;
- `pingTimeoutMs` is 15 s, used only once pings are on;
- `idleConnectionTimeoutMs` is 15 minutes, and its timer runs only while **no** call is open. With a watch open, nothing ever closes the connection.

A frozen stand-in leaves a watch waiting without end. With pings on (10 s and 5 s), the watch ended `Unavailable: PING timed out` 15 s after it opened.

**Under the watchdog** (`WatchdogSec=10`, the notify every 5 s from the serving loop):
- A SIGSTOPped stand-in, or one whose serving loop hung, was killed with `SIGABRT` 8.4–8.9 s after the freeze, and systemd restarted it 0.25 s later.
- The stopped process was gone 2–5 ms after the signal. SIGABRT alone does not kill a stopped process: by hand, a stopped `sleep` given SIGABRT stayed stopped, and died only on SIGCONT. So systemd continues it after the signal. A supervisor without systemd must do the same, or send SIGKILL.
- The Connect client's watch was delivering again **9.1–9.3 s** after the freeze.
- **A notify sent from an OS thread of its own does not catch a hung loop:** the unit stayed active, and the watch sat silent.

**For the relay:**
- **mlockall works** as `pamir-relay` with `CAP_SYS_RESOURCE` alone and `LimitMEMLOCK=infinity`, with no `CAP_IPC_LOCK`. It locks 1.3 MB idle and 14.8 MB with 3,000 connections.
- **Under the default 8 MiB limit the call still succeeds, but the relay later dies** with `memory allocation … failed` and an abort. The client had dialled 2,493 connections by then; by the growth per connection, the limit is crossed near 1,500. So install must set the limit and check it.
- The stand-in ran as root, with every capability, so its mlockall shows nothing about `CAP_IPC_LOCK`.
- A frozen relay was killed at 8.1–8.3 s and back with its sockets at 8.4–8.6 s. A pod started during the freeze got its first answer at 8.4–8.6 s, well inside the plan's 30 s.

**The notify every 5 s was never late on this machine.** Over a quiet ten minutes under its ordinary load (load average 1.5–2.5), both units' gaps stayed between 4,997 and 5,002 ms, and none came near 10 s. Over every logged notify of the session, which spans my own tests, the largest was 5,003 ms.

**Idle (ten minutes, a Connect watch open from each pod, nothing happening):**
- the stand-in, the relay and the runc pod's netshim made **no completed system call at all**; strace attaches and records when there is something to record;
- the gVisor client pod's sentry made 3,810 calls (its own background).

So the Connect client sends nothing on an idle watch, as with grpc-js. Under the watchdog, the stand-in and the relay each wake every 5 s by design, to notify.

## 1. Restarts

**Setup:** the client is in each pod (gVisor and runc), dialling the import at `/run/pod/api.sock`. It holds a watch, which re-subscribes in its own loop, and a terminal exec. The stand-in was restarted at 8 s and the relay at 22 s.

| | gVisor client | runc client |
|---|---|---|
| stand-in restarted: the watch and the exec see | `Canceled: http/2 stream closed with error code CANCEL (0x8)`, both | same |
| watch delivering again | 0.384 s after it ended; 3 attempts failed first (dials while nothing listened) | 0.364 s |
| relay restarted | `Canceled`, the same text; delivering again 0.381 s later | 0.367 s |
| the new connection | the stand-in logged `conn 1: pod ns1/cli-runsc`, a new session, stamped | `conn 1: pod ns1/cli-runc`, stamped |
| connections dialled over the run | 7: the first, 3 failed and 1 good for each restart | 7 |

- **What the driver's loop has to do:**
  - Connect has no wait-for-ready and no backoff. A call made while nothing answers fails at once (here `Canceled` again, because the relay accepted the import and then closed it). So the driver retries with a backoff of its own, and treats `Canceled` that it didn't cause itself (no abort of its own) the same as `Unavailable`.
  - The exec isn't resumed; the driver reports it ended.
- **Sessions:** each attempt after a drop dialled a fresh connection (the count rose 1 → 4 → 7), and `WhoAmI` worked on the first good one. When a drop ended in the usual way, no dead session was reused; the hang below is the exception.
- **The hang.** I used a stress run: the stand-in under systemd killed with SIGABRT every 2.5 s, and the client re-subscribing every 15 ms, on a session manager of its own whose state was logged on each failure.
  - **Without a ping**, a re-subscribe made just after a restart hung in 12 of 19 drops: the call stayed open with no event and no error, the session manager said `open`, and nothing moved until I aborted the session.
  - **With `pingIntervalMs: 3000, pingTimeoutMs: 2000`**, there was no hang in 23 drops.
  - **Where it sits** (strace of the client pod's netshim, and both programs' sockets during a hang):
    - netshim accepted the client's connection and connected the relay's `import-api.sock`, which succeeded; then it made no further call until the client gave up 47 s later. There was no `shutdown` toward the client, which it does when the relay's side ends, and no close.
    - Its socket to the relay showed no peer.
    - The relay held no socket for it, and its listener's backlog was empty.
    - The stand-in held no connection from it.

    So netshim never learned that its upstream had gone, and the client was never told. Every other drop in the same runs went the usual way (SIGPIPE, `shutdown`, close, and `Canceled` at the client).
  - I didn't find the cause in the spike's netshim or relay. It is in the import path, not in Connect, and grpc-js without keepalive would hang the same way.
  - The first watchdog run that never recovered (3) is most likely the same thing. Its final `WhoAmI` returned `Canceled` rather than timing out, but that run predates the per-attempt logging. Six later runs of that shape, with every attempt logged, each recovered on the third attempt.
  - So the driver should set Connect's ping, and Pamir's own netshim and relay should be tested for a pod-side connection left open when its upstream goes.

## 2. A frozen stand-in, pings, and the idle connection

**connect-node 2.3.0's defaults** (from `http2-session-manager.js`):
- `pingIntervalMs = Infinity`;
- `pingTimeoutMs = 15000`;
- `pingIdleConnection = false`;
- `idleConnectionTimeoutMs = 900000` (15 min).

Pings go only while a call is open, unless `pingIdleConnection` is set. The idle timer runs only while no call is open.

| | result |
|---|---|
| default options, stand-in SIGSTOPped with a watch open | no error, still waiting 45 s later (would wait forever) |
| `pingIntervalMs 10000, pingTimeoutMs 5000`, stand-in frozen 5 s in | `Unavailable: PING timed out` 15.1 s after the watch opened (first ping at 10 s, its 5 s timeout) |
| `idleConnectionTimeoutMs 3000`, a watch open 10 s | stayed open: the idle timer doesn't run while a call is open |
| `idleConnectionTimeoutMs 3000`, a unary call, then 6 s with nothing open | the next call dialled a new connection (stand-in conn 6 → 7) |
| default idle timeout, 6 s with nothing open | the same connection reused |

So by default nothing sends anything on an idle watch, and nothing closes it. Setting `pingIntervalMs` makes the client ping every interval while a call is open, and fail the calls if a ping goes unanswered for `pingTimeoutMs`. With the plan's watchdog, a hung pamird is killed within 10 s and its connections close with it. The client still needs a ping, for a peer that vanishes without closing (a machine gone) and for the hang in 1, which the ping prevented entirely.

## 3. The frozen stand-in under a real watchdog

**Setup:** the stand-in runs in the spike-27 container (systemd 259) as a unit:
- `Type=notify`, `WatchdogSec=10`, `Restart=always`, `RestartSec=100ms`, `LimitMEMLOCK=infinity`;
- `READY=1` once listening, then `WATCHDOG=1` every `WATCHDOG_USEC/2` (5 s), either from a task on its tokio runtime (the serving loop) or from an OS thread of its own;
- it listens on an `api.sock` in a directory both containers mount, so the client pod's import reaches it through the spike node's relay.

`systemctl show`: `WatchdogSignal=6` (SIGABRT), `TimeoutAbortUSec=1min 30s`, `RestartUSec=100ms`.

| freeze | notify from | killed | client's watch ended | delivering again | runs |
|---|---|---|---|---|---|
| SIGSTOP, whole process | the loop | +8.4 to +8.9 s, `Killing process … with signal SIGABRT`, `code=killed, status=6/ABRT` 2–5 ms later | at the kill | **+8.8 to +9.3 s** | 6 of 7 (the 7th, see 1) |
| every runtime worker blocked (SIGUSR1: as many tasks as workers sleep without yielding) | the loop | +8.9 s | at the kill | +9.3 s | 1 |
| the same | **its own thread** | **never**: unit active 35 s later, notifies still arriving | never: the watch stayed open, silent; `WhoAmI` timed out | never | 1 |

- **What systemd does to a SIGSTOPped process at the watchdog:** it sends SIGABRT, and the stopped process was gone 2–5 ms later (`status=6/ABRT`). A stopped process doesn't act on SIGABRT until it is continued (checked by hand), so systemd continues it. The abort timeout (90 s) is never reached, and no core-dump handler is installed here (`core_pattern` is `core`). Restart follows after `RestartSec` plus about 0.15 s.
- The kill comes 10 s after the **last notify**, so 5–10 s after a freeze when notifying every 5 s. Here it was 8.4–8.9 s.
- **The notify must come from the serving loop's runtime.** A task on the same tokio runtime stops when every worker is blocked, so the hang is caught. A separate OS thread keeps notifying through it.

  One caveat for tonic's multi-threaded runtime: a hang that blocks only some workers leaves the notify task free to run on another, and it won't be caught. Catching that would take a per-worker check, or a notify that goes through the same path a request does.

## 4. What else differs with Connect

| | gVisor client | runc client |
|---|---|---|
| keystroke through exec, default windows | median 2.67 ms, p99 6.63 | 1.57 / 4.65 |
| 16 bytes through gRPC Echo, default windows | 1.99 / 5.57 | 1.05 / 4.98 |
| the same, 4 MiB windows | keystroke 2.55 / 7.83; Echo 2.16 / 8.94 | 1.51 / 3.68; 0.98 / 2.94 |
| Echo throughput, default windows: Connect / grpc-js (same session) | 32–35 / 27–30 MiB/s | 79–84 / 68 MiB/s |
| Echo throughput, 4 MiB windows: Connect / grpc-js | 45–54 / 46–53 MiB/s | 138–149 / 122–124 MiB/s |
| exec output (through `ctr`) | 13–17 MiB/s | 18–20 MiB/s |

- The latencies match spike 31's grpc-js figures (2.57 / 1.58 ms for a keystroke). Connect's throughput is as good or a little better.
- **How a Connect client sets its HTTP/2 window:**
  - The stream window goes through `nodeOptions: { settings: { initialWindowSize } }`, which Connect passes to `http2.connect`.
  - **The connection window has no option.** Node's `session.setLocalWindowSize()` must be called on the session, and Connect doesn't expose it. I wrapped `http2.connect` (the module object connect-node calls through) to call it on `connect`. The session's state then showed `localWindowSize: 4194304`.
  - A driver that wants large windows needs that wrap, or its own session manager.
  - The stand-in's windows were raised the same way as before (tonic's server options).
- **A cancelled exec:** `AbortController.abort()` on the call. The client's call ends `Canceled: This operation was aborted`. The stand-in saw the response stream dropped 9–92 ms later and killed the command, which exited 137 about 36 ms after that.
- **The listing and `readMaxBytes`:** Connect's default `readMaxBytes` is `0xffffffff` (4 GiB), **not** gRPC's 4 MB. A 6.5 MB listing of 1,000 pods and a 32.7 MB listing of 5,000 both arrived. With `readMaxBytes: 4194304` they were refused: `ResourceExhausted: message size 6508480 is larger than configured readMaxBytes 4194304`.
- **A streamed listing** (one pod to a message, ending with a version message), against one message with no limit. Runc client, one process per form; peak RSS from `VmHWM`, since gVisor's `/proc` has none.

  | | time | client peak RSS (60 MiB before the call) | stand-in's peak (`VmHWM`, its memory locked) |
  |---|---|---|---|
  | 1,000 pods, one message (6.5 MB) | 464 ms | 134 MiB | — |
  | 1,000 pods, streamed | 361 ms | 105 MiB | — |
  | 5,000 pods, one message (32.7 MB) | 1,653–1,845 ms | 339–379 MiB | **130 MB** |
  | 5,000 pods, streamed | 1,485–1,494 ms | 237 MiB | **11 MB** |

  Streaming is a little faster. It costs the client about a third less memory, and it costs the server almost nothing, against 130 MB for one 5,000-pod message. That matters now that the server's memory is locked.

## The amendment: watchdog at 10 s, mlockall, a frozen relay

**(a) mlockall under the units.**

| | user, capabilities | `LimitMEMLOCK` | `mlockall(MCL_CURRENT \| MCL_FUTURE)` | locked (`VmLck` = `VmRSS`) |
|---|---|---|---|---|
| relay | `prelay` (uid 54410), `CAP_SYS_RESOURCE` alone (CapEff `0000000001000000`), `NoNewPrivileges` | infinity | ok, no `CAP_IPC_LOCK` needed | idle **1.3 MB**; holding 3,000 connections **14.8 MB**; after they closed 1.5 MB |
| relay | the same | the container's default, 8 MiB | **ok** | idle 1.3 MB; **died at about 2,500 connections**: `memory allocation of 2432 bytes failed`, abort |
| stand-in | root | infinity | ok | idle **9.7 MB** (4 threads); 11 MB after listings; **peak 130 MB** during a 5,000-pod one-message listing, 11 MB streamed |

- `MCL_FUTURE` makes every later allocation count against the limit. A process under a finite limit doesn't fail at `mlockall`, but at whatever allocation crosses the limit, and the Rust allocator aborts there. So `LimitMEMLOCK=infinity` in the unit is required, not merely allowed. Install should check `/proc/<pid>/limits` once the program is up, and the program can log its own limit at start.
- The locked sizes are memory the kernel can't reclaim. The relay's growth per connection is about 4.5 KB of user memory; its pipes are kernel memory, which `mlockall` doesn't touch.
- The stand-in's peak during a large one-message reply is the case to design out, and the streamed listing does.

**(b) A frozen relay under its unit.**

**Setup:**
- The relay as above, with `WatchdogSec=10` and the notify from a task on its one thread.
- A pod already running holds its socket; a pod started 1 s into the freeze has its file written, and its first dial retries every 50 ms.
- Both "pods" are processes as uid 54411, dialling their pod directory's `egress.sock` with the stamp header, as netshim does, to an echo broker. They are not real pods, since the relay had to live in the systemd container; the relay's side is the same.

| freeze | killed (SIGABRT) | restarted, both pods' sockets taken | running pod answered again | pod started during the freeze: first answer |
|---|---|---|---|---|
| SIGSTOP | +8.106 s | +8.373 s (`took ns1/live`, `took ns1/new`) | +8.409 s | **+8.378 s** (7.3 s after it began dialling) |
| its loop's thread blocked (SIGUSR1) | +8.308 s | +8.577 s | +8.611 s | **+8.607 s** |

- **While frozen**, a running pod's dial is *accepted* by the kernel (the listening socket's backlog) and gets no answer; my dialler timed out each one after 1 s. Once the process is killed, dials are refused until the new relay binds again. A new pod's `egress.sock` doesn't exist until the restarted relay reads its file.
- The worst case is a freeze just after a notify: killed at 10 s, back about 10.3 s. That is well under the plan's 30 s for a pod's network.
- Carried connections end with the relay, as spike 15 found; the watchdog adds nothing there.

**(c) The notify's gaps over ten minutes** (both units notifying every 5 s from their loops, on this machine under its ordinary load, nothing of mine running but the idle check's two idle clients):

| unit | notifies in the window | gap min | median | p99 | max | over 5,050 ms |
|---|---|---|---|---|---|---|
| stand-in (tonic runtime task) | 122 | 4,998.1 ms | 4,999.9 | 5,000.9 | 5,001.0 | 0 |
| relay (task on its one thread) | 122 | 4,997.2 | 5,000.0 | 5,002.0 | 5,002.4 | 0 |
| every notify since the units started, my tests included (stand-in / relay) | 313 / 314 | | 4,999.9 / 4,999.9 | 5,000.9 / 5,002.0 | 5,001.3 / 5,003.4 | |

The gap is measured in the program, between one notify and the next. The machine's load average was 1.5–2.5 over the window, and the three kind test rigs were up throughout. No gap came within 4.9 s of the 10 s limit. With memory locked, the remaining risks are a machine stalled as a whole and the loop itself blocking, and the watchdog is meant to catch the second.

## Versions

- `@connectrpc/connect` and `@connectrpc/connect-node` 2.3.0, `@bufbuild/protobuf` and `protoc-gen-es` 2.17.0, `@grpc/grpc-js` 1.14.7
- Node 24.22.3 in the pods
- tonic 0.14
- systemd 259 (the spike-27 container, Ubuntu 26.04)
- gVisor release-20261116.0, runc 1.5.2, containerd 2.4.1
- kernel 7.0.0-34-generic

## Not run

- The watchdog cases with the gVisor client (the runc client only; part 1 shows the two behave alike).
- A partial hang of tonic's runtime (some workers blocked, not all).
- The stand-in's locked size with thousands of connections; I used large listings instead.
- A real pod waiting on the frozen relay: processes in the systemd container stood in for the pods. That relay unit had no socket unit, and its restart was timed with two pod files.
- A graceful shutdown of the stand-in (GOAWAY) under the Connect client.
- The root cause of the hang in the spike's netshim and relay import path.

## Scripts

**/home/ben/pamir-spikes/r31/:**
- ts/client-connect2.ts: every Connect mode, bundled to clientbin/client-connect2.js.
- c2.sh: runs it in a pod.
- restart2.sh, frozen2.sh, part4.sh, part4b.sh, idle-connect.sh.
- proto/pamir.proto, with `ListPodsStream` added.
- standin/: adds the streamed listing, sd_notify (`NOTIFY=loop|thread`), `MLOCK=1`, the SIGUSR1 hang and `GAPLOG`.

**/home/ben/pamir-spikes/r31b/:**
- units/r31b-api.service, units/r31b-relay.service, install.sh (new unit names and a new user `prelay`; spike 27's units, user and binaries in that container are untouched);
- point.sh;
- freeze.sh: the stand-in's freezes, run on the host;
- relayfreeze.sh, mlock.sh: inside the systemd container;
- window.sh: the quiet window.
- stress.sh: the repeated kills, with `PING` and `RECOVER`; the client's `stress` mode is in client-connect2.ts.

The relay's additions (sd_notify, `MLOCK`, the SIGUSR1 hang, `GAPLOG`) are in net-rs/src/bin/relay.rs. sockcheck has a new `ppdialloop` mode.

Outputs:
- r31/: restart2.txt, frozen2.txt, part4.txt, part4b.txt, idle-connect/;
- r31b/: freeze-stop*.txt, freeze-hang-*.txt, relayfreeze.txt, mlock.txt, mlock-api.txt, window.txt, gaps-api.log, gaps-relay.log, stress-noping-client.txt, stress-ping-client.txt, shim-strace.txt, hang-relay.txt, stop-abrt.txt.
