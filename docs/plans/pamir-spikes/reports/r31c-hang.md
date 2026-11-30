The hang's root cause: netshim's copy loop ignored a reset

**Cause: a missed hangup in netshim, of a particular kind.**
1. The relay accepted netshim's connection, failed to dial `api.sock` (`ECONNREFUSED`, the stand-in down) and closed the accepted socket.
2. netshim had already forwarded the client's first bytes into that socket (the HTTP/2 preface, 172 bytes), so the relay closed it **with data unread**.
3. A unix stream socket closed with unread data gives its peer **`ECONNRESET`, not end of file**. netshim's read of the relay's side returned `ECONNRESET`.
4. netshim's copy loop (`join`/`both` in net-rs/src/lib.rs, which the relay shares) treated an error as the end of **that direction only**. It shut nothing, closed nothing, and went on waiting for the other direction to end. That direction, client → relay, was waiting for the client to send more, and the client was waiting for a reply. Neither moved until the client gave up.

netshim was polling the socket all along: both sockets were registered `EPOLLIN|EPOLLOUT|EPOLLRDHUP|EPOLLET` as each was made, and the reset was read at once. It was seen and then dropped on the floor.

**Not the other suspects.**
- The relay did close the accepted connection; it didn't drop it unclosed.
- Nothing was left in a backlog.
- There was no replaced socket file. The relay's import listener was the same one throughout (same inode), and netshim's connect succeeded to it and was accepted.
- Unix sockets behaved as documented.

**Why only some re-subscribes hung (12 of 19 under runc, 2 of 28 under gVisor):** it is a race between netshim's forward of the client's bytes and the relay's close.
- If the relay closes first, netshim's write gets `EPIPE` and its read gets a clean end of file. It shuts the client's side, the client sees the close, and gets `Canceled`.
- If netshim's bytes land first, the read gets `ECONNRESET`, and the connection hangs.

gVisor's slower path into netshim usually lost the race, so it hung less often.

**Fixed**, and rerun with **no ping**: **0 hangs in 59 restarts under runc and 0 in 59 under gVisor** (before the fix: 12 of 19 and 2 of 28). In a traced run of 30 restarts after the fix, netshim met the reset 8 times, and each time closed both sockets within 0.3 ms.

**The rule for Pamir's netshim and relay:** a carried connection ends whole on any error from either socket.
- A read that returns end of file shuts the other side for writing, as now, so a half-close still carries through.
- **A read or a write that fails** (`ECONNRESET`, `EPIPE`, anything else) closes both sockets at once.
- Never wait on the other direction after an error. An error means the peer is gone, so nothing can arrive that way.

**With that rule, does a caller's ping buy anything on one machine? Not for a process that dies.** Every end is a process on the same kernel, and a dead process's sockets close, so the close now travels end to end (shown: 118 restarts, no hang). What a ping would still catch is a peer that is **alive but stuck**:
- **pamird, the relay, the registry:** the watchdog kills a stuck one within 10 s, and the close then travels.
- **a pod's netshim, which has no watchdog,** if its loop hung with connections open; and **a workload serving an import**, if it hung after accepting. Even then the ping only turns a hang into an error. It fixes nothing for the caller.

So for yaac's driver calling pamird, the ping can come out, given the rule and the watchdog. What the rule can't cover is a stuck netshim, and the node program checking each netshim's liveness would cover that better than every caller pinging.

## 1. The sequence for one hung connection

**Setup:** the stress run against the stand-in under systemd, killed with SIGABRT every 2.5 s, the Connect client in the runc pod re-subscribing every 15 ms. Captured with `strace -f -tt -T` of the client pod's netshim and of the relay at once (both in the spike node, same clock). The relay's own log has nothing for this path, since the spike's relay doesn't log a failed dial.

| time | program | call | meaning |
|---|---|---|---|
| 16:36:27.077666 | netshim | `accept4(11) = 15` | the client connects to `/run/pod/api.sock` |
| .077945 | netshim | `epoll_ctl(ADD, 15, EPOLLIN\|EPOLLOUT\|EPOLLRDHUP\|EPOLLET)` | watched from the start |
| .078359 | netshim | `connect(16, "/run/pamir-sock/import-api.sock") = 0` | to the relay |
| .078483 | netshim | `epoll_ctl(ADD, 16, EPOLLIN\|EPOLLOUT\|EPOLLRDHUP\|EPOLLET)` | watched from the start |
| .078575 | relay | `accept4(8) = 22` | the relay accepts it at once |
| .079127, .079463 | netshim | `splice(→16) = 163`, then `= 9` | the client's preface and SETTINGS, forwarded |
| .079470 | relay | `connect(25, "/proc/self/fd/24") = -1 ECONNREFUSED` | its dial of the stand-in's `api.sock` (opened `O_PATH`, then connected through the fd) fails: the stand-in is between kill and restart |
| .079595–.079929 | relay | `close(25)`, `close(24)`, `close(22)` | it closes the accepted connection without reading it |
| .080049 | netshim | `splice(16→pipe) = -1 ECONNRESET` | **netshim sees the reset** |
| (47 s of nothing) | netshim | — | no `shutdown(15)`, no close |
| 16:37:14.069641 | netshim | `splice(15) = 0`, `shutdown(16)`, `close(16)`, `close(15)` | the client gave up and closed; only then does netshim let go |

Compare a drop that went right in the same run (16:36:27.048):
- netshim's read of the relay's side returned **0** (end of file), it called `shutdown(15, SHUT_WR)`, and the client's side ended at once (`splice(15) = 0`);
- both were closed 3 ms later.

## 2. Which it is

**A missed hangup in netshim:** the reset was read and ignored. The code (net-rs/src/lib.rs, `both`):
- a direction's loop shuts the destination for writing **only on a zero-length read**, and returns any error as is;
- `both` then let an erroring direction end alone, *"so bytes still moving the other way arrive"*, and closed the connection only on the idle rule's give-up.

That intent is wrong for a reset: a peer that has reset will never take or send another byte. The relay shares this code, so it would hang the same way on a reset from either of its sides. For example, a stand-in that accepts and then closes with the relay's stamp unread.

Nothing was wrong at the relay. Closing an accepted connection it can't deliver is right, and the reset its peer then sees is ordinary unix-socket behaviour.

## 3. The fix and the rerun

The change, in `both` (shared by netshim and the relay):
- any error ends the whole connection, and both sockets are dropped, so closed;
- end of file still ends its direction alone, with the other side shut for writing;
- `OLD_JOIN=1` restores the earlier rule.

netshim was rebuilt into a new shim image (`localhost/pamir-spike-shim:hangfix`, the client pods recreated on it) and the relay replaced. The stand-in is unchanged. The stress run had no ping; a hung call is one with no event and no error for 3 s, then aborted so the count can go on.

| | runtime of the client pod | drops (restarts under a call) | hung calls |
|---|---|---|---|
| before | runc | 19 | **12** |
| before | gVisor | 28 | **2** |
| after | runc | 59 | **0** |
| after | gVisor | 59 | **0** |
| after, netshim traced | runc | 30 | 0 (netshim met 8 resets, each closing both sockets within 0.3 ms) |

Every drop after the fix recovered on the driver's retry, as in the follow-up.

## 4. The rule, and the ping

**Rule for every program that carries a connection between two sockets (netshim, the relay, and pamird's exec and logs streams if they carry one):**
1. Watch both sockets for readability and hangup from the moment each exists (`EPOLLRDHUP` included). The spike already did this; it is necessary, not sufficient.
2. A zero-length read: shut the other socket for writing, and keep carrying the other direction until it too ends.
3. **Any error on either socket, in either direction: close both sockets at once.** `ECONNRESET` on a read is a hangup, and is the form a hangup takes when the peer closed with bytes unread. `EPIPE` on a write is the same.
4. When both directions have ended, close both.

**The ping on one machine:** with the rule, a process that dies can't leave a caller waiting, since the kernel closes its sockets and the rule carries the close through every hop. The cases left are live but stuck processes:
- pamird and the relay have the watchdog (10 s, the close then travels);
- netshim has none, nor does a workload behind an import.

A ping turns those into an error at the caller, but the caller can do nothing with it except retry into the same stuck process. The node program watching each netshim (its ready file, or a liveness check over its control socket) and restarting a stuck one fixes the cause for every caller at once. My view: the ping can come out of the plan for calls on one machine, kept only for connections that cross machines, where a peer can vanish without a close (spike 15's finding).

## Versions

As the follow-up:
- the spike's netshim and relay (net-rs), the Connect client 2.3.0;
- systemd 259 for the stand-in's unit;
- gVisor release-20261116.0, runc 1.5.2, containerd 2.4.1.

## Not run

- The rule in the relay under the reverse case (a target that resets the relay's stamp unread). It is the same code path as netshim's, now fixed.
- A stuck (SIGSTOPped) netshim under a caller.

## Scripts

- The fix: `both` in /home/ben/pamir-spikes/net-rs/src/lib.rs (`OLD_JOIN=1` for the old rule).
- The image: /home/ben/pamir-spikes/shim-image (tag `hangfix`). The relay before the fix is kept in the spike node as /usr/local/bin/pamir-relay.before-hangfix.
- r31/setup.sh takes `NETIMG=` for the pods' netshim image.
- The stress run: r31b/stress.sh (`RT`, `N`, `PING`, `RECOVER`), the client's `stress` mode in r31/ts/client-connect2.ts.

Outputs in r31b/:
- hang-shim.txt and hang-relay-strace.txt: the traced hang;
- stress-before-runsc.txt, stress-noping-client.txt: before;
- stress-after-runc.txt, stress-after-runsc.txt, stress-after.txt: after;
- after-shim.txt: the traced run after the fix.
