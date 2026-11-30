Spike results for request 13: a larger block for the addresses netshim makes up for names

Short answer: 240.0.0.0/8 works under gVisor and runc. Every client tried accepts the addresses, from glibc and musl images alike, and the name reaches the broker on port 22 too. The reuse rule works as written. Two things for the plan:

1. **Under runc the default route through loopback needs a source address**, or connections leave from 0.0.0.0 and get no replies. That holds for any made-up address, not just 240.x, and is what pamir.md now says.
2. **A million names costs far more than the plan's "bounds its memory" suggests:** about 280 MB of netshim memory for short names and about 790 MB for 253-byte ones, charged to the pod. The names file is 29 MB and 255 MB on the host, and a restarted netshim takes 6.5 s and 20 s to read it back.

Scripts: /home/ben/pamir-spikes/r13/ (clients.sh, names.sh, reuse.sh); outputs in clients.txt and names-1m.txt there.

Spike netshim changes: names from 240.0.0.1 upward; `NAMES_CAP` (1,000,000) and `NAMES_IDLE` (3600 s); an open-connection count per address (up when netshim accepts a connection to it, down when it closes); last use (a lookup, or a connection opened); least-recently-used order. The file is append-only, the last line for an address wins, and it is rewritten when it holds twice the cap. At the cap a new name takes the address of the least recently used name with no open connection that is idle past `NAMES_IDLE`. With none, the query gets an empty answer, netshim logs it and sends `{"names_full":1}` on its control connection, and the relay counts it. gVisor 20261116.0 with grouping on; runc 1.x from the host.

## 1. Do 240.x addresses work? Yes, under both runtimes, after one fix under runc.

- **gVisor:** route `0.0.0.0/0 dev lo`, NAT `REDIRECT` of TCP to netshim, and `SO_ORIGINAL_DST` all work for 240.x. A dial to the literal 240.0.0.77:80 reached the broker as `dst=240.0.0.77:80`. gVisor's network stack picks 127.0.0.1 as the source by itself, and **refuses a route with `src`** (`ip route … src 127.0.0.1` fails inside the sandbox).
- **runc: without a source on the route, nothing gets an answer.** With only `default dev lo scope link`, the kernel finds no usable source address (loopback's 127.0.0.1 is host scope and the route is link scope), so a client's connection leaves from **0.0.0.0**. The SYN is redirected and the client sees "connected", but netshim's replies to 0.0.0.0 stay stuck in its send queue. DNS likewise: netshim received every query and allocated the names, and every reply was lost (clients saw `EAI_AGAIN` or timeouts). So: connect succeeds, nothing comes back, the client hangs until its timeout.
- **The fix:** give the route a source. `ip route replace default dev lo src 127.0.0.1` made every client work under runc. pamir.md now says "an address from the reserved block on loopback, named as the default route's source" (request 17a tests exactly that form, set from the host). If that address is from 240.0.0.0/8 too, netshim must never hand it to a name; the spike allocates from 240.0.0.1 and 17a uses 240.0.0.0. The spike's netshim tries `src 127.0.0.1` and falls back to the plain route when gVisor refuses it.

## 2. Do clients accept them? Yes, every one, from both kinds of image.

Images: Alpine 3.23 (musl) and Ubuntu 26.04 (glibc), each with curl, Python 3, Node, OpenJDK 21 (headless JRE), OpenSSH client and git, plus a static Go binary (Go's own resolver and dialer). The pod's resolv.conf names 192.0.2.53, which netshim's redirect catches. Under each runtime and image:

| client | gVisor musl | gVisor glibc | runc musl | runc glibc | what reached the broker |
|---|---|---|---|---|---|
| curl (http) | ok | ok | ok | ok | `dst=240.0.0.3:80 name=svc-curl.example.com` |
| Python `socket.create_connection` | ok | ok | ok | ok | `dst=240.0.0.4:80 name=svc-py…` |
| Node `net.connect` | ok | ok | ok | ok | `dst=240.0.0.5:80 name=svc-node…` |
| Go (static, its own resolver) | ok | ok | ok | ok | `dst=240.0.0.6:80 name=svc-go…` |
| Java (`keytool -printcert -sslserver name:443`: Java's resolver and TLS client) | ok | ok | ok | ok | `dst=240.0.0.7:443 name=svc-java…` |
| ssh | ok | ok | ok | ok | `dst=240.0.0.8:22 name=svc-ssh.example.com` |
| git over ssh (`git ls-remote git@name:org/repo.git`) | ok | ok | ok | ok | `dst=240.0.0.9:22 name=svc-git…` |
| libc `getent hosts` | 240.0.0.1 | 240.0.0.1 | 240.0.0.1 | 240.0.0.1 | |
| `getaddrinfo` with `AI_ADDRCONFIG` (Python) | 240.0.0.2 | 240.0.0.2 | 240.0.0.2 | 240.0.0.2 | |

- None refuses or special-cases 240.x: no "invalid address", no filtering in getaddrinfo, Go, Java, Node or the ssh client. The clients' own errors afterwards (curl's HTTP/0.9, keytool's "no certificate", ssh's banner timeout) come from the echo broker answering with a text line, after the name has arrived.
- **The name arrives for ssh on port 22**, from the stamp alone: the protocol carries none.
- `AI_ADDRCONFIG` doesn't drop the answer under either runtime. glibc and musl both still return the 240.x address with only loopback configured (once runc has its source address).

## 3. What 1,000,000 names cost

dnsflood (a Rust client in the pod's other container) looks names up one at a time through the redirect, under gVisor. The names file is in the pod's directory under the socket root.

| | 16-character names | 253-character names |
|---|---|---|
| netshim memory (VmRSS), empty → full | 2.9 MB → **282 MB** | 2.8 MB → **789 MB** |
| the pod's cgroup, empty → full | 16 MB → 325 MB | 16 MB → 1,018 MB |
| names file on the host | **29 MB** | **255 MB** |
| filling a million (each a new name: one append to the file through the gofer) | 528 s, 1,893/s; median 432 µs, p99 1.9 ms, one stall of 0.37 s | 593 s, 1,688/s; median 490 µs, p99 2.0 ms, one stall of 0.56 s |
| lookup of a name it has, at full | median 208 µs, p99 1.2 ms | median 244 µs, p99 0.8 ms |
| a new name at full, none idle (no answer) | median 323 µs, p99 1.4 ms | median 337 µs, p99 1.1 ms |
| restarted netshim reads the file back | **6.5 s** | **20.1 s** |
| lookup after the restart | median 221 µs | median 221 µs |

- Lookup time doesn't depend on how many names there are: 0.2–0.3 ms through gVisor's network stack, the same empty or full. Refusing at the cap is as cheap as a hit.
- The memory is the spike's maps: a name-to-address map, an address-to-entry map holding the name a second time, and an ordered set for least-recently-used. That is about 280 bytes per name of overhead, plus twice the name. Keeping each name once would bring 253-byte names to roughly 530 MB. That is still about half a gigabyte per pod at the cap, and it is charged to the pod's memory.
- The file is on the socket root, which is `/run` (tmpfs) in the plan. So it is **host memory**: up to 255 MB per pod at the cap with long names.
- The read-back blocks netshim from serving: for 6–20 s after a restart at the cap, the pod's dials are refused and its lookups unanswered.
- The single 0.4–0.6 s stall during each fill is the maps resizing past a power of two. Sizing them up front avoids it.

**So the cap sets the cost.** At 1,000,000 a pod can cost about 0.3–0.8 GB of its own memory plus 30–255 MB of host memory, and 6–20 s per netshim restart. At 100,000 those would be about a tenth (28–79 MB, 3–26 MB of file, under 2 s to read back). The figures scale linearly.

## 4. The reuse rule, with the hour shortened to 5 s (cap 5)

| step | result |
|---|---|
| a1..a5 looked up | 240.0.0.1 .. 240.0.0.5 |
| a connection held open to a1 (the broker holds it) | the broker saw it, stamped a1 |
| 6 s later, a3 and a4 looked up again; new name b1 | **240.0.0.2** (a2's): a1, older but with a connection open, was passed over |
| a1 looked up again | still 240.0.0.1 |
| a dial to 240.0.0.2 | the broker saw `name=b1.example.com`: the address now means the new name |
| new name b2 | 240.0.0.5 (a5's, the next idle) |
| new name b3, every name now recent or held | **no answer**; netshim logged `5 names, none idle: no answer for b3.example.com`; the relay logged and counted it (`netshim gave a name no address (names full); 1 so far`) |
| the file | seven lines, with 240.0.0.2 and 240.0.0.5 each listed twice; the later lines win |
| netshim restarted | read back 5 names from 7 lines: b1 → 240.0.0.2 kept; a2, which gave up its address, is a new name again |

## 5. Undecided, for you

- **The cap.** A million costs what section 3 says. A smaller cap (100,000?) or a cap in bytes would keep a pod's netshim, its file on host tmpfs and its restart small. The reuse rule makes a smaller cap safe for anything idle an hour.
- **Last use isn't in the file.** A restarted netshim counts every name it reads back as used at its start: the safe choice, since nothing it can't see is reused. But a pod at the cap then gets no new names for an hour after any netshim restart. That happened in the test: a2, asked for again after the restart, got no answer. Recording last use would need a write per lookup or periodic snapshots. Alternatively, on restart, count names as used at their line's position in the file.
- **The file's form.** It is append-only and the last line wins, rewritten at twice the cap. That holds up to 2 million lines (58 MB / 510 MB at the cap) before it is rewritten.
- **The answer when names are full.** The spike sends an empty answer (NOERROR, no records), which clients report as "no address". `SERVFAIL` would make some resolvers retry; an empty answer doesn't.
- **The source address under runc.** It must come from outside the names netshim hands out (17a uses 240.0.0.0; netshim starts at 240.0.0.1).
