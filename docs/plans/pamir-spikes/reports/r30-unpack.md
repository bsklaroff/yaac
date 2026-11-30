Spike results for spike 30: unpacking images

**`unpack=true` makes install's images startable as built.** BuildKit's containerd worker, building straight into the namespace with `--output type=image,name=…,unpack=true`, unpacks into containerd's overlay snapshotter itself, under the chain-id keys Pamir's unpack would have used. It labels the image's config so the collector keeps the snapshots while the record is there. A pod then starts with no unpack of Pamir's own, under gVisor with the user mapping and under runc, and Pamir's unpack call on such an image finds nothing to do (2–3 ms). So install's builds need no unpack call if they set `unpack=true`.

**What an unpack costs:** for yaac's server image (11 layers, 412 MB gzip, about 1 GB unpacked), **10.1–10.8 s**, CPU-bound on one core: containerd itself spent 10.5–10.7 s of CPU over 10.5 s of wall time, extracting files from the layers' tars one layer after another. Decompression isn't the bound (with `unpigz` on containerd's PATH it took the same time), nor are writes (it wrote 1,071 MiB at about 100 MB/s). A second build sharing 9 of its 11 layers took 0.86–0.95 s: only the 2 new layers.

**Joining takes pamird's own map of unpacks in flight.** containerd gives no join:
- with the stand-in's fixed keys, a second start at once fails in 31 ms with `snapshot "pamir-extract-…": already exists`;
- with keys of its own per unpack (as containerd's own unpacker makes them), both unpack the whole image at once, doubling the CPU and the writes.

A pamird restarted mid-unpack finds an active `pamir-extract-…` snapshot and its unpack lease. With fixed keys these block every later unpack of the image until removed. With keys of its own per unpack, deleting the dead unpack's lease is all the cleanup needed, and the collector removes the half-made layer.

Versions: BuildKit v0.33.1 (containerd worker), containerd v2.4.1, gVisor release-20261116.0, kernel 7.0.0-34-generic. Images: two builds of `localhost/yaac-server` from the host's podman store, pushed gzip-compressed (`--force-compression`) to a throwaway `registry:2` and pulled by the spike node's containerd. yaac's base and tools images weren't in the host's store, and fetching them from the test rigs' in-cluster registries would have meant port-forwarding into rigs in use.

## A. BuildKit's `unpack=true`

Spike 18's setup: `buildkitd --oci-worker=false --containerd-worker=true` on the spike node's containerd, namespace `ns1`, snapshotter overlayfs. The Dockerfile is busybox plus a 3 MB layer, with a build argument so each build makes a new layer.

1. **A pod starts from it with no unpack of Pamir's own:**
   - gVisor, user-mapped (container 0 → host 200000; the root snapshot prepared with the id-mapping labels): up in 1.18 s, printing its file, `/blob.bin` owned by 0 inside.
   - runc, user-mapped: up in 214 ms, the same.
   - For contrast, an `unpack=false` build started the same way fails at once: `parent snapshot sha256:77bee2… does not exist: not found`.
2. **The keys and the labels:**
   - The image-check stand-in reads the image as `unpacked for overlayfs (snapshot sha256:bc56af…): yes`. That is the chain-id snapshot Pamir's unpack looks for.
   - The image's config carries `containerd.io/gc.ref.snapshot.overlayfs`; its new layer carries `containerd.io/uncompressed` and BuildKit's own blob labels.
   - **The collection check, as spike 18 ran it:** before, there were 12 snapshots under BuildKit's own keys and some 40 BuildKit leases. After `buildctl prune --all` and stopping the daemon, both went to 0, and the image's chain snapshot remained (its config's label holds it). Removing the image's record then collected its own layer (`b2af16…`) and its chain snapshot, and kept the shared base (`034d65…`, busybox, held by `ns1`'s busybox image and the other builds). The other `unpack=true` builds still read as unpacked.
3. **Build time:** four interleaved pairs, each with a new layer: `unpack=false` 1,331–2,845 ms (the first was a cold start), `unpack=true` 1,376–1,717 ms. BuildKit's log shows `unpacking to localhost/unp-4:1 0.1s done` for this 3 MB layer. Its cost scales as part B's does (it is the same work, done in containerd), so for yaac's base and tools images it adds roughly part B's seconds to the build instead of to the first start. **Pamir's unpack call on an `unpack=true` image returns in 2–3 ms, with nothing to do.** On an `unpack=false` build it applied the one new layer (busybox's was already unpacked) in 95 ms.

## B. What an unpack costs

The stand-in's unpack (per layer: Prepare, Diff.Apply, Commit under the chain id), on the two `yaac-server` builds. Each trial removed the images' top snapshots and let containerd's collector remove the rest.

1. **Time against size:**

   | layer (gzip size) | apply | commit |
   |---|---|---|
   | 2 (35.6 MB) | 955–1,040 ms | 38–60 ms |
   | 3 (62.0 MB) | 1,691–1,962 ms | 53–163 ms |
   | 4 (19.5 MB) | 274–387 ms | 17–23 ms |
   | 6 (18.4 MB) | 290–337 ms | 18–34 ms |
   | 8 (212.7 MB) | **5,540–5,901 ms** | 121–289 ms |
   | 9, 10 (11.1 MB each) | 224–297 ms | 16–198 ms |
   | 5, 7 (4 KB, 22 KB) | 1–4 ms | 17–27 ms |

   Layers 0 and 1 (the base) were already unpacked, shared with another image in the store. Whole image: 10,127–10,767 ms over five trials, for 412 MB gzip and 999 MiB unpacked on disk (the image's snapshot directories), 1,071 MiB written.
   - **What bounds it: containerd's CPU on one core.** containerd's own CPU time over the unpack was 10,520–10,720 ms against 10,127–10,470 ms of wall time. The layers are applied one after another, and within a layer extraction is serial.
   - It isn't decompression: with `unpigz` on containerd's PATH (containerd then decompresses in that separate process) the unpack took the same time and containerd's own CPU stayed at 10.5 s. So it's tar extraction and file creation (this image is mostly `node_modules`: many small files).
   - It isn't writes: about 100 MB/s, far below the disk.
   - About 40 MB/s of gzip, or 100 MB/s unpacked, on this machine's cores (AMD EPYC-Rome VM, shared with other work: load 3.4–5.0 during the runs).
2. **A second image sharing most layers:** 860–954 ms. Only its 2 new layers (11.1 MB gzip each, 249–298 ms apply apiece) were applied; the other 9 were "already unpacked". 68 MiB written, snapshots +66 MiB.
3. **Disk:**
   - The compressed blobs stay in the content store after the unpack (Pamir's unpack keeps them, and the image record holds them), and the unpacked snapshots take about 2.4× their size beside them: 412 MB → 999 MiB here.
   - The second image adds 22 MB of blobs and 66 MiB of snapshots.
   - (The content store held 1,445 MiB for every image in `ns1` at the time.)

## C. One unpack at a time

1. **Two starts at once of an image not unpacked, nothing in the stand-in to join them.**
   - Fixed keys (the stand-in as written: `pamir-extract-<chain>`, one lease `pamir-unpack-<chain>`): the first start unpacked the 9 missing layers in 10.3 s and came up. The second, 0.2 s later, **failed in 31 ms** with `snapshot "pamir-extract-21132c…": already exists` (it reached the first missing layer while the first start was extracting it). No snapshot was left half made, but the start was refused.
   - Keys of its own per unpack (`UNPACK_KEY=unique`, as containerd's own unpacker names them):
     - **both unpacked at once**, racing layer by layer: one applied 9 layers, the other 8, and the second discarded 6 when the first had already committed them (a commit finding the snapshot made counts as done).
     - containerd spent **18.1 s of CPU and wrote 2,143 MiB**, against 10.5 s and 1,071 MiB for one unpack alone, and both took 12.5 s, longer than one alone.
     - Sharing one lease name broke the second: the first deleted the lease at its end, and the second failed with `lease "pamir-unpack-…": not found`. So each unpack needs a lease of its own too.
2. **The join has to be pamird's own.** containerd gives none: with distinct keys it lets both run to completion, and with equal keys it refuses the second. A map of unpacks in flight, keyed by image (or by chain id), with later callers awaiting the first, is what the plan's "a call or a start that arrives meanwhile waits for the one in flight" needs.
   - **A pamird restarted mid-unpack** (the stand-in SIGKILLed 3 s in, after 2 layers) leaves the committed layers (they count), **one active snapshot `pamir-extract-…` and its unpack lease**. The half-made layer's upper stayed at 19 MiB from the kill to 10 s after it, so it didn't grow further here (spike 17 saw containerd finish a layer whatever became of the call; this layer may already have been fully written).
   - With fixed keys, every later unpack call and every start of the image failed with `snapshot "pamir-extract-3a48fe…": already exists` until the leftover is removed.
   - With keys of its own, a new unpack succeeded at once (8.6 s, skipping the 2 committed layers). Deleting the dead unpack's lease then let containerd's collector remove the half-made active snapshot.
   - **So pamird should give each unpack its own keys and lease, and at start delete every unpack lease it finds** (none of its unpacks survive a restart). The collector does the rest.

## Not run

- yaac's base and tools images themselves (the `yaac-server` image stood in: 1 GB of mostly small files).
- zstd-compressed layers.
- An install's real build of those images with `unpack=true` (the build here was a small one).
- Parallel layer application (each layer's snapshot needs its parent's, but the decompression could be overlapped).
- The join itself (pamird's map), which is plain code.
- A machine restart mid-unpack (only the stand-in was killed).

Scripts: /home/ben/pamir-spikes/r30/ (a.sh, a-gc.sh, b.sh, c.sh, c2.sh, ctx/Dockerfile); outputs a.txt, b.txt, b-pigz.txt, c.txt, c2.txt there. The stand-in's unpack, with per-layer timing (`TIMING=1`), the `unpack` command, `NO_UNPACK=1` and `UNPACK_KEY=unique`, is in node-rs/src/main.rs. The registry, images and BuildKit state have been removed (`pigz` stays installed in the spike node).
