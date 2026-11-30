Spike results for request 8 — holding the store's reserve while a layer unpacks

What ran: a second containerd 2.4.1 (no CRI) in the spike container, its root on a 1.5 GB ext4 loop filesystem of its own (1,363 MB free; reserve scaled to 300 MB). Two images made for it, each one gzip layer of ~9 MB that unpacks to 2.1 GB: `many` (1,000 files of 2 MB zeros) and `one` (a single 2 GB file of zeros). A tool against containerd's gRPC API (/home/ben/pamir-spikes/node-rs/src/bin/unpackguard.rs) unpacks the way Pamir would: (a) **diff mode**, an image already in the content store, as at a pod's start: per layer under a lease, snapshot Prepare, **Diff.Apply** (the call that writes), Commit; (b) **transfer mode**, a pull-and-unpack through the **transfer service** from a local registry (one call). Beside it a watcher calls statvfs every 50 ms, 250 ms or 1 s and, once free space is under the reserve, cancels the call (drops it, so tonic resets the gRPC stream). Afterwards it samples free space every 10 ms until it is unchanged for 2 s, lists what is left, removes the active snapshot and its lease, and checks free space; then a small normal image is unpacked as a health check. Scripts and logs: /home/ben/pamir-spikes/r8/. The loop file and the second containerd were removed afterwards.

**The answer to the main question: a cancel stops the unpack neither inside a single large file nor between files. containerd does not honour it at all.**
- Every watched run cancelled at 261-296 MB free (2.98-4.27 s in), at every interval, both shapes, both APIs, and writing went on until the filesystem was full (0 MB lowest in every case), stopping 0.9-1.7 s after the cancel, when the filesystem ran out.
- Separating "ignored" from "overtaken by a full disk": a 1 GB single-file layer that fits, cancelled ~100 MB in (0.2 s): containerd wrote the whole layer anyway (free 1,358 -> 334 MB) and logged `diff applied d=1.95s` for it, as if no cancel had come. The cancel reached it as a reset stream; the applier runs to completion or to an error. (`many` with 1,000 files did not stop between files either.)
- So the watcher cannot hold the reserve: by the time it cancels, nothing stops but the disk. Pamir would have to refuse the unpack before starting it (it can see the compressed size and, from the tar headers, the unpacked size, but only by reading the layer itself first), or put the limit in the kernel.

Per run (diff mode; transfer at 250 ms behaved the same):

| shape | interval | cancelled at (free) | lowest free | writing stopped after the cancel | left behind | space back after removing it |
|---|---|---|---|---|---|---|
| many | 50 ms | 296 MB, 3.19 s | 0 MB | 1,648 ms (disk full) | the active snapshot | yes, 1,362 MB |
| many | 250 ms | 266 MB, 4.27 s | 0 MB | 948 ms | the active snapshot | yes |
| many | 1 s | 275 MB, 3.00 s | 0 MB | 1,497 ms | the active snapshot | yes |
| one | 50 ms | 296 MB, 2.98 s | 0 MB | 1,702 ms | the active snapshot | yes |
| one | 250 ms | 261 MB, 3.02 s | 0 MB | 1,319 ms | the active snapshot | yes |
| one | 1 s | 269 MB, 3.00 s | 0 MB | 1,575 ms | the active snapshot | yes |
| many, transfer | 250 ms | 272 MB, 3.78 s | 0 MB | 1,291 ms | containerd's own `extract-…` snapshot | yes |
| one, transfer | 250 ms | 288 MB, 3.77 s | 0 MB | 1,402 ms | containerd's own `extract-…` snapshot | **no: 0 MB, until GC later** |

What the caller is told on a cancel: only its own local cancellation; containerd's result for the call is never seen.

**With no watcher, into the full filesystem (the "kernel is the limit" alternative):**
- diff mode, both shapes: Apply fails cleanly, `mount callback failed on …: write …/data/f00719 (or /data/huge): no space left on device` (code Unknown). The partial active snapshot stays (it is the caller's, under the caller's lease); removing it gives all the space back. containerd healthy: the next normal image unpacked fine.
- transfer mode, both shapes: fails cleanly, `transfer: failed to extract layer … no space left on device`; containerd removes its own extract snapshot and the space comes back by itself (1,362 MB within ~1 s).
- **But with containerd's metadata on the same full filesystem, cleanup can fail:** in the cancelled `one` transfer run and others, containerd logged `failed to cleanup "extract-…": write /var/lib/cd8/root/io.containerd.metadata…` (its bolt database could not be written on the full disk); the space stayed used (0 MB free), the next unpack failed at once (`failed to create prepare snapshot dir … no space left on device`), and only a later GC freed it.

**What makes the kernel limit clean: snapshots on a filesystem of their own, metadata and content elsewhere.** With the overlayfs snapshotter's `root_path` on the 1.5 GB loop filesystem and containerd's root (bolt metadata, content) on another: both shapes through both APIs failed cleanly with "no space left on device", transfer removed its extract snapshot itself, all space came back, no metadata write failed (the only two errors logged were "does not exist" double-cleanups), no lease was left, and the next normal unpack worked each time.

**A project quota on the snapshot directory does not work** (tried as a cheaper alternative to a separate filesystem): an ext4 project quota on the overlayfs snapshot directory, set to free space less 300 MB, was ignored: both layers filled the whole filesystem with ENOSPC, not EDQUOT. containerd runs as root, and CAP_SYS_RESOURCE lets it exceed quota limits.

Suggested reading for the plan: the reserve cannot be held during an unpack by cancelling it (containerd ignores the cancel); a layer that unpacks larger than the space left fails with ENOSPC, and it fails cleanly only if containerd's metadata is not on the same filesystem as the snapshots. So either the snapshotter's root is a filesystem of its own (the reserve is then that filesystem's size, and its exhaustion fails only unpacks), or Pamir accepts that a large unpack can run the shared filesystem past the reserve to full.

Also noted: none of this needs Pamir's watcher to be fast; the intervals made no difference because the cancel is not honoured.

Not run: XFS (project quotas there too are bypassed by root unless containerd lacks CAP_SYS_RESOURCE); containerd's newer `unpack` options or the erofs snapshotter; a containerd run without CAP_SYS_RESOURCE (which would make a quota bind, at the risk of breaking other things it does).
