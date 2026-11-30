Spike 45 results: netshim's control connection with no retry timer

**Yes. Under both A and B a restarted relay has every pod's control connection back in milliseconds, with no timer in netshim. No ordering of the two starts left a pod without one: 10,000 trials of host processes (4,000 with the gap swept through zero), 800 race trials in real pods, and 200 restarts of netshim alone. I would build B.**

1. **Recovery.**
   - **Today:** recovery is set by netshim's backoff: about 0.95 s after a 2 s outage, 4.65 s after 6.5 s and 2.15 s after 9 s, whatever the runtime or the number of pods.
   - **A and B:** every control connection is up 1–10 ms after the relay's start with 5 pods and 58–115 ms with 500.
   - **The importer's files:** under A and B each importer's whole directory first goes and comes back: 0.3 s under runc and 0.6–1.0 s under gVisor with 500 pods. The importer's control connection comes up before the targets have reported, so it is sent an empty list. Today's retry does the same, more slowly.
   - **A fix, tried:** the relay holds importers' lists until the netshims it dialed at its start have reported (500 ms at most). Then no file went, and a connection through the importer was answered 62–94 ms after the start.
2. **No gap.** A control connection every time, under A and under B:
   - in 1,000 trials with the relay first and 1,000 with netshim first;
   - in 2,000 for each mode with the gap between the two starts swept through zero (344 of A's and 400 of B's within 1 ms);
   - in 800 real-pod trials under gVisor and runc;
   - in 100 netshim restarts alone under runc, for each of A and B;
   - with the relay killed every 1.5 s while 40 pods started.

   The test sees the window: with each end's order deliberately broken by 3 ms, A missed 158 of 500 and B 110 of 500. Under A both dials got through in 12 of 2,000 swept trials, and netshim keeping the newer connection settled it.
3. **No timer.** With no relay for ten minutes, today's netshim made 949 system calls (a dial every 5 s). The A and B netshims made none: each sat in one `epoll_pwait` with no timeout from its start.
   - The claim needs a correction: netshim keeps **two** timers besides the retry, and the 60 s one is armed more often than said (section 3).
4. **A netshim that does not answer** holds nothing up.
   - **The relay's start:** 34–82 ms for 503 pods, as without one.
   - **The other 500 pods:** back in 65–111 ms.
   - **A dial into a full backlog:** refused at once.
   - **A dial into a hung pod or one that never accepts:** sits in its backlog. The relay counts it as connected, and a hung pod takes it when it resumes.
   - **Under A and B nothing redials a refused dial** until either end starts again.
5. **The relay's start, 1,000 pods.**
   - **Today:** 56–63 ms, as spike 15 had.
   - **A:** 58–84 ms.
   - **B:** 39–58 ms, binding one socket a pod fewer.
   - **Status files:** add 20–30 ms.
   - **Every control connection up:** in 99–139 ms (A) and 75–154 ms (B).
6. **A flood.** Each variant gives a pod a way to keep the relay busy.
   - **B:** renames in its socket directory, which B's watch reports.
   - **A, and today's design:** connections to its `control.sock`, each sent the pod's lists.

   | | B, renames | A, connects to `control.sock` |
   |---|---|---|
   | **From a gVisor pod** | 37,700 a second, the relay 90% busy, round trips' median unmoved (556 µs against 496), 99th percentile 3.3 ms | only 2,100 a second, the relay 19% busy, round trips untouched |
   | **At host speed** (a host process; what a runc pod can do) | 242,000 a second, the relay 98% busy, median 596 µs | 47,500 a second, the whole thread, median tenfold, 4.7 ms |

   - Neither variant is immune.
   - B's flood never moved the round trips' median. It can be bounded by watching a pod's directory only while the pod has no control connection (not built).
   - **The queue's overflow** cost one wake, and the pod files' own watch lost nothing.
7. **The status file costs nothing a start can see, and I would build it under B.**
   - **Time to the workload's first instruction:** the same with it as with the socket watch: 209–217 ms median under gVisor and 158–162 ms under runc, 100 starts each way. The relay's acknowledgement is seen 0.2–0.34 ms after the pod's file is renamed.
   - **netshim's readiness through the relay** (B) reached pamird as fast as its own `ingress.sock` did.
   - **Failure and restart:**
     - a failed apply failed the start with the relay's reason in 0.3 s;
     - a relay back after 1, 5 or 20 s let the start through about 0.15 s later;
     - a relay killed mid-start (after "applied", before "netshim ready") and back 2 s later let it through 0.1 s after, 10 of 10;
     - after 35 s the start failed at its 30 s;
     - an earlier start's status file was never taken.
   - **The socket watch's own flaw:** it took an earlier start's `egress.sock` with the relay down, and that pod's first dial failed.

Build B because:
- it has one dial and no tie between two;
- it has one bound socket a pod fewer;
- netshim's code loses its dial entirely;
- with the status file, netshim's readiness reaches pamird through the relay, so pamird watches nothing a pod can write.

Its costs:
- a watch for each pod's directory;
- a pod that can make the relay's watch fire: from a gVisor pod this flood is harder on the relay than A's `control.sock` flood, and from a runc pod gentler (section 6).

## What ran

- **The relay and netshim:** net-rs's, with a switch `CTRL=retry|a|b` (retry is today's).
  - **netshim:** one task owns the control state. It holds one connection at a time; a newer one, from either end, replaces it. It sends its whole bound set (`bound_all`) first on each connection.
  - **Under A,** netshim renames `ingress.sock` into place, then dials `control.sock` once. The relay binds `control.sock`, then dials `ingress.sock` once with a header saying "control".
  - **Under B,** only the relay dials. Before it looks for `ingress.sock` it adds a watch on the pod's socket directory, for `ingress.sock` moved into place; a watch event triggers the same dial. The watches share one inotify instance of their own, apart from the pod files' watch.
  - **Neither side retries.** A connection from the relay arrives through netshim's `ingress.sock` handler.
- **The rig:** spike 19's.
  - **The importer** is `server-1`, importing every `stream`.
  - **The real targets** are `ws-1..5`, each an app serving `/run/pod/stream.sock` and a netshim reporting it bound. netshim runs in a loop that starts it again 0.2 s after it dies.
  - **For 500 pods,** 495 stand-in pods are played by one host process running netshim's own control code (`--sim`), in the same mode.
  - **Relay and pods:** the relay runs as `pamir-relay` on CPUs 1–3, reading only the files events name. Pods are under gVisor 20261123.2 (systrap) and runc 1.5.2.
  - **Host processes:** host-process netshims and stand-ins run as a scratch uid in network namespaces of their own.
  - **The node program:** the node spike, extended for the status file (its own section).

## 1. Recovery

The relay stopped, 2, 6.5 or 9 s, started again. Three trials of each, timed from the relay's start line:
- **control:** every pod's control connection up;
- **files:** the importer's directory whole again, from its watch's events;
- **dial:** a connection every 10 ms to `ws-3` through the importer's file, first answered.

| | 5 pods: control / dial | 500 pods: control / dial | 500 pods: importer's files whole again |
|---|---|---|---|
| today, gVisor, 2 s / 6.5 s / 9 s | 944–961 / 4,667–4,670 / 2,145–2,160 ms | 961–980 / 4,651–4,668 / 2,148–2,175 ms | 1.5–1.6 / 5.1–5.3 / 2.5–2.7 s |
| today, runc | 945–958 / 4,634–4,646 / 2,134–2,161 ms | 958–973 / 4,651–4,671 / 2,154–2,172 ms | 1.2 / 4.8–4.9 / 2.3–2.4 s |
| A, gVisor | 1–10 ms / dial 7–44 ms | 58–91 ms / dial 67–462 ms | 0.57–0.83 s (all 500 went) |
| A, runc | 1–3 ms / dial 1–10 ms | 66–86 ms / dial 70–97 ms | 0.28–0.31 s (all 500 went) |
| B, gVisor | 2–5 ms / dial 1–36 ms | 68–115 ms / dial 66–336 ms | 0.68–0.99 s (all 500 went) |
| B, runc | 1–3 ms / dial 4–13 ms | 67–93 ms / dial 55–80 ms | 0.27–0.31 s (all 500 went) |
| A or B with the relay's settle, 500 pods, 2 s | | 67–94 ms / dial 62–94 ms | none went |

**Today's times are its schedule.** Every netshim drops at the same instant, and its sleeps (0.2 s doubling, at most 5 s) put its tries at 0.2, 0.6, 1.4, 3.0, 6.2, 11.2, 16.2 s… after the drop. A relay back at 2 s waits for the 3.0 s try, at 6.5 s for 11.2 s, at 9 s for 11.2 s. The worst case is an outage ending just after a try: 5 s.

**The importer's dip.**
- **The cause:** the relay forgets what each netshim reported when it restarts, and sends an importer its whole list as soon as the importer's control connection is up.
- **Under A and B:** every connection comes up within milliseconds of the others, so the importer usually connects before the targets have reported. It is sent an empty list, removes every file, and binds them again as reports arrive.
- **The cost:** 500 binds and renames in the importer's sandbox: 0.3 s under runc, 0.6–1.0 s under gVisor. A connection to one of them is refused meanwhile, which is the 208–462 ms dials above.
- **Today:** some files go too (223–500 of 500), since importers and targets reconnect at the same tries.
- **The settle:** the relay holds importers' lists until each netshim it dialed at its start has reported or failed, 500 ms at most (`SETTLE=1`), then sends each its whole list. Then no file went in 12 trials.

## 2. No gap in either order

**Host processes:** a relay and one netshim, killed with `SIGKILL` and started again each trial. Stale sockets are left as a kill leaves them, unless marked "fresh".
- **Pass:** within 1 s, netshim logs the relay's per-trial marker, sent on the control connection, and the relay logs netshim's report on it. That is both directions of one connection made for that trial.
- **"Swept":** netshim starts first and the relay a set delay later (a read that times out, so no process is started between). The delay is stepped 0.1 ms from 0 to 4 ms, putting the measured gap between netshim's `ingress.sock` going into place and the relay's start on both sides of zero.

| | A | B |
|---|---|---|
| the relay up, then netshim | 1,000 / 1,000 | 1,000 / 1,000 |
| netshim up, then the relay | 1,000 / 1,000 | 1,000 / 1,000 |
| launched together, offsets −20 to +1 ms | 1,000 / 1,000 | 1,000 / 1,000 |
| swept across zero | 1,000 / 1,000 (165 within 1 ms) | 1,000 / 1,000 (199 within 1 ms) |
| swept, no `ingress.sock` left from before (a pod's first start) | 1,000 / 1,000 (179 within 1 ms) | 1,000 / 1,000 (201 within 1 ms) |
| both ends' dials through | 12 of the 2,000 swept | none (one dialer) |
| **negative control**, swept: A's netshim dials before `ingress.sock` is in place; B's relay looks before adding its watch; 3 ms apart | **342 / 500** | **390 / 500** (fresh) |

- **Both dials through (A):** this happens when the relay takes the pod between netshim's rename and netshim's dial. netshim keeps the newer connection and closes the older, the relay drops the closed one, and one is left.
- **B's negative control** missed nothing until the stale `ingress.sock` of the killed netshim was removed before each trial. That stale file made the relay's early look succeed, and its dial, run after the 3 ms, found the new netshim. A first start has no such file.

**Real pods:** each trial kills netshim inside `ws-1` and restarts the relay after a swept delay. Pass: netshim's log has the trial's marker after its new start, and the relay logs its report, within 2 s.

| | gVisor A | gVisor B | runc A | runc B |
|---|---|---|---|---|
| delays 0–0.6 s | 100 / 100 | 100 / 100 | 100 / 100 | 100 / 100 |
| delays around the zero gap (0.22–0.28 s gVisor, 0.17–0.23 s runc) | 100 / 100 (14 within 5 ms) | 100 / 100 (12) | 100 / 100 (21) | 100 / 100 (12) |

**A netshim killed alone under runc**, the relay up, 100 times each. Timed from its `ingress.sock` in place to its control connection:
- today, 100/100: 148 µs median, 271 µs max;
- A, 100/100: 160 µs median, 390 µs max;
- B, 100/100: 323 µs median, 3.1 ms max (the relay's watch, then its dial).

**The relay killed every 1.5 s while 40 pods start** (`SIGKILL`, started again at once, as `r31b/stress.sh` does for pamird). The importer ran first; then 40 targets started one after another in 12–14 s, while the relay was killed 7–8 times. One second after the last restart, every pod had its control connection with the last relay, the importer had all 40 files, and a connection to the last pod was answered. This held under gVisor and runc, under today's retry, A and B. With 20 pods and a kill every 2.5 s, the same.

## 3. No timer left in netshim

Three real netshims as host processes, traced from their first instruction, with no relay for 600 s:

| | system calls in 600 s, start-up left out | what |
|---|---|---|
| today | 949 | 119 dials (`socket`, `connect`, `close`, `write`), one every 5 s, and 473 `epoll_pwait`s with timeouts |
| A | 0 | blocked in one `epoll_pwait(..., -1)` from start-up |
| B | 0 | the same |

**Every timer netshim has.**
1. **The redial sleep:** today's mode only, armed while it holds no control connection.
2. **The header read on `ingress.sock`, 15 s:** armed for each connection the relay makes into the pod, until its header is read. The relay writes the header with the connect, so it normally lasts microseconds. A connection that sends nothing holds it 15 s, then is closed. Under A and B the relay's control connection passes through it too.
3. **The transfer give-up:** `writable_or_give_up` in net-rs's copy. A 1 s timeout is armed **whenever a carried connection's write would block** (its receiver is not taking bytes), and armed again each second until it takes them. Seconds count towards the 60 s give-up only while the sender has closed.

So the 60 s is not armed only once a sender has closed: a 1 s tick runs on every stalled transfer. It could wait on the sender's hang-up and the receiver's readiness together instead, with one 60 s timer started at the hang-up. The header timer stays: it is what closes a connection that never says who it is for.

## 4. A netshim that does not answer

Part 1's 5 real pods and 495 stand-ins, plus:
- `ws-2`'s netshim container paused (`ctr task pause`; under gVisor that pauses the sandbox);
- `never-1`: an `ingress.sock` listening and never accepting (backlog 16);
- `never-2`: the same with its backlog of one already full.

The relay was stopped for 2 s and started again, 3 trials for each runtime and mode.

| | first wake (503 pods) | the 500 answering: control up | `never-2` | `ws-2`, `never-1` |
|---|---|---|---|---|
| today, gVisor / runc | 39–63 / 45–60 ms | 938–977 ms | (no dial) | (no dial) |
| A, gVisor / runc | 49–70 / 48–82 ms | 68–111 ms | dial refused at once (`EAGAIN`) | dial queued in the backlog, counted as connected |
| B, gVisor / runc | 34–53 / 38–61 ms | 65–93 ms | the same | the same |
| B with the settle, gVisor | 51–71 ms | 87–120 ms, no importer file went | the same | the same |

- The relay's thread doesn't wait on any of them: the dials run on tasks of their own, and a Unix connect doesn't block.
- When `ws-2` resumed, netshim accepted the relay's queued connection and reported at once ("control up via ingress"), with nothing redialed.
- **What does not come back on its own:** a pod whose dial was refused. Its netshim gets a control connection only when it starts again (A dials; B renames `ingress.sock`) or the relay does. The same holds for a control connection that drops with both ends alive, which nothing in these runs caused.
- netshim could close that gap without a timer: when its connection drops, it dials once (A) or renames a fresh `ingress.sock` into place (B), which the relay's watch turns into a dial. Not built.

## 5. What the relay's start costs

1,000 pod files, the relay started three times in each way. Its first wake reads every file and takes each pod: binding its sockets, adding its watch under B, writing its status file. Also timed: until every control connection is up, with the stand-in netshims up.

| | first wake, no status files | with status files | every control connection up |
|---|---|---|---|
| today (`egress.sock` and `control.sock` bound) | 56–63 ms; 68–77 with no netshims | 77–114 ms | 180–214 ms (netshims redialing on their schedule; once 3.25 s, mid-backoff) |
| A (the same, and a dial) | 58–65 ms; 60–84 | 83–105 ms | 99–139 ms |
| B (`egress.sock` and a watch) | 39–58 ms; 39–57 | 59–94 ms | 75–154 ms |

- Spike 15's 50–65 ms is today's row.
- B saves about 15–20 ms per 1,000 pods by binding no `control.sock`.
- A status file costs about 25 µs a pod (a write and a rename).
- The dials run after the wake, on their own tasks.
- The host was shared with three test rigs (load 3.5–4), which spreads every figure.

## 6. B: a pod that floods its directory

Under B the relay watches each pod's socket directory, which the pod writes. Five floods, 10 s each, beside 495 stand-ins, with the relay on CPUs 1–3. Round trips are spike 13's: 16 bytes, 5 ms apart, through the relay and a broker splicing to a TCP echo. The host floods ran pinned to CPU 5.

| flood | rate | relay's CPU | round trips: median / 99th / max |
|---|---|---|---|
| none | | | 496–540 µs / 1.2–1.4 ms / 2.0–4.3 ms |
| B: a host process, unrelated names | 242,000 renames/s | 98% (132,000 wakes) | 596 µs / 3.4 ms / 3.9 ms |
| B: a host process, a new socket renamed onto `ingress.sock` each time | 32,800/s | 98% (94,000 dials, one per wake) | 600 µs / 3.8 ms / 5.6 ms |
| B: a shell loop of `mv` in a gVisor pod | 87/s | 3.6% | 455 µs / 1.8 ms / 2.3 ms |
| B: a compiled loop in a gVisor pod | 37,700/s | 90% (117,000 wakes) | 556 µs / 3.3 ms / 5.6 ms |
| A: a host process connecting to its `control.sock` and closing | 47,500/s, every one accepted | 100% | **4.7 ms / 8.2 ms / 15 ms** |
| A: a compiled loop in a gVisor pod connecting to its `control.sock` | 2,100/s | 19% | 410 µs / 1.3 ms / 2.0 ms |

- **The host-process floods** stand for what a runc pod can do: its calls are the host kernel's.
- **Inside gVisor:** a connect costs far more than a rename, so a gVisor pod floods B harder than it floods A.
- **Today's control socket:** it takes connections the same way A's does. Its flood was not run separately.

- **B's flood:** the relay is one thread and an inotify event costs it little, so round trips kept their median. The wakes take the CPU that other pods' work would need.
- **The control socket's flood:** at host speed it is worse, because each accepted connection starts tasks and is sent the pod's lists. It exists today and under A, and not under B.
- **The ingress flood:** dials coalesce to one per pod per wake, so a flood of renames onto `ingress.sock` costs about what a flood of other names does.
- **The overflow:** with the relay stopped through 100,000 renames, its next wake read the overflow (16,385 events), looked at every pod with no control connection (one) and dialed it. A pod file written meanwhile was taken in the pod files' own wake, since their watch is a separate inotify instance and did not overflow.
- **Not built, two ways to bound B's flood:**
  - watch a pod's directory only while it has no control connection, re-adding the watch (and looking) when one drops; a pod's own netshim then can't wake the relay while it is connected;
  - or drop a pod's watch for a while once it passes a rate.

## The status file

The relay writes one file per pod in a directory of its own, `/run/pamir/relay-status/<ns>-<id>`, written under another name and renamed:
- **What it holds:** the start's token, copied from the pod's file; "applied", or "failed" with why; and under B, "netshim ready" once its watch has seen `ingress.sock` and its dial is through.
- **"Applied":** written once the pod's sockets are bound, its imports set up and its FIFOs held.
- **"Failed":** written when any of those fails.
- **When it is written and removed:** written again for every pod at each relay start, and removed with the pod's file.

The node spike's start (spike 28's fastest order, `START=early`) puts a fresh token in each pod file it writes. Gated at the same two points in each arm:
- **netshim's task:** starts once the relay has acknowledged the file;
- **the callers' tasks:** start once netshim is ready.

| arm | the relay's acknowledgement | netshim's readiness |
|---|---|---|
| socket (spike 28) | `egress.sock` in the pod's directory | `ingress.sock` in the pod's directory |
| status | the status file, this token, "applied" | `ingress.sock` |
| status-b | the status file | "netshim ready" in the status file |

Each start waits with one inotify watch on the status directory (pamird would hold one for all pods). It reads only on an event naming the file it computes itself, and fails at 30 s. One relay under B served all three arms, since the mode changes only the control connection, which only status-b waits on.

**1 and 2. A start's time.** 100 starts each way, the arms' order rotated each round:

| | first instruction, median / 90th | acknowledgement seen after the rename: median / 90th / max | netshim ready, median | first dial |
|---|---|---|---|---|
| gVisor, socket | 217 / 246 ms | 0.28 / 0.61 / 5.7 ms | 167 ms | 100 / 100 |
| gVisor, status | 211 / 243 ms | 0.34 / 0.49 / 2.1 ms | 165 ms | 100 / 100 |
| gVisor, status-b | 209 / 248 ms | 0.34 / 0.67 / 4.4 ms | 165 ms | 100 / 100 |
| runc, socket | 158 / 175 ms | 0.21 / 0.32 / 0.7 ms | 111 ms | 100 / 100 |
| runc, status | 159 / 182 ms | 0.34 / 0.53 / 1.6 ms | 112 ms | 100 / 100 |
| runc, status-b | 162 / 183 ms | 0.32 / 0.49 / 1.5 ms | 111 ms | 100 / 100 |

The acknowledgement is a tenth of a millisecond slower than the socket's (a second file and a read) and lands long before netshim's task exists, so the start doesn't see it. netshim's readiness through the relay (the relay's watch, its dial, its write, pamird's read) arrived as fast as the `ingress.sock` event itself.

These starts ran with netshim behind a shell (`CTRL=b exec pamir-shim`) on a busy host, so they are 10–20 ms slower than spike 28's.

**3. Failure and restart:**

| case | gVisor | runc |
|---|---|---|
| the pod's file names a socket directory that is not there | the start failed in 0.3 s: "the relay could not apply the pod's file: bind …/no-such-dir/egress.sock: No such file or directory" | the same |
| the relay down when the file is written, back after 1 s | through: first instruction at 1.16 s | 1.01 s |
| back after 5 s | 5.17 s | 5.01 s |
| back after 20 s | 20.13 s | 20.01 s |
| back after 35 s | failed at 30 s: "no status from the relay in 30 s" | the same |
| status-b: the relay killed mid-start, "applied" written, "netshim ready" not yet, back 2 s later (5 starts each) | through, first instruction at 2.13–2.18 s | 2.08–2.12 s |
| an earlier start's status file ("applied", "netshim ready", another token) in place, the relay back after 3 s (status-b) | waited; through at 3.15 s | 3.01 s |
| **the socket watch**, an earlier start's `egress.sock` in place, the relay down for 3 s | **taken at once (0.8 ms)**, netshim started; the first dial **failed** | the same (0.3 ms) |

The socket watch can't tell an earlier start's socket from this one's, so pamird must clear the directory before every start. The token makes that unnecessary.

**4. pamird's read:**
- **How it opens:** with `openat2` beneath the directory's descriptor (`RESOLVE_BENEATH`, no symlink, no magic link, no mount crossed), `O_NOFOLLOW | O_NONBLOCK`.
- **What it reads:** only a regular file of one link and at most 4 KiB.
- **The name:** computed by pamird, with no `/` and no leading dot.
- **What the relay planted, read as root:**
  - the good file was read;
  - a link to `/etc/shadow`: refused (`ELOOP`);
  - a FIFO with no writer: refused at once, not a regular file;
  - 1 MiB: refused, over 4096 bytes;
  - a directory: refused;
  - a second hard link: refused, 2 links;
  - a socket: refused (`ENXIO`);
  - `sub/x`, `up/etc/shadow`, `../…`, `.hidden`: refused by the name.

  Every refusal came back as fast as a good read (the 10–18 ms is the test's process start).

**Under A, under B, or not at all: build it, under B.**
- **Under B:** the relay already knows when netshim is ready, so pamird watches one directory, which only the relay writes, and nothing a pod can write. Today it watches each pod's socket directory, which the pod writes.
- **Under A:** it still replaces the `egress.sock` watch, closes the earlier-socket hole and carries the relay's reason for a failure. But pamird must still watch `ingress.sock` in the pod's directory.
- **The cost:** a write and a rename per pod at each relay start (about 25 µs, 20–30 ms per 1,000), and nothing a start can see.

## Versions

- the relay and netshim: net-rs at this spike, `CTRL=retry|a|b`
- gVisor release-20261123.2 (systrap), runc 1.5.2, containerd 2.4.1
- kernel 7.0.0-34-generic, 8 CPUs, shared with three test rigs

## Not run

- netshim's redial-on-drop under A and B (section 4); the relay's settle with real importers of many names.
- Either way of bounding B's flood (section 6).
- **Under neither runtime, as host processes only:**
  - part 3's ten-minute traces;
  - the 1,000-trial and swept races (the real-pod races, 800 trials, ran under both);
  - the host-speed floods.
- **What part 3's netshims never did:** they never had a relay, and so never lost one. That an A or B netshim whose connection drops arms nothing rests on its code: the control task then waits only on the next connection.
- A real netshim's control code under gVisor at 500 pods: the 495 stand-ins were host processes.
- Today's `control.sock` flood on its own (it takes connections as A's does).
- Several relays' worth of pods (more than 1,000), or a relay of several threads.
- Today's netshim with a relay that dials too (a hybrid).

## Scripts

`r45/`:
- `lib45.sh`: the relay, pods and stand-ins.
- Part 1: `rec.sh` and `rec.py`, run by `part1.sh` and `part1s.sh`.
- Part 2: `race.sh` and `race.py`, run by `part2*.sh`; `racepod.sh`; `killone.sh`; `storm.sh`.
- Part 3: `idle.sh` and `idle.py`.
- Part 4: `hang.sh`.
- Part 5: `cost.sh`.
- Part 6: `flood.sh` and `flood2.sh`; `loops/loops.rs` is the compiled rename and connect loop.
- The status file: `st-lib.sh`, `st1.sh`, `st3.sh`, `st4.sh` and `st5.sh` (the relay killed mid-start, and A's flood from inside a gVisor pod).

The changed relay and netshim are in `net-rs` (`CTRL`, `ORDER`, `RACE_DELAY_US`, `SETTLE`, `STATUS`, `--sim`). The node spike's status wait is in `node-rs` (`ACK=socket|status|status-b`, `read-status`).
