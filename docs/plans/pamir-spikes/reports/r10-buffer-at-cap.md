Spike results for request 10 — the buffer at the relay's pipe cap, and the 60-second rule

What ran: the spike relay's pool changed (/home/ben/pamir-spikes/net-rs/src/lib.rs, `splice_pooled`, `Lease::try_take`, `writable_or_give_up`, `both`): when a chunk arrives and PIPE_CAP pipes are lent, that chunk is read into a 16 KiB buffer of the connection's own and written out from it, and the relay waits on no other connection's receiver; otherwise it borrows a pipe and splices as before. Idle rule: while a transfer waits for its receiver, if its sender has hung up (POLLRDHUP/POLLHUP) and the receiver takes nothing for IDLE_CLOSE seconds (60 by default, 5 here), the connection is closed and a pipe still holding bytes closed with it. Request 3's harness (/home/ben/pamir-spikes/r10/run.sh): relay as pamir-relay, brokers and clients as uid 54411, cores 1-3; bulk, interactive, verifying, holding and never-reading brokers behind one relay.

| | result |
|---|---|
| cap 50, 50 transfers stuck behind receivers that never read: 16-byte round trips (median / p90 / p99 / max, µs) | **got through**: 479 / 734 / 1,837 / 3,681 (idle beforehand: 425 / 610 / 1,166 / 4,116). In request 3 the same run stalled (no answer in 20 s). |
| cap 50, 250 stuck (200 past the cap): round trips | 472 / 648 / 1,730 / 2,784 |
| one bulk stream through a pipe (2 GB ×3) | 1,732 / 1,894 / 1,915 MB/s |
| one bulk stream with every chunk through the buffer (cap 0) | 967 / 985 / 1,003 MB/s, about half |
| 300 concurrent connections, own patterns up to 4 MB, every 3rd read slowly, every 5th closed half way: cap 0 (all buffered), cap 5 (most buffered), cap 50 | each: 240 verified byte for byte, 0 corrupt, 60 closed early, 0 errors |
| relay memory, 250 transfers stalled, cap 50 | RSS 1,028 -> 5,688 kB: +4.66 MB for 200 buffered transfers, **≈23 KB each** (the 16 KiB buffer, its allocation and the connection's own ≈3 kB); pipes in use stayed at 50 |

**Pipe or buffer per transfer:** the spike decides per chunk, not per transfer. A chunk that took a pipe stays in it until that pipe is empty (it never moves to a buffer mid-pipe); a chunk that arrives at the cap goes through the buffer, and the connection's next chunk takes a pipe if one is free. So a long transfer can alternate between pipe and buffer between chunks, in both directions of that change; byte order held in every run above (the verifier checks every byte in order). If the plan means "a transfer that started in a pipe keeps a pipe to its end", that needs a pipe reserved per transfer, which is what pooling tries not to do; per chunk is simpler and showed no harm.

**The 60-second rule (shortened to 5 s):**
- the 50 stalled transfers' senders were killed; 5 s later the relay had closed those connections and every pipe was back (relay pipes 0, descriptors down to 117);
- 50 connections with both ends open and nothing moving, held through the same window: all still open afterwards (client still holding 50; relay holding their 100 sockets).

One correction found on the way (also in the request 9 report): closing a whole connection on an error in either direction lost replies still in flight when the far end closed without reading everything. Only the idle give-up should close the connection at once; any other error ends its own direction.

Not run: a cap reached by many simultaneously active bulk flows rather than stalled ones (the buffer then halves those flows' throughput, as the cap-0 row shows); the buffer under gVisor's netshim (netshim has no cap).
