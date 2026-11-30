Spike results for spikes 32 and 33

# Spike 32: freeing a log's head where it cannot be collapsed

**The punch works on btrfs and on tmpfs as the plan says:**
- the shim's appends carry on past every punch, with no line lost or malformed;
- the blocks stay near the cap while the length grows;
- a reader from `SEEK_DATA` that skips to the first newline reads an unbroken run;
- a follower's offset names the same byte across a punch.

The punched range need not be block-aligned: partial blocks at its ends are zeroed and kept, whole blocks freed. On vfat both calls fail with `EOPNOTSUPP`, so that is the last fallback's check.

**One new finding:** at ext4's ceiling (16 TiB less 4 KiB) the shim's append fails with `EFBIG`. The shim logs `error copying stdout` and stops reading, and **the container blocks in its next write and stays blocked, running but frozen**. That matters only where a punched file's length could reach the ceiling. On ext4 the plan collapses, which shrinks the length, and on tmpfs and btrfs the ceiling is exabytes.

Setup (spike 7's): a gVisor pod (gVisor release-20261116.0) printing numbered lines nonstop through the runsc shim into the file pamir-node made. The log's directory was a btrfs loop image (1 GiB, btrfs-progs from Ubuntu 26.04) or a 64 MiB tmpfs. Every 0.2 s, when the file held more than 1 MiB of data, `fallocate --punch-hole --keep-size -o 0 -l <length − 256 KiB, rounded down to 4 KiB>`. Kernel 7.0.0-34-generic.

1. **Appends past each punch:** 64 punches in 20 s on btrfs and 63 on tmpfs. Afterwards the data after the hole held 24,049 (btrfs) and 26,131 (tmpfs) consecutive lines: 0 gaps, 0 malformed, 0 NUL bytes in what the reader read.
2. **Blocks against length** (at the end):

   | | length (`ls -l`) | blocks (`st_blocks`) | `du` | `du --apparent-size` | largest blocks seen |
   |---|---|---|---|---|---|
   | btrfs | 68,942,140 | 1,204,224 bytes | 1,176 KiB | 67,327 KiB | 1,118,208 |
   | tmpfs (size=64m) | 69,775,290 | 1,306,624 bytes | 1,276 KiB | 68,140 KiB | 1,138,688 |

   The length grows with everything ever written, and passed the tmpfs's own 64 MiB size. The blocks stay at the cap plus what was written since the last punch. `cat` starts with zeros: the first 16 bytes are `00 × 16`, and it reads all 67 MB of hole as zeros before the lines.
3. **A reader and a follower:**
   - A reader doing `lseek(SEEK_DATA)` landed on a block boundary (67,739,648 on btrfs, 68,468,736 on tmpfs), skipped 42 and 4 bytes to the first newline, and read an unbroken run.
   - A follower: 64 bytes read at an offset just behind the end before the first punch, and again after it, were identical. A punch moves nothing, so a held offset still names the same byte.
4. **Alignment:** an unaligned punch (offset 100, length 9,000) in five 4 KiB blocks of `A`, on btrfs, tmpfs and ext4 alike:
   - bytes 100–9099 read as zeros (exactly the range asked);
   - only the one whole block inside the range is freed: `st_blocks` 20,480 → 16,384 bytes;
   - `SEEK_DATA` from 0 returns 0 (block 0 still holds data) and from 4096 returns 8192 (block 1 freed).

   So the range needn't be aligned: a partial block reads as zeros and stays allocated. Pamir should round its punch down to a block, as the spike did, so it frees whole blocks and zeroes nothing it keeps.
5. **A filesystem with neither call (vfat, a loop image):** `fallocate(FALLOC_FL_COLLAPSE_RANGE)` → `EOPNOTSUPP`; `fallocate(FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE)` → `EOPNOTSUPP` (the `fallocate` tool says "keep size mode is unsupported"). The last fallback's check is the punch call returning `EOPNOTSUPP`.
6. **ext4's ceiling:** the largest length ext4 (4 KiB blocks) takes is **17,592,186,040,320 bytes, 16 TiB less 4 KiB** (found by truncating; the sparse file used no space). A pod whose log file started 64 KiB short of it:
   - its output filled the 64 KiB, and the length stopped exactly at the ceiling with the last line complete (`line 1417 …`);
   - containerd logged `level=warning msg="error copying stdout" runtime=io.containerd.runsc.v1`;
   - an append by hand gets `27 File too large` (`EFBIG`);
   - **the container stayed RUNNING, but its writer was blocked**: state `S`, CPU time unchanged at 9 ticks over 10 s, because the shim had stopped reading its stdout.

   So a log that reached its filesystem's limit would hang its container, not kill it. At spike 7's nonstop 3.5 MB/s, 16 TiB takes about 58 days (2 days at 100 MB/s). xfs's and btrfs's limits are 8 and 16 EiB, and tmpfs's 8 EiB.

Not run: NFS, and an overlayfs over tmpfs (which passes the call through, so it adds no new answer). Scripts: /home/ben/pamir-spikes/r32/ (punch.sh, edge.sh, ceiling.sh); outputs punch.txt, edge.txt, ceiling.txt.

# Spike 33: an import's stamp at a stock proxy

**The plan's stamp doesn't stand: neither Envoy nor HAProxy accepts the unspecified family with the PROXY command.**
- Both **reset the connection**: Envoy logs "Unsupported V2 proxy protocol address family", HAProxy closes it.
- **The zero-address IPv4 form, the planned fallback, fails at Envoy too** ("failed to read proxy protocol", at any port), though HAProxy reads it.
- **What both accept and read the TLV from is the IPv4 family with a non-zero address:** 127.0.0.1 at both ends (port 0 is fine), or real addresses.
- With the LOCAL command both pass the connection; HAProxy still reads the TLV, Envoy drops it.

So the import's stamp should be the IPv4 form with **127.0.0.1 → 127.0.0.1** (ports 0, or any), plus the TLV.

Versions: Envoy 1.34.0 (spike 2's image, `localhost/envoyproxy/envoy:v1.34.0-45d37d848802`) and 1.38.9 (`envoyproxy/envoy:v1.38-latest`); HAProxy 3.4.8 (`haproxy:latest`). Each listens on a unix socket in a shared directory, with a unix echo server behind it:
- **Envoy**: a `pipe` listener with `envoy.filters.listener.proxy_protocol` and a rule mapping TLV `0xE7` to metadata `pamir.pod`, then a `tcp_proxy` whose access log prints `%DYNAMIC_METADATA(pamir:pod)%` and the downstream address.
- **HAProxy**: `bind unix@… accept-proxy`, logging `%[fc_pp_tlv(0xE7)]`.

The TLV is type `0xE7`, value subtype `0x01` followed by the pod's id.

| header sent | Envoy 1.34.0 | Envoy 1.38.9 | HAProxy 3.4.8 |
|---|---|---|---|
| PROXY, family unspecified, no address block, the TLV (**the plan's import stamp**) | **reset** ("Unsupported V2 proxy protocol address family") | **reset** (same) | **reset** |
| PROXY, IPv4, all addresses and ports zero, the TLV (**the planned fallback**) | **reset** ("failed to read proxy protocol") | **reset** | passes; TLV read: `pod=ns1/cli-inet0`, src 0.0.0.0 |
| PROXY, IPv4, zero addresses, ports 1 | reset | reset | passes; TLV read |
| PROXY, IPv4, 127.0.0.1 both ends, ports 0 | passes; **TLV in metadata**: `pod=ns1/cli-inetlop0`, remote 127.0.0.1:0 | same | passes; TLV read, src 127.0.0.1 |
| PROXY, IPv4, 127.0.0.1 both ends, ports 40000/443 | passes; TLV in metadata, remote 127.0.0.1:40000 | same | passes; TLV read |
| PROXY, IPv4, real addresses (spike 2's form) | passes; TLV in metadata, remote 10.250.0.7:40000 | same | passes; TLV read |
| LOCAL, family unspecified, the TLV | passes; **TLV not in metadata** (`pod=-`), remote the listener's own path | same | passes; **TLV read** (`pod=ns1/cli-local`), src `unix` |

1. **Envoy:** the header with the unspecified family is refused whole and the connection reset, in both versions. The TLV is never read, so neither routing nor an access log can use it. With the IPv4 family and a non-zero address, the TLV lands in the filter's dynamic metadata (`pamir:pod`, the subtype byte `0x01` included at the front of the value) and is usable in an access log or routing.
2. **HAProxy:** the unspecified family with PROXY is refused (reset). With IPv4, zero addresses included, `fc_pp_tlv(0xE7)` returns the value (`016E73312F…` in hex: subtype 0x01, then the pod's id).
3. **What each drops, against the zero-address IPv4 form and LOCAL:** Envoy refuses zero addresses too, so the zero-address fallback would break yaac's site router. With LOCAL both forward the connection; HAProxy keeps the TLV, Envoy discards it, as expected. The form both read is IPv4 with a non-zero address. Loopback both ends is the natural choice for an import: it names no real peer.
4. **Spike 2's form:** the IPv4 family with real addresses (`10.250.0.7:40000 → <destination>`, command PROXY, family `0x11`), from `envoy/pp2.py`'s `header()`. That form passes (above). Spike 2 never sent the unspecified family.

Also noted: Envoy's listener filters drop a connection whose peer has already half-closed when the header arrives (a sender that writes the header and data, then `shutdown(SHUT_WR)`, was reset). A relay that half-closes early would meet this; one carrying a live connection won't.

Not run: other proxies (nginx's `proxy_protocol` reads no custom TLVs in its stock build); IPv6 forms. Scripts: /home/ben/pamir-spikes/r33/ (send.py, echo.py, envoy.yaml, haproxy.cfg, run.sh, envoy-each.sh); outputs result.txt, envoy-each.txt.
