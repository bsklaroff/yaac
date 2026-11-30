Spike 44 results: where an unpack's time goes, parallel layers, and EROFS

**Both exist on containerd 2.4.1 as described. Parallel unpack works with everything the plan relies on, but saves only about a quarter on yaac's server image. EROFS doesn't run the plan's pod.**

1. **Where the time goes.** One core in containerd, creating files: about 38,000 entries, each a stat, an unlink, a create, a write, a chown, a chmod and a utimes. Then copying the compressed stream to `unpigz` and back, and SHA-256. Syncs barely figure (138 `fdatasync`s). The same image with **zstd layers unpacked in 7.9–8.7 s against gzip's 12.3–16.5 s**: zstd decodes inside containerd on other cores, beside the extraction.
2. **Parallel layers: yes.**
   - It is the transfer service's `max_concurrent_unpacks` (default 1, so sequential), used where the snapshotter declares the `rebase` capability. overlayfs does, unless containerd itself runs in a user namespace.
   - **Through the transfer service: 8.9–10.1 s** at 11, against 12.4–13.7 s sequential; 4 gave nothing measurable. The largest layer (194 MB compressed) bounds it.
   - Every check held: the chain-id keys, the collector's label, a tree identical to a sequential unpack's, user-mapped pods under gVisor and runc, a second caller joining, and a killed unpack leaving nothing that blocks the next.
   - **Pamir's own unpack doesn't reach it as written, but can:** the snapshots API's `Commit` carries a `parent`, which is the rebase. The applier must be given overlay-shaped mounts, or whiteouts are lost, as containerd's own unpacker arranges.
3. **EROFS: present (snapshotter, differ and mount handler), and not usable for Pamir today.**
   - It needs erofs-utils 1.7 or later and the erofs kernel module loaded before containerd starts. File-backed mounts need Linux 6.12 or later.
   - It unpacked the image in 11.3–11.6 s sequential and 7.5 s parallel, with half the CPU but twice the writes. It takes the same disk as overlayfs.
   - **A gVisor pod fails on it:** the sandbox sees an empty root.
   - **BuildKit can't build into it with `unpack=true`.**
   - Its fixed-size writable layer can't be written by a user-mapped pod's root.
   - runc pods and collection work.
   - Reads are faster cold: 4.1–4.5 s for the image's 28,570 small files against overlayfs's 29–30 s; about the same warm.

## 1. Where the time goes

**Setup:**
- The image is yaac's server image: the same 11 layers, 412 MB gzip, about 1.18 GB unpacked. It was pushed gzip-compressed and zstd-compressed to a throwaway registry and fetched by the spike node's own containerd.
- Pamir's own unpack is the node spike's: per layer Prepare, Diff.Apply, Commit, with keys of its own per unpack.
- A CPU profile of containerd over one unpack came from its debug socket (`ctr pprof profile`), and a count of its system calls over another (strace).

**Times, three trials each:**

| layers | wall | containerd CPU | written |
|---|---|---|---|
| gzip | 12.3, 12.7, 16.5 s | 12.4–14.6 s | 1,180 MiB |
| zstd | 7.9, 8.4, 8.7 s | 10.9–12.6 s | 1,180 MiB |

Spike 30 had 10.1–10.8 s for gzip on a quieter host.

**What the one core does (the gzip profile):**
- **About 43% creating files** (`archive.createTarFile` and the calls under it): `lstat` 12.6% and `write` 13%, the rest chown, chmod, utimes, unlink and open. The unpack's system calls: 380,000 `newfstatat`, 120,000 `write`, 86,000 `unlinkat`, 42,000 `openat`, 36,000 `fchownat`, 39,000 `fchmodat`, 39,000 `utimensat`, 3,900 `mkdirat`, and **138 `fdatasync`**.
- **About 12% feeding the compressed stream to `unpigz`** (on the PATH here, so containerd decompresses in a child process), and reading the tar back.
- **About 10% SHA-256** (verifying the blob and the uncompressed diff).
- The rest is the Go runtime.

Decompression isn't in containerd's own time, and `unpigz` can't spread one gzip stream over cores, which is why a parallel decompressor changed nothing for spike 30.

**zstd's profile:** containerd decodes zstd itself, about 25% of its samples, spread over goroutines. Its wall time is shorter because that decoding runs beside the file creation; the total CPU is about the same.

## 2. Parallel layers

**What 2.4.1 has:**
- containerd's unpacker (`core/unpack`) unpacks layers at once when it is given an unpack limiter and the snapshotter declares `rebase`.
- In parallel mode it prepares each layer's snapshot with no parent, applies all of them at once, then commits each in order with its real parent (`Commit` with a parent, the rebase).
- For overlayfs it turns the parentless snapshot's bind mounts into overlay mounts before applying, so that whiteouts are written as overlay whiteouts. That is marked in the source as a temporary workaround, until containerd issue 13053 lands.
- The **transfer service** sets the limiter from its config, `[plugins."io.containerd.transfer.v1.local"] max_concurrent_unpacks`, default 1 (sequential). The Go client's pull can pass one too.
- **overlayfs declares `rebase`** (the plugin lists `remap-ids, only-remap-ids, rebase`) unless containerd runs in a user namespace, since the whiteout conversion needs `mknod c 0 0`.
- **Pamir's own unpack** makes the calls itself, so parallel mode isn't on its path. It can do the same, since the snapshots API's `CommitSnapshotRequest` has `parent` (field 5), but it must hand Diff.Apply overlay-shaped mounts or a whiteout is lost.

**Times** (each trial in a namespace of its own, the blobs already in the store, so a pull is the unpack alone):

| | wall | containerd CPU |
|---|---|---|
| Pamir's own, sequential | 12.4, 13.0 s | 12.5–13.1 s |
| transfer service, `max_concurrent_unpacks = 1` | 13.0, 13.7 s | 13.0–13.5 s |
| `max_concurrent_unpacks = 4` | 12.8, 13.4, 13.4 s | 12.6–13.5 s |
| `max_concurrent_unpacks = 11` (one per layer) | **8.9, 9.5, 10.1 s** | 10.5–11.7 s |

The commits run in order, and the largest layer (194 MB compressed, about 5 s to apply on its own) bounds the rest. That explains why it saves about a quarter and not more.

**The checks**, after an unpack at 11:

| check | result |
|---|---|
| the snapshot key Pamir's unpack looks for | `unpacked for overlayfs (snapshot sha256:588eaafd6384): yes` (the chain id) |
| the collector's label on the image's config | `containerd.io/gc.ref.snapshot.overlayfs=sha256:588eaa…` |
| the unpacked tree against a sequential unpack | identical: 37,596 entries, the same digest of every entry's type, mode, owner, size and link (the image has one whiteout; none left as a file) |
| a user-mapped pod, gVisor | up in 1.12 s; root 0 inside, `/etc/passwd` owned 0:0, its root writable |
| a user-mapped pod, runc | up in 449 ms; the same |
| a second caller at once (two pulls 0.3 s apart) | joined: both done at 9.9 s, 1,182 MiB written once |
| the client killed 3 s in | containerd finished the unpack anyway: 8 active and 2 committed snapshots at the kill, all 10 committed 12 s later. The next pull found it done |
| containerd killed 3 s in and started again | 10 active snapshots and a lease left. The next pull unpacked anew (7.7 s) beside them, not blocked; they are left to the lease's expiry |

## 3. The EROFS snapshotter

**What 2.4.1 has:** an `erofs` snapshotter, an `erofs` differ (which turns each layer's tar into one EROFS image) and an `erofs` mount handler (file-backed mounts, with no loop device).

**What it needs of the host:**
- erofs-utils 1.7 or later (installed 1.9.1 from Ubuntu 26.04's archive);
- the erofs kernel module loaded **before containerd starts**. The snapshotter skips itself otherwise ("EROFS unsupported, please `modprobe erofs`");
- Linux 6.12 or later for file-backed mounts (7.0 here).

The module is built as one on this host and wasn't loaded. A single erofs mount attempt from the privileged spike container made the kernel load the host's module. **It is still loaded.** `sudo modprobe -r erofs` removes it.

The unpack config is the transfer service's `unpack_config` with snapshotter and differ `erofs`, and for Pamir's own unpack the diff service's default `["erofs", "walking"]`.

| | wall | containerd CPU | written | disk afterwards |
|---|---|---|---|---|
| transfer, sequential | 11.3, 11.6 s | 5.6–5.8 s | 2,363 MiB | 1,182 MiB (12 EROFS layer files) |
| transfer, `max_concurrent_unpacks = 11` | 7.5, 7.5 s | 4.3–4.4 s | 2,363 MiB | |
| Pamir's own unpack (the diff service picking erofs) | 9.0, 10.9 s | 5.3–5.4 s | 2,362 MiB | |

- The disk is the same as overlayfs's (about 1.18 GB, about 2.9 times the 412 MB compressed).
- The writes are twice the size, since a layer is written and then made into its image.

**The plan's pod on it:**

| | result |
|---|---|
| Pamir's image check, the collector's label | the chain snapshot found; `containerd.io/gc.ref.snapshot.erofs` on the config |
| a user-mapped pod, **gVisor** | **fails**: `starting sandbox: error finding executable "sleep" in PATH`. The sandbox's root is empty: the runsc shim doesn't assemble the EROFS layers and overlay the snapshotter returns |
| a user-mapped pod, **runc** | up in 436 ms; root 0, files owned 0:0, its root writable |
| a root size: gVisor's flag | not reachable, as gVisor fails |
| a root size: the snapshotter's `default_size` (64M), runc | a 64 MiB writable layer (`df` 57,300 KiB), but **the user-mapped pod's root can't write to it** (`Permission denied`): the layer's own filesystem isn't owned by the mapped root |
| BuildKit v0.33.1 with `unpack=true` into it | **fails**: BuildKit can't mount the snapshotter's mounts (`fstype: format/mkdir/overlay … no such device`) |
| collection when the records go | 15 snapshots and 1,186 MiB, down to 0 |

**Reads, cold and warm** (every file of the image's tree through a view of its top snapshot, by `cat`; caches dropped for cold):

| | erofs | overlayfs |
|---|---|---|
| 28,570 files under 16 KiB (3.4 MB), cold | **4.1, 4.5 s** | 29.4, 30.3 s |
| the same, warm | 0.41, 0.49 s | 0.44, 0.46 s |
| all 32,932 files (2.35 GB), cold | **8.4, 8.7 s** | 37.9, 39.1 s |
| the same, warm | 0.61, 0.68 s | 0.71 s while still cached from the unpack; after a drop, 34 s, because the spike container's 5 GiB memory limit kept evicting its pages |

So EROFS reads cold far faster (one compact image per layer against tens of thousands of inodes spread over the disk), and the same warm. Only runc can use it here.

## Versions

- containerd v2.4.1 (the spike node's own); erofs-utils 1.9.1
- gVisor release-20261123.2, runc 1.5.2, BuildKit v0.33.1
- kernel 7.0.0-34-generic

## Not run

- zstd layers and parallel unpack together.
- Pamir's own unpack in parallel mode (shown possible from the API, not built).
- gVisor's own EROFS rootfs support, outside containerd's snapshotter.
- The read comparison inside a gVisor pod (through its gofer).
- dm-verity or fs-verity on the EROFS layers.

## Scripts

`r44/`:
- `cd.sh`: containerd restarted with the spike's config;
- `p1.sh`: the profile and the gzip and zstd times;
- `p2.sh`: parallel unpack and its checks;
- `p3.sh`: EROFS.

The node spike's `SNAPSHOTTER=` (to use erofs) is in node-rs.
