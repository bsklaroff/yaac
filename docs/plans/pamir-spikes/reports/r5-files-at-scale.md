Spike results for request 5 — the relay's files at scale

What ran: the spike relay with two ways to react to its directory watch: READ=all (read every pod file on any wake, as the plan writes it) and READ=named (read only the files the inotify events name; every file at start and on IN_Q_OVERFLOW). Each wake is timed in three parts: reading files, applying (the pods map, and binding or dropping the sockets of pods whose files changed), and pushing deltas to importers. 100, 500 and 1,000 target pod files plus one importer (a real gVisor pod, as in request 4); 20 pods added one at a time 0.4 s apart, then removed; relay as pamir-relay pinned to cores 1-3. Script: /home/ben/pamir-spikes/r5/run.sh.

Per wake while pods start and stop (mean of 40 wakes, µs; this is how long the relay's one thread is away from carrying connections for each pod start or stop):

| pod files | READ=all: read / apply / push / **total** | READ=named: read / apply / push / **total** |
|---|---|---|
| 100 | 1,603 / 477 / 197 / **2,279** | 27 / 83 / 56 / **169** |
| 500 | 7,350 / 2,419 / 925 / **10,696** | 27 / 162 / 191 / **382** |
| 1,000 | 14,217 / 4,876 / 1,825 / **20,921** | 23 / 236 / 341 / **602** |

Pod file to the importer's socket file (median / max, ms): 100: 9.6 / 12.8 (all) vs 6.7 / 9.2 (named); 500: 28.9 / 35.0 vs 10.0 / 11.7; 1,000: 55.5 / 65.6 vs 14.0 / 19.6 (15 of 20 at 1,000: netshim ran out of its 1,024 descriptors, see request 4).

The full read at start (or after an overflow), 1,000 files: 50-65 ms in either mode, most of it binding two sockets per pod, not reading.

- READ=all grows linearly, ~21 µs a pod file per change: 21 ms per pod start at 1,000 pods, during which nothing is carried. Most of it is re-reading and re-parsing every file (read), then re-comparing every pod (apply).
- READ=named stays well under a millisecond at 1,000: what is left grows slowly (apply and push still scan the pods map to find importers and compare; that scan could go too, keyed by importer, but at 0.6 ms it is not the cost).
- **Overflow on READ=named:** relay frozen with SIGSTOP, 12,000 create+rename churns in its directory (~48k events, against max_queued_events 16,384), then one new pod file; on thawing the relay's next wake was a full read (`1002 files read … (full)`, 23 ms), and the importer got the new pod's socket file 74 ms after the file was written (the relay frozen until then). So spike 9's "no timer" still holds with named reads, as long as IN_Q_OVERFLOW triggers a full read.
- Suggested wording if the plan takes it: the relay reads only the files an event names, and all of them when it starts and when the kernel reports its queue of events overflowed (IN_Q_OVERFLOW).

Not run: a relay with tens of thousands of pod files; files changing faster than one wake a pod (bursts coalesce into one wake either way).
