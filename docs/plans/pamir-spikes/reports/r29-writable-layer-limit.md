Spike results for spike 29: a limit on a pod's writable layer

**gVisor's `size=` fails writes cleanly and can be set per pod**, so neither of the brief's warning cases applies.

Which mechanism holds where, and whether one field can drive them:

- **gVisor:** `overlay2 = "root:self,size=<n>"`. It can be set per pod through the `dev.gvisor.flag.overlay2` annotation Pamir writes itself, with no `size` in the handler's config. A write past it gets `ENOSPC`, the sandbox carries on, `df /` shows the size, and it costs nothing measurable.
- **runc:** a project quota on the snapshot's upper and work directories, on **one filesystem with project quotas holding all of containerd's snapshots** (the snapshotter's `root_path`). It holds on xfs (`pquota`, writes fail with `ENOSPC`) and on ext4 (`prjquota`, `EDQUOT`), for the pod's mapped root and its workload uids alike, and the pod carries on. Setting it takes 0.1–0.25 ms at a start, and clearing it 0.01–0.02 ms at removal.
- **The same quota also holds a gVisor pod with no `size=`.** Its backing file lives in the upper directory, and when the file meets the quota the write fails cleanly (`ENOSPC`/`EDQUOT`) and the sandbox carries on. It does not die. So **one field can drive both** runtimes, in either of two ways:
  - **(a)** a project quota for every runtime. One mechanism, but it needs the quota filesystem at install.
  - **(b)** `size=` under gVisor and the quota under runc. gVisor then needs nothing at install.
- **One gap in both:** gVisor puts an in-memory tmpfs on `/tmp` when the image's `/tmp` is empty. That is outside both `size=` and the quota: 400 MB went into it with the root's 256 MiB untouched, and it is bounded only by the pod's memory limit (charged there, 415 MiB). Under runc, `/tmp` is part of the writable layer.

Versions: gVisor release-20261116.0 (spike node), containerd v2.4.1, kernel 7.0.0-34-generic, xfsprogs and btrfs-progs from Ubuntu 26.04. Pods user-mapped (container 0 → host 200000, 65,536 ids), the image id-mapped through the snapshotter's labels. Part C dropped as amended.

## A. gVisor's `overlay2 = "root:self,size=<n>"`

1. **A write past the size fails with `ENOSPC`, and the sandbox carries on.** With the handler's config at `size=256m`, `df /` inside shows `262144 KiB size, 0 used`. Writing 400 MB to `/big` gets `dd: error writing '/big': No space left on device` at exactly 256.0 MB; `df /` then shows 262144 used, 0 free, and exec still works.
2. **The backing file on the host** is `.gvisor.filestore.<sandbox id>` in the container's snapshot directory (`…/snapshots/<n>/fs/`). It is sparse: 1 GiB apparent from the start, 256 MB on disk when full. **Deleting the file inside gives the space back at once** (0 MB on disk, with holes punched). **Removing the pod removes it** (it goes with the snapshot).
3. **Scratch mounts and `/run/pod` don't count against it, only the root does.** 200 MB into a disk-backed scratch mount (its own filestore in its own host directory) and 8 MB into `/run/pod` left `df /` at 0 used, and the root then took 200 MB more. **`/tmp` doesn't count either**: see the gap above. If the root's limit is to cover `/tmp`, the pod spec needs a `/tmp` mount of its own (a scratch mount), or the image a non-empty `/tmp`.
4. **Per pod: yes.** The handler's config had no `size`. Two pods ran at once with `dev.gvisor.flag.overlay2` set to `root:self,size=128m` and `root:self,size=384m`: `df /` showed 131072 and 393216 KiB, a 300 MB write stopped at 128 MB in the first and went through in the second. No `allow-flag-override` was needed, so, as with `host-uds`, Pamir must never pass a `dev.gvisor.flag.*` from a caller's spec.
5. **Without `size=` nothing in gVisor bounds it.** `df /` showed 9,007,199,254,740,988 KiB (gVisor's "no limit" value). A 1 GB write went through, and the filestore grew to 1 GiB on disk. The source sends `size=` to the upper layer's tmpfs, and the help's "default overlay upper layer size" turns out to be no limit for the root overlay (not tmpfs's default of half the host's memory). Only the host filesystem holding the backing file bounds it.
6. **No cost.** Eight interleaved pairs, `size=1g` against no size: start 228–305 ms against 241–293 ms; a 200 MB write with fsync 530–977 MB/s against 581–966 MB/s; 2,000 small files 0.19–0.36 s against 0.17–0.29 s. The ranges overlap; the load was the machine's usual.

## B. A project quota on the writable layer (runc), one quota filesystem for all snapshots

Setup: 8 GiB sparse images on the host's /var/lib, loop-mounted as xfs (`pquota`) and ext4 (`mkfs.ext4 -O quota,project -E quotatype=prjquota`, mounted `prjquota`). Each served a second containerd whose overlay snapshotter's `root_path` was on it (content and metadata stayed on the host). The stand-in, in the spike node program, takes the snapshot's `upperdir` and `workdir` from the mounts `Prepare` returns. It gives both `FS_IOC_FSSETXATTR` with a project id (from the container id) and `FS_XFLAG_PROJINHERIT`, then sets the block limit with `quotactl_fd(Q_SETQUOTA, PRJQUOTA)`, all before the task is created. On removal it clears the limit after the snapshot goes. A runc pod with a user mapping can't mount `sysfs` (the pod's network namespace is Pamir's, not the pod's user namespace's), so the spike binds the host's `/sys` read-only, as rootless runtimes do. Pamir needs the same for user-mapped runc pods.

1. **Writes past a 64 MiB limit fail, and the pod carries on:**

   | | xfs | ext4 |
   |---|---|---|
   | the pod's mapped root (host uid 200000), 100 MB to `/big` | `No space left on device` at 64.0 MB | `Quota exceeded` (`EDQUOT`) at 63.0 MB |
   | the workload's uid (1000 in the pod, host 201000), 100 MB to `/tmp` | `No space left on device` at 64.0 MB | `Quota exceeded` at 63.5 MB |
   | copy-up of image files (copy `/bin/busybox`, append 100 MB to `/etc/os-release`) | held at the limit (66,998,272 bytes charged) | held at the limit |
   | exec afterwards | works | works |

2. **Nothing of the pod's is exempt.** Its writes reach the upper directory through overlayfs with the credentials of a mount made inside the pod's user namespace, which has no `CAP_SYS_RESOURCE` in the host's. The work directory carries the project id (inherit set), so files staged there count too. **A host process as root does pass ext4's quota** (20 MB written into a directory limited to 10 MB; without `CAP_SYS_RESOURCE` it gets `Disk quota exceeded`), while **xfs holds root to it** (`No space left on device` with or without the capability). That is spike 17's case: anything containerd or pamird writes into a layer as root is exempt on ext4 only. Image layers that containerd unpacks keep project 0 and are not counted.
3. **Cost and leftovers.**
   - Setting the id on two directories and the limit: 0.09–0.25 ms in all.
   - Clearing at removal: 0.01–0.02 ms.
   - **Nothing is left behind.** On xfs, a few seconds after removal (once xfs has inactivated the removed inodes) the project's usage falls to 0, and with its limit cleared the project is gone (`Q_GETQUOTA` → `ENOENT`). Queried at once, it still showed the old usage. On ext4 a cleared project reads as zeros.
   - A limit that isn't cleared stays in the quota records under its id, which a later pod reusing the id would inherit, so the stand-in must clear it.
   - Project ids here came from 28 bits of the container id. Pamir should hand them out from a counter it keeps, so they can't collide.
4. **Where there are no project quotas**, what the stand-in's calls return (for the install check):

   | filesystem | `FS_IOC_FSSETXATTR` (project id) | `quotactl_fd(Q_SETQUOTA, PRJQUOTA)` |
   |---|---|---|
   | ext4 without the `project` feature (and the host's own /var/lib here) | `EOPNOTSUPP` | `ESRCH` |
   | xfs mounted without `pquota` | **ok** (the id is stored, nothing enforces it) | `ENOSYS` |
   | btrfs | `EOPNOTSUPP` | `ENOSYS` |
   | tmpfs | `EOPNOTSUPP` | `ENOSYS` |
   | overlayfs | `EOPNOTSUPP` | `ENOSYS` |

   So the install check must be the quota call itself (`quotactl_fd(Q_GETQUOTA, PRJQUOTA)` on the snapshot root succeeding), not setting a project id, which xfs accepts with quotas off.
5. **Under gVisor with `root:self` and no `size=` on the quota filesystem: the sandbox does not die.** The backing file sits in the quota'd upper directory. Writing 100 MB as the pod's root stopped at the 64 MiB limit with `No space left on device` (xfs) or `Quota exceeded` (ext4), and exec kept working. (uid 1000's write to `/tmp` went to gVisor's memory `/tmp` and passed: the `/tmp` gap.) So gVisor can share runc's mechanism. One difference: a gVisor pod's charge is its backing file's blocks, and those are given back when files are deleted inside (A2).
6. **What the loop-backed snapshot filesystem costs a pod's I/O** (runc pod, writes inside the container; three interleaved rounds under a load average of 6–9 from other work on the machine; ranges over the rounds):

   | | 512 MiB write + fsync | cold read (the host drops the file's and the image's pages) | untar 5,000 files + sync | 2,000 × 4 KiB files, each fsynced |
   |---|---|---|---|---|
   | host's own filesystem (/var/lib, ext4 on a disk) | 195–229 MB/s | 276–315 MB/s | 0.43–0.49 s | **151–159 files/s** |
   | xfs on a loop image, buffered | 181–240 MB/s | 274–307 MB/s | 0.65–0.71 s | 71–78 files/s |
   | xfs on a loop image, direct-io | 239–269 MB/s | 302–313 MB/s | 0.72–0.78 s | 72–74 files/s |
   | ext4 on a loop image, buffered | 181–239 MB/s | 288–312 MB/s | 0.40–0.45 s | 71–73 files/s |
   | ext4 on a loop image, direct-io | 224–275 MB/s | 294–309 MB/s | 0.53–0.64 s | 62–66 files/s |

   - Sequential writes and reads cost nothing on a loop image; direct-io writes were faster than buffered.
   - **Workloads that fsync every file run at about half the rate** on any loop image: each fsync commits the inner filesystem's journal and then the loop device's flush to the image file on the outer filesystem.
   - Untar-and-sync was slower on xfs-on-loop (about 0.7 s) than ext4-on-loop (0.4–0.6 s).
   - So on a host with no spare partition, a loop image works but halves fsync-bound work (package installs, git, databases). A real partition or volume for the snapshot root avoids that.

## Not run

- **A micro-VM runtime.** For one whose root is a shared host directory, the quota mechanism applies as under runc.
- **Part C**, a filesystem of the pod's own (dropped, as amended).
- An install making the quota filesystem on a real partition: only loop images here.
- Project ids from a counter.
- A pod writing as host root through a runtime (the ext4 root exemption was shown with a host process).
- A gVisor pod at its quota and its `size=` limit both at once.

Scripts: /home/ben/pamir-spikes/r29/ (a.sh basic|perpod|default|cost, tmpcheck.sh, b-setup.sh, b.sh, b4.sh, b6.sh, pquota.c, fsyncfiles.c); outputs a-cost.txt, b-ext4.txt, b4.txt, b5.txt, b6.txt there. The spike node program's quota hook (`PQUOTA_MNT`, `PQUOTA_LIMIT`) and the user-mapped runc `/sys` bind are in node-rs/src/main.rs. The loop images, the second containerds and their state have been removed.
