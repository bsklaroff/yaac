The join rule: the split rule passes both tests

**The split rule passes both tests, and is the one to take.**
- **Spike 19's reply in flight:** no reply lost in 1,000, under runc and under gVisor.
- **The stress run with no ping:** no hung call in 59 restarts, under runc and under gVisor.

**"Any error closes both" loses replies:** it passed the stress run (0 hangs), but **lost 31 replies in 1,000 under runc and 144 in 1,000 under gVisor**, spike 19's finding again.

**The old rule** (an erroring direction ends alone) lost no reply, but **hung 12 of 19 and 2 of 28** in the follow-up's stress runs.

**Your ordering claim holds.** On a unix stream socket, the far end writes a reply and closes with our bytes unread. We read the whole reply, then get `ECONNRESET`. That was 4,000 of 4,000, by `read` and by `splice` into a pipe, with the reply written before our bytes and racing them. The reset never came first. That is the kernel's order: a unix stream read reports a pending socket error only once the receive queue is empty, and splice reads through the same path. So rule (b), then rule (c), on the same socket drains the reply and then closes.

## 1. The ordering

| how we read | reply written | whole reply read | then |
|---|---|---|---|
| `read` | before our bytes | 1,000 of 1,000 | `ECONNRESET` 999, end of file 1 |
| `read` | racing our bytes | 1,000 of 1,000 | `ECONNRESET` 271; end of file 729 |
| `splice` into a pipe | before our bytes | 1,000 of 1,000 | `ECONNRESET` 1,000 |
| `splice` into a pipe | racing our bytes | 1,000 of 1,000 | `ECONNRESET` 301; end of file 699 |

- Each "end of file" row is a trial where the far end closed before our write. Our write then failed `EPIPE`, our bytes were never queued, and the far end's close was a clean one.
- In no trial did a reset or an end of file come before the reply.
- Setup: a socketpair; the far end writes 200 bytes and closes; we have written 100 bytes it never reads.

## 2 and 3. The two tests, each rule

The rules are in the spike's shared copy loop (`both` in net-rs/src/lib.rs), for netshim and the relay alike, chosen by `JOIN=`:
- **split** (the default):
  - (a) end of file on a read shuts the other socket for writing, and the other direction carries on;
  - (b) a failed **write** ends that direction alone, and the other direction keeps reading the far end;
  - (c) a failed **read** closes both sockets. A direction writes out what it has read before it reads again, so nothing read is held back.
- **any:** every error closes both (my previous fix).
- **old:** an error ends its direction alone, whatever failed.

Write errors are told apart from read errors by a marker the copy loop puts on them. Run on the relay and on both pods' netshims, rebuilt (image `pamir-spike-shim:join`).

**The reply in flight** is spike 9's gap case, which spike 19 used:
- the importer connects to a workspace's path socket through both netshims and the relay, writes `hi` and shuts its write side;
- the workspace's program reads only the stamp, replies and closes with `hi` unread, then binds again;
- 1,000 trials each.

**The stress run** is the follow-up's: the stand-in under systemd killed every 2.5 s, the Connect client re-subscribing every 15 ms, no ping, 60 kills (59 drops under a call), a hung call aborted after 3 s so the count goes on.

| rule | replies lost in 1,000, runc | replies lost in 1,000, gVisor | hung calls, runc | hung calls, gVisor |
|---|---|---|---|---|
| **split** | **0** | **0** | **0 in 59** | **0 in 59** |
| any error closes both | **31** | **144** | 0 in 59 | 0 in 59 |
| old (an error ends its direction alone) | 0 | — | 12 in 19 (follow-up) | 2 in 28 (follow-up) |

- **What "any" loses:** the importer's `hi` reaches a hop whose far end has already closed, and that hop's write fails `EPIPE`. Under "any", the hop closes both sockets at once, while the reply it hadn't yet read is still queued on the far side's socket. Under split, the write's failure ends only that direction. The reply is then read and passed on, and the read after it returns end of file or `ECONNRESET`, which closes both.
- **gVisor loses more under "any"** because its slower path makes it likelier that the importer's bytes arrive before the reply has been read through.

## 4. Which rule, and whether anything can still wait for nothing

**Take the split rule.**

**Can a direction still wait with nothing able to arrive?** Going through each way a direction is left waiting:
- **After an end of file from one side:** the other direction waits on the far end, which is alive, or it would have closed; a closing far end ends the direction by end of file or reset. A live far end that chooses to say nothing is that program's business, as on any socket.
- **After a failed write (b):** the other direction reads the far end that refused the write. A refused write means that end is closed or has shut its read side.
  - If it is closed, the read returns what it sent, then end of file or a reset, and the connection ends.
  - If it shut only its read side, it is alive and may still send.

  Either way the wait ends unless a live process keeps it open.
- **After a failed read (c):** nothing waits; both sockets are closed.
- **A peer that is alive but stuck:** the relay's idle give-up (spike 10) closes a connection whose receiver has stopped reading. A peer that stops *sending* is waited on, as any caller would wait. The watchdog covers pamird and the relay, as before.

So with the split rule, a direction waits only on a live process. A wait on a dead one ends by end of file or reset. Without a ping, the case left is a live but stuck peer, and the earlier report's view holds: liveness of netshim belongs to the node program, not to every caller.

## Versions

- Linux 7.0.0-34-generic (the spike node)
- the spike's netshim and relay (net-rs), the Connect client 2.3.0
- gVisor release-20261123.2 for the gVisor client pods (spike 38 left it installed)
- runc 1.5.2, containerd 2.4.1

## Not run

- The split rule under a TCP peer (the relay's sockets between machines). The ordering checked is unix sockets'; TCP's reset can discard unread data on the receiver, so that needs its own check before the rule is used there.
- The old rule's reply test under gVisor. It lost none under runc, and its failure is the hang.

## Scripts

- /home/ben/pamir-spikes/r39/order.py: the ordering.
- r39/reply.sh: the reply in flight, `JOIN=… RT=…`.
- r39/runall.sh: every run.
- The rule: `both`, `wrote`, `is_write` in net-rs/src/lib.rs (`JOIN=split|any|old`).
- The pods take `JOIN` through r31/setup.sh and r9/lib.sh's `relay`.

Outputs: r39/order.txt, reply.txt, stress.txt, stress-<rule>-<runtime>.txt.
