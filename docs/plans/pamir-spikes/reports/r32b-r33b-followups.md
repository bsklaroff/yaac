Follow-ups to spikes 33 and 32

# Spike 33 follow-up: the placeholder 192.0.0.8 at stock proxies

**192.0.0.8:0 works everywhere it is used.** Every stamp in the plan's table passed at Envoy 1.34.0, Envoy 1.38.9 and HAProxy 3.4.8. Each proxy read Pamir's field and reports the client as `192.0.0.8:0`. **Envoy refuses a zero source on its own**: `0.0.0.0:0` beside a real destination is reset by both Envoy versions, while HAProxy takes it. So the placeholder is needed, not just tidier.

**One new constraint:** with two `0xE7` fields in one stamp (the outbound stamp's pod id and looked-up name), **both proxies read only the first.** Envoy's TLV rule keys by type, and HAProxy's `fc_pp_tlv(0xE7)` returns the first occurrence (checked by sending them in both orders). A stock receiver of an outbound stamp sees only the first subtype. It doesn't affect yaac's site router, which receives imports (one field), but the stamp should put the subtype a stock receiver most needs first (the pod's id).

Setup as in spike 33: unix-socket listeners, an echo server behind, a fresh Envoy per stamp. The field is type `0xE7` with a subtype byte: `0x01` pod, `0x02` published port, `0x04` name.

| stamp | Envoy 1.34.0 | Envoy 1.38.9 | HAProxy 3.4.8 |
|---|---|---|---|
| (a) import: `192.0.0.8:0 → 192.0.0.8:0`, `0x01` pod | passes; field `\x01cli-imp`; client `192.0.0.8:0`, local `192.0.0.8:0` | same | passes; field `01 636c692d696d70`; client `192.0.0.8:0`, dst `192.0.0.8` |
| (b) outbound at its broker: `192.0.0.8:0 → 93.184.216.34:443`, `0x01` pod + `0x04` name | passes; field = the **first** (`\x01cli-out`); client `192.0.0.8:0`, local `93.184.216.34:443` | same | passes; field = the first (`01 …cli-out`); client `192.0.0.8:0`, dst `93.184.216.34:443` |
| (c) loopback published port: `192.0.0.8:0 → 127.0.0.1:8790`, `0x02` port | passes; field `\x02web`; client `192.0.0.8:0`, local `127.0.0.1:8790` | same | passes; field `02 776562`; client `192.0.0.8:0`, dst `127.0.0.1:8790` |
| (d) (b) with source `0.0.0.0:0` | **reset** | **reset** | passes; client `0.0.0.0:0` |
| (d) (c) with source `0.0.0.0:0` | **reset** | **reset** | passes; client `0.0.0.0:0` |
| (b) with the name field first | passes; field = `\x04example.com` (the first) | — | passes; field = `04 6578…` (the first) |

192.0.0.8 was refused nowhere. Envoy's refusal of (d) is the source address alone: the destination there is real.

Scripts: /home/ben/pamir-spikes/r33/ (send2.py, run2.sh; envoy.yaml, haproxy.cfg updated to log the client and destination); output result2.txt.

# Spike 32 follow-up: the shim's append failing for lack of space or a quota

**It hangs, as at the ceiling.** When the log's filesystem is full (`ENOSPC`), both shims (runsc's and runc's) log `error copying stdout` and stop reading. The container stays RUNNING with its writer blocked at its next write for good (state S, CPU frozen).
- It **does not recover when space comes back**: not when Pamir's cap frees the head (collapse on ext4, punch on tmpfs), not when other files are deleted, not when the quota is raised.
- **A quota is worse in two ways:**
  - at an **xfs** project quota (where root is held to it) the shim also gets `ENOSPC`, and **neither collapse nor punch can then run**: both fail with `ENOSPC` at the quota, so the cap can't free a byte;
  - on **ext4** the root-run shim **passes the project quota entirely** (`CAP_SYS_RESOURCE`): the log grew to 117 MB (gVisor) and to the filesystem's whole 271 MB (runc) against a 4 MiB quota, then blocked when the filesystem itself filled.

  `EDQUOT` never reaches the shim.
- **What unblocks it short of restarting the container:** nothing that touches the file. The shim's copy has ended, so nobody reads the container's stdout pipe again, and containerd has no call to reattach a running task's output.
- **What avoids it: Pamir reads the output itself.** The log path the shim is given is a FIFO, Pamir reads it and writes the file, and on `ENOSPC`, `EDQUOT` or `EFBIG` it drops the bytes and keeps reading. Under both runtimes the writer then never blocked (state R, CPU rising throughout), output was dropped while there was no room (17 MB under gVisor, 134 MB under runc), and **resumed at once when space came back**, through the cap's collapse or the filler's deletion. The runsc shim opens the path as given (spike 7), so a FIFO there works, and so does runc's. The reader must hold the FIFO open read-write, or it sees end of file when the shim's first open closes, and the shim's next open of a FIFO with no reader times out (`failed to start io pipe copy … context deadline exceeded`).

Setup: busybox printing numbered lines nonstop in a gVisor (20261116.0) or runc pod, the log directory a 16 MiB ext4 loop image (`ENOSPC`, half pre-filled with a filler file), a 4 MiB tmpfs (`ENOSPC`), an xfs loop image with a 4 MiB project quota on the log directory (`pquota`), or an ext4 loop image with a 4 MiB project quota (`prjquota`). Writer state and CPU ticks read from `/proc/1/stat` inside the container.

| log directory | runtime | the shim at the limit | container | cap frees space | more space (filler deleted / quota raised) |
|---|---|---|---|---|---|
| ext4, full | gVisor | `error copying stdout`; stops | RUNNING, writer S, CPU frozen | collapse 5.4 MB: **still blocked** | still blocked |
| ext4, full | runc | same (`runtime=io.containerd.runc.v2`) | same | collapse: still blocked | still blocked |
| tmpfs, full | gVisor | stops | blocked | punch 1.8 MB: still blocked | still blocked |
| tmpfs, full | runc | stops | blocked | punch: still blocked | still blocked |
| xfs, project quota 4 MiB | gVisor | gets `ENOSPC`; stops | blocked | **collapse and punch both refused (`ENOSPC`)** | quota raised to 64 MiB: still blocked |
| xfs, project quota 4 MiB | runc | same | blocked | refused | still blocked |
| ext4, project quota 4 MiB | gVisor | **passes the quota** (root): log at 117 MB and growing | writer R | — | — |
| ext4, project quota 4 MiB | runc | passes the quota, then the filesystem fills (271 MB): stops | blocked | — | — |
| **ext4, full, the log a FIFO read by Pamir** | gVisor | the reader drops on `ENOSPC` | **writer R, CPU rising** | collapse: output resumes | log grows to 11 MB |
| **ext4, full, FIFO** | runc | same | writer R | resumes | grows |

So Pamir should not hand the shim a file. If it does, its cap must act well before the filesystem or any quota is reached, since past it nothing frees the container. The FIFO with Pamir as the reader is the arrangement that holds: the cap, the punch fallback and the ceiling then all become Pamir's own writes to its own file, and a failure drops output instead of hanging the container.

Not run: NFS; the FIFO through a node program restart (a restarted reader reopening the FIFO while the shim holds its write end); a quota on tmpfs. Scripts: /home/ben/pamir-spikes/r32/full.sh (`RT`, `FS=ext4|tmpfs|xfsq|ext4q`, `FIFO=1`); outputs full.txt, full2.txt, full-fifo.txt. One loop device from an earlier run stays attached in the spike node and will go at the final cleanup.
