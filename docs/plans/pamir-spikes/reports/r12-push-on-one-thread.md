Spike results for request 12 — a push on the node program's one thread

What ran: a node-program stand-in in Rust (/home/ben/pamir-spikes/node-rs/src/bin/nodeapi.rs) serving a small API call on a unix socket: each request answered with a pod listing (containerd ListContainers + ListTasks over its gRPC API, as Pamir's list would). With PUSH set it also streams a 2 GB file into containerd's content store under a lease, 1 MiB at a time (Write/Commit, containerd checking the digest), as the registry would stream a pushed blob. THREADS=1: everything on one tokio current-thread runtime; THREADS=2: the push on a second thread with a runtime of its own. A client sends a request every 5 ms, 1,600 requests, timing each round trip. Node program pinned to core 1, client to core 2, containerd unpinned (3-CPU spike container, rigs idle). Script: /home/ben/pamir-spikes/r12/run.sh.

| | listing round trip: median / p90 / p99 / max | push |
|---|---|---|
| nothing streaming | 1.21 / 2.52 / 5.23 / 87.3 ms (one outlier) | none |
| push on the same, only thread | 1.32 / **11.06 / 24.16** / 35.1 ms | 2 GB in 11.8 s |
| push on a second thread | 1.20 / 3.75 / 8.21 / 14.6 ms | 2 GB in 12.1 s |

- On one thread the median barely moves, but one listing in ten waits 11 ms and one in a hundred 24 ms: the thread is busy copying 1 MiB chunks into gRPC messages between requests. With the push on its own thread, p90 and p99 fall to about a third of that, and the push itself is no slower.
- The remaining tail on two threads (p99 8 ms against 5 ms idle) is shared CPU and containerd, which does the hashing and the disk writes in both cases.
- So the registry belongs on a thread of its own if the API's tail latency matters during pushes (a 2 GB push holds the one thread for 12 s). Several concurrent pushes on one thread would make it proportionally worse; not measured.

Not run: concurrent pushes; pushes arriving over HTTP (here the bytes come from a local file, so the HTTP parsing a real registry does is not counted, which would add to the one-thread case).
