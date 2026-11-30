Spike 37 results: a container's output through a FIFO the relay reads

**With the copying on a thread of its own, neither a printer nor a slow or full disk costs the carried connections anything measurable.** Spike 13's 16-byte round trips through the relay and a broker:

| what the relay is also copying | median, own thread | median, the relay's one thread |
|---|---|---|
| nothing (baseline) | 496 µs | — |
| one printer as fast as it can | 497 µs | **1,724 µs** |
| a hundred printers at a line a second | 519 µs | 520 µs |
| the log on a slow disk | 512 µs | **about 1 s per round trip** (the thread blocked in the kernel's dirty-page throttle) |
| the log on a full disk | 454 µs | 833 µs |

The p99 with its own thread stays at 1.9–2.7 ms. So the second thread is what makes the relay the right home: on its one thread, a slow disk stalls every connection for as long as writeback takes.

**A restarted relay loses no output, and the printer sees no end of file.** Killed (SIGKILL) and started again 5 s later under a gVisor pod and a runc pod, each with a nonstop printer and a line-a-second printer: every log's numbers ran on with **no gap and no repeat**. The printers kept running.

The reason is the shim, not the relay: **both runtimes' shims open the FIFO for reading as well as writing** (`O_RDONLY|O_NONBLOCK` beside their `O_WRONLY`, for stdout and for stderr), and never read it. So the FIFO always has a reader. With the relay gone, a printer doesn't get `EPIPE`; it **blocks** once the FIFO is full, and resumes as the relay reads again.
- No keeper is needed: not pamird, and not systemd's FD store (which I built into the relay as `FDSTORE=1` and didn't need).
- A pamird restart changes nothing, since pamird holds nothing on the FIFOs.

**How long the relay may be away before a nonstop printer blocks.** The buffer fills, then the printer waits without losing anything.

| printer | 64 KiB FIFO (default) | 1 MiB FIFO |
|---|---|---|
| runc pod, about 0.5 MB/s | 0.1 s | 1.7 s |
| gVisor pod, about 0.2 MB/s | 0.3 s | 4.4 s |
| at spike 7's 3.5 MB/s (worked out) | about 15 ms | about 0.25 s |
| a line a second (about 30 bytes) | about 30 minutes | about 9 hours |

A full pipe holds a little under its size (53–56 KB of 64 KiB, 0.89 MB of 1 MiB), since pages fill partly.

**One thing that changes the plan:** reading and dropping past a rate does **not** bound a hostile printer's cost. Reading costs the same whether the bytes are written or dropped:
- dropping past 1 MiB/s cost the relay a whole core, the same as writing everything;
- **not reading** past the rate (the FIFO out of the copier's epoll set until its budget refills) cost the relay 80 ms in 15 s and the printer 10 ms, the printer blocked in the kernel.

So the bound is to stop reading, and let the printer wait.

## (a) Ownership, modes, and whose pipe allowance a FIFO uses

**Ownership and modes:**
- **The FIFO: `root:pamir-relay`, mode `0660`.** The shim (root) writes it, and the relay (pamir-relay, `CAP_SYS_RESOURCE` alone) opens it read-write. With `0640` or `0600` the relay's read-write open is refused (`EACCES`). Read-write is what the relay needs, so that it never sees end of file whatever the shim does.
- **The log files' directory: `pamir-relay:pamir-relay`, `0750`.** The relay creates and removes the files there; pamird (root) reads them.
- **The FIFO's directory:** root's, with the FIFO itself made by pamird before the relay file names it.

**F_SETPIPE_SZ to 1 MiB is the relay's to do, and the buffer counts against whoever opened the FIFO first.** Two orders, 1,000 FIFOs each, the relay asking for 1 MiB on every one (`pipe-user-pages-soft` 16384, `hard` 0, `pipe-max-size` 1 MiB):

| | every FIFO's size | a new pipe afterwards, by root | by pamir-relay without the capability | by uid 54411 |
|---|---|---|---|---|
| the relay opens each first | 1 MiB (no `F_SETPIPE_SZ` failure) | 64 KiB, grows to 1 MiB | **8 KiB, can't grow (`EPERM`)** | 64 KiB, grows |
| root opens each first (a keeper or the shim), the relay resizes | 1 MiB | 64 KiB, grows | 64 KiB, grows | 64 KiB, grows |

- A FIFO's buffer is charged to the user who first opened it, and a later resize by someone else is charged to that same user.
- Relay first, 1,000 × 1 MiB puts pamir-relay's count at 256,000 pages, far past the soft limit:
  - the relay itself is exempt (`CAP_SYS_RESOURCE`) and got every 1 MiB;
  - **any other pamir-relay process without the capability is left with 8 KiB pipes**;
  - root's and the pods' pipes are untouched, so spike 10's and 12's concern for root and pods holds.
- Nothing else runs as pamir-relay, so relay-first is fine. Pamir should keep it that way.
- Root first, the charge is root's, and root is exempt.
- In practice the relay opens first, because it must hold the FIFO before the shim opens it. Otherwise the shim's open waits for a reader (spike 32).
- Kernel memory: 1,000 full 1 MiB FIFOs is up to 1 GB, against 64 MB at the default.

## (b) The second thread

**Setup:**
- The relay runs as pamir-relay with `CAP_SYS_RESOURCE` alone, pinned to CPUs 1–3.
- Round trips are 2,000 of 16 bytes, 5 ms apart, from a client on CPU 0 through the relay to the splice broker and a TCP echo.
- The fast printer is a root process writing lines into the FIFO as fast as it can (`yes`, as the shim's copy would), on CPU 5.
- The hundred printers write a line each a second.
- **The slow disk** is an ext4 loop device whose writeback is held to 2 MB/s (`io.max` on the relay's cgroup), with a 4 MiB strict dirty limit on that device, so writes block in `balance_dirty_pages` once the limit is reached. No password was available to load dm-delay, so this stands in for it.
- **The full disk** is a 16 MiB tmpfs, pre-filled.
- The fast printer's log was capped at 64 MiB.

| case | own thread: round trips (median / p90 / p99 / max, µs) | relay CPU | written / dropped | one thread: round trips | relay CPU |
|---|---|---|---|---|---|
| none | 496 / 703 / 1,889 / 11,501 | 0.3 s | — | 526 / 741 / 2,701 / 5,124 | 0.3 s |
| fast | 497 / 783 / 2,417 / 4,070 | 16.8 s in 21.6 s | 24.5 GB written | **1,724 / 3,430 / 5,574 / 13,905** | 19.4 s |
| hundred | 519 / 764 / 2,024 / 5,848 | 0.5 s | 0.1 MB | 520 / 760 / 2,050 / 5,429 | 0.5 s |
| slow disk | 512 / 727 / 2,061 / 4,620 | 0.4 s | 42 MB (2 MB/s) | **10-trip sample: 1,006,000 / 2,029,000 µs; the 2,000 were stopped after 1,045 s** | — |
| full disk | 454 / 726 / 2,666 / 5,115 | 16.6 s | 77.7 GB dropped | 833 / 1,282 / 2,658 / 5,508 | 17.0 s |

- With the slow disk on the one thread, that thread was in state `D`, `wchan balance_dirty_pages`.
- With its own thread, the copier's writes block that thread alone, and the connections never see it.
- The fast printer and the full disk each cost a full core of the copier thread: about 1.1 GB/s written, or 3.6 GB/s read and dropped. That is what the rate bound below is for.
- A hundred line-a-second printers cost about 1% of a core.

## (c) The relay restarted

As above:
- A gVisor pod and a runc pod each print bursts of 1,000 numbered lines every 10 ms. Measured: 0.5 MB/s under runc, 0.2 MB/s under gVisor, the shell's own speed.
- Each pod also has a line-a-second printer.
- The relay is SIGKILLed, left down 5 s, started again. While it was away, each fast FIFO's queue was sampled every 5 ms (`FIONREAD`).

| | 64 KiB FIFOs | 1 MiB FIFOs |
|---|---|---|
| runc fast: full after | 98 ms | 1,729 ms |
| gVisor fast: full after | 303 ms | 4,440 ms |
| after the restart: gaps or repeats in each log | none (all four logs) | none (all four logs; e.g. runc fast 1,046,000 numbers, 0..1,045,999) |
| the printers | running; the slow ones never noticed | same |
| the restarted relay | reopened each FIFO read-write and read what was queued first | same |

- **Who holds the FIFO while the relay is down** (from `/proc` after the kill): only the shim. Per stream it holds an `O_PATH` handle, a `O_WRONLY|O_APPEND|O_NONBLOCK` handle, and an `O_RDONLY|O_NONBLOCK` one. This is the same in the runsc and runc shims.
- With a reader always present, a write never fails `EPIPE`. A full FIFO makes the shim's copy wait, and the container's own pipe to the shim fills behind it, so the printer blocks.
- Nothing about the relay's restart reaches the container but that wait.

## (d) The pod's file, and a pod removed while it prints

- **The relay learns each container's FIFO and directory from the pod's file:** `"logs": [{"name", "fifo", "dir", "cap"}]`. It opens them when it takes the pod. A rewrite of the pod's file leaves running copies alone; only FIFOs the file no longer names are stopped.
- **The pod removed while its printer ran:**
  - the relay read what was queued, closed the FIFO (it held none of them after) and kept running;
  - the files stayed;
  - a follower then had every line to the last (1,138,999 under runc, 536,999 under gVisor).

## (e) The cap as two files

- **Setup:** cap 1 MiB, so the relay writes one file to 512 KiB, starts the next and removes the one before. The printers are as in (c), for 15 s.
- **The follower** stands in for pamird's logs call: it reads the oldest file, then each next one, woken by an inotify watch on the directory, and checks that every line arrives in order.

| | runc (16 files made) | gVisor (7 files made) |
|---|---|---|
| a follower from the start | 1,139,000 lines, **no gap**, 15 switches followed | 537,000 lines, **no gap**, 6 switches followed |
| a follower lagging 3 s a file | 5 files missed (removed before it got to them), 6 gaps | 1 file missed, 1 gap |

What the logs call has to do:
- list `<name>.<seq>.log` and read the lowest first;
- at end of file, if a higher one exists, read the current to its end, then open the next. The relay never writes a file again once it has started the next.
- A reader more than one file behind finds the file gone. It should report the gap (it knows the sequence numbers), not hide it.

## The earlier items

- **What bounds a hostile printer** (one printer at full speed, 15 s each):

  | bound | relay CPU | the printer's CPU | written / dropped |
  |---|---|---|---|
  | none | 14.9 s (a core) | 2.2 s | 31 GB written |
  | 1 MiB/s, read and drop past it | **14.9 s** | 9.7 s | 21.8 MB written, 91 GB dropped |
  | 1 MiB/s, **stop reading** past it | **0.08 s** | 0.01 s (blocked) | 21.8 MB written |

  So: stop reading. A FIFO over its budget leaves the epoll set until the budget refills. Dropping still costs a read of every byte, and lets the printer go on spinning.
- **stdout and stderr, one FIFO:** the shim is given one path for both, so they share the FIFO. A container alternating numbered lines on stdout and stderr, 20,000 lines:

  | | runc | gVisor |
  |---|---|---|
  | through the FIFO | 2,155 out of order | 977 |
  | today's plain file | 1,910 | 1,004 |

  The FIFO keeps the order as well as the file does, which isn't well. The shim copies the two streams on separate goroutines from separate pipes, so their relative order is lost before either reaches the FIFO or a file. Two FIFOs would keep each stream's own order and lose nothing more. Not run, as it needs the shim given two paths.
- **containerd restarted** under a printing gVisor pod (down about 3 s): the task stayed running, and the log ran on with **no gap** (290,000 numbers). The shim and the FIFO don't involve containerd.
- **exec's output is untouched:** an exec's output (`EXEC-OUTPUT-MARK`) reached the caller and appears **0 times** in the container's log.

## Versions

- the spike's relay with a log copier (net-rs/src/logs.rs): an epoll set on its own thread (`LOGTHREAD=1`) or driven from the relay's loop (`LOGTHREAD=0`); read and write, not splice
- containerd 2.4.1, runc 1.5.2, gVisor release-20261123.2 (installed since spike 38)
- kernel 7.0.0-34-generic

## Not run

- **dm-delay** (not loadable without a password); the slow disk is an `io.max`-throttled loop device with a strict dirty limit instead.
- **The full speed of a real shim's copy:** the fast printer in (b) was a root process writing the FIFO directly; the shim's own copy is what spike 7 measured.
- **splice in place of read and write** in the copier (the first version of the request asked; the change put the copier on a thread, which settles the cost question).
- **Two FIFOs for stdout and stderr.**
- **systemd's FD store** for the FIFOs: built, not needed (the shim holds a read end).

## Scripts

/home/ben/pamir-spikes/r37/:
- lib37.sh;
- a.sh: modes and allowances;
- b.sh: round trips; b-slow-onethread.txt holds the sample;
- c.sh: the restart; `KEEPER`, `AWAY`, `PIPE_SZ`;
- e.sh: the cap and follower, the pod's removal, stdout and stderr, containerd, exec;
- follow.py;
- h.sh: the hostile printer.

Outputs: a.txt, b.txt, c.txt, c-nokeeper.txt, e.txt, e2.txt, h.txt.

The copier is `logs.rs` in net-rs/src, wired into relay.rs (`logs::start` and `stop` from the pod's file; `LOGTHREAD`, `PIPE_SZ`, `RATE`, `RATE_MODE=block`, `FDSTORE`, `LOGSTAT`). It is installed in the spike node as /usr/local/bin/pamir-relay37.
