Spike results for request 3 — pooled pipes

What ran: the spike relay and netshim (Rust, tokio single thread) changed to pool pipes as the plan describes, behind a switch in the same binaries (POOL=1 pooled, POOL=0 a pipe each way for the connection's life), so both were measured in one session: no pipe while idle; borrow when bytes arrive, give back when empty; one spare kept; a pipe still holding bytes when its connection ends (error, cancel) is closed, not returned; netshim (DROP_SPARE=1) closes its spare when its last connection closes; PIPE_CAP=n stops reading from any further sender while n pipes are lent. Code: /home/ben/pamir-spikes/net-rs/src/lib.rs (`Lease`, `splice_pooled`); harness /home/ben/pamir-spikes/r3/. The relay ran as pamir-relay (CAP_SYS_ADMIN + CAP_NET_BIND_SERVICE); brokers and clients as uid 54411; everything pinned to cores 1-3 of the 3-CPU spike container; rigs idle. One relay carried five bench pods (bulk -> broker splice -> TCP sink; int -> broker splice -> TCP echo; ver -> verifying broker; hold -> broker holding without pipes; stall -> broker that never reads).

| | unpooled (POOL=0) | pooled | pooled, PIPE_CAP=50 |
|---|---|---|---|
| one stream, relay + broker -> sink, 2 GB ×3 | 1,916 / 2,236 / 1,948 MB/s | 2,010 / 2,194 / 2,050 MB/s | 1,795 / 1,901 / 1,810 MB/s |
| 300 concurrent connections, own seeded patterns up to 4 MB, every 3rd read slowly, every 5th closed half way | 240 verified byte for byte, 0 corrupt, 60 closed early, 0 errors | same | same |
| 1,000 idle connections: relay descriptors | 6,017 | 2,019 | 2,019 |
| … pipes | 2,000 | 1 (the spare) | 1 |
| … relay RSS (idle -> holding) | 772 -> 3,688 kB | 948 -> 3,864 kB | 892 -> 3,804 kB |
| … host kernel slab | +4,160 kB | +1,496 kB | +1,512 kB |
| 100 transfers stalled on a receiver that never reads: relay pipes in use | 200 | 100 | 50 (the other 50 senders not read from) |
| interactive: 16-byte round trips through relay + broker to an echo, 5 ms apart, idle (median / p90 / p99 / max, µs) | 464 / 619 / 1,292 / 3,301 | 439 / 597 / 1,198 / 2,274 | 483 / 654 / 1,537 / 2,298 |
| … beside one bulk flow saturating the relay (back-to-back 4 GB streams on the same relay) | 312 / 560 / 1,270 / 2,026 | 286 / 509 / 1,014 / 2,513 | 352 / 605 / 1,248 / 2,770 |
| … while the 100 stalled transfers hold their pipes | 436 / 661 / 1,740 / 2,423 | 436 / 1,349 / 4,093 / 4,850 | **stalled: no answer within 20 s** |

netshim under gVisor (runsc 20261005), PIPE_SZ 1 MiB, one stream app -> netshim -> relay -> broker -> sink: unpooled 726 / 743 MB/s, pooled 748 / 757 MB/s. Pipes netshim holds inside its sandbox (counted from /proc/1/fd in its container): idle 0 / 0; with 20 idle connections open **40 unpooled, 1 pooled**; after they closed 0 / 0 (pooled netshim dropped its spare). At 1 MiB a pipe, that is 40 MiB of the pod's memory against 1 MiB.

Findings:
- Pooling costs no throughput, through the relay or through netshim under gVisor, and showed no corruption with slow receivers, early closes and 300 concurrent connections (each receiver verified every byte against the sender's seeded stream).
- Per 1,000 idle connections the relay drops from 6 descriptors and 2 pipes a connection to 2 descriptors and none; kernel slab falls to about a third. RSS is the same (≈3 kB a connection, the relay's own state).
- A transfer stalled on a slow receiver holds one pipe, one direction, as the plan says (100 for 100, against 200 unpooled).
- The latency of a small interactive stream is not hurt by a saturating bulk flow on the same single-threaded relay (median ≈0.3 ms, p99 ≈1-1.3 ms either way: tokio's cooperative budget interleaves them).

**A decision the plan does not make: what happens at the pipe cap.** As written ("with that many holding bytes for slow receivers, the relay reads from no further sender until one empties"), reaching the cap stops *every* connection, not only senders with large transfers: with 50 stalled transfers holding the 50 pipes, an interactive stream through the same relay got no answer for 20 s (it waits for a pipe that slow receivers keep forever). So one pod's stalled transfers can stall every pod's connections, the manager's included. Options (not spiked):
- at the cap, carry a connection through a small user-space buffer instead of a pipe (HAProxy's behaviour: it splices only while a pipe is free and otherwise copies through its buffers), so nothing stops; the memory bound becomes cap × pipe + connections × buffer, and the connection caps bound the second;
- count pipes holding bytes per pod as well as in total, so a pod's slow receivers use only its share;
- both.
I assumed nothing here; the spike only shows the stall.

A second thing seen: a stalled transfer keeps its pipe after its sender has gone. When the senders were killed, the relay still held their pipes (200 unpooled, 101 pooled, 50 at the cap), because it is waiting to write into a receiver that never reads and never closes. Nothing in the plan closes such a connection; an idle or write timeout on a half-closed connection would.

Not run: pooling at the cap with the user-space fallback (not built); many relay threads (the spike relay is single-threaded); micro-VM vsock.
