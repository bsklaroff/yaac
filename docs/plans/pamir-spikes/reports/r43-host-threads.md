Spike 43 results: a gVisor pod's host threads against the host's ceiling

**No: inside its memory limit, a gVisor pod cannot reach the host's thread ceiling.**
- **The cost:** every sleeping guest process costs the pod **2 host tasks and about 351 KB** of its charged memory. Sleeping threads of one process cost **no host tasks** and about 33 KB each.
- **What that allows:** a pod reaches about **6,000 host tasks per GiB** of memory limit before the OOM killer stops it.
- **The ceiling:** `kernel.threads-max` is RAM / 128 KiB, about **8,200 per GiB of RAM**.
- **So:** even a pod whose limit is the whole machine's memory reaches about 73% of the ceiling. Memory is charged, and pods' limits can't all be resident at once without swap, so pods together reach no more than that.

| | 1 GiB pod | 2 GiB pod | 4 GiB (worked out) | 8 GiB (worked out) | 16 GiB (worked out) |
|---|---|---|---|---|---|
| host tasks when the OOM killer stopped it | **5,038** (2,500 processes; killed before 3,000) | **12,038** (6,000 processes; killed just after) | about 24,000 | about 48,000 | about 96,000 |

| host RAM | `threads-max` by the kernel's formula (RAM / 128 KiB) |
|---|---|
| 4 GB | about 32,700 (a 4 GiB pod: about 24,000) |
| 16 GB | about 131,000 (a 16 GiB pod: about 96,000) |
| 64 GB | about 524,000 |
| this host, 15 GB | 112,347, as read |

**So the backstop isn't needed for the ceiling, and a 16,000 one would do harm.**
- **Crossing a host `pids.max` kills the whole sandbox**, as spike 26 found: every container exits 128, with no OOM event and nothing left behind.
- A pod of more than about 2.7 GiB would hit 16,000 before its memory limit, which turns an OOM kill into an unexplained sandbox death and protects nothing memory doesn't already.
- **Ordinary heavy work peaked at 184 host tasks:** 64 Node test files 16 at a time, then 16 Python processes compressing.

**There is a real per-pod refusal of `fork` under gVisor: `RLIMIT_NPROC` from the spec's `process.rlimits`.**
- At 500, `fork` failed with `EAGAIN` at 498 as uid 0 and 499 as uid 1000; `pthread_create` failed at 499; the pod carried on.
- It counts per user, so a root that can `setuid` to other uids could multiply it. That follows from Linux's semantics; I didn't run it here.
- gVisor's own cgroupfs pids controller refuses `fork` too (at 297 of 300), but only with `CAP_SYS_ADMIN` in the guest to mount and join it.
- runsc puts the spec's `pids.limit` on the host cgroup only.
- Under runc, `pids.max` 300 refused `fork` with `EAGAIN` at 299, and the pod carried on.

**One gVisor limit the plan should know:** the systrap platform caps a guest process at **4,095 threads**. The 4,096th makes the sentry log `subprocess has too many active tasks (4095); failed to create a new one` and SIGKILL the whole process (exit 137, no OOM).

## How it ran

**The pod** is the plan's: gVisor release-20261123.2 (systrap), `grouping = true`, user-mapped (`0 → 200000`, 65,536 ids, id-mapped image). The first container sleeps in netshim's place. The workload's container runs a static spawner that makes sleeping processes (`fork`, then `pause`) or threads (64 KiB stacks, `pause`). It holds at checkpoints so the sandbox's cgroup can be read. Under gVisor every host task of the sandbox is in the first container's cgroup, so `pids.current` and `memory.current` there are the pod's.

**Guarding the host:**
- The spike's container had a 30,000 `pids.max` set on its own cgroup from outside (`podman update --pids-limit 30000`; podman had it at 16,384).
- A watchdog killed a pod's cgroup if the host passed 25,000 threads (from `/proc/loadavg`). It never fired.
- No run started above 20,000 host threads; before each it was 7,040 to 7,170.
- Every task slept; memory limits were 2 GiB or less.
- The highest the host reached was 19,190 threads, during the 2 GiB run.

## 1. What a guest process and a guest thread cost

Memory limit 2 GiB, no host pids limit; read at each checkpoint after a hold.

| sleeping guest processes | host tasks | pod memory |
|---|---|---|
| 1,000 | 2,039 | 386 MB |
| 2,000 | 4,040 | 758 MB |
| 5,000 | 10,041 | 1,873 MB |
| 10,000 | not reached: OOM-killed between 5,000 and 10,000 | |

| sleeping threads of one process | host tasks | pod memory |
|---|---|---|
| 1,000 | 39 | 47 MB |
| 2,000 | 39 | 80 MB |
| 3,000 | 40 | 110 MB |
| 4,000 | 40 | 145 MB |
| 4,096th | the process SIGKILLed by the sentry (systrap's 4,095 limit) | |

- **Slopes:** a process costs **2.00 host tasks** (exactly, at every step) and **351 to 371 KB**; a thread costs **0 host tasks** and **about 33 KB**.
- The sandbox's own base is about 40 host tasks.
- A process here is the smallest there is (a static binary that has forked and paused). A real process costs more memory, and so allows fewer host tasks per GiB.

## 2. What gives first under a memory limit

Processes forked until something stopped them, read every 500.

| memory limit | what stopped it | guest processes | host tasks at the last reading |
|---|---|---|---|
| 1 GiB | **the OOM killer** (`oom_kill` 1, OOM events, both containers exit 137) | 2,500 read; killed before 3,000 | 5,038 |
| 2 GiB | **the OOM killer**, the same | 6,000 read; killed just after | 12,038 |

- Neither saw a `fork` fail inside, nor the sentry die of anything but the OOM kill.
- **Worked out from the slope** (about 2 host tasks per 351 KB, so about 6,000 per GiB): a 4 GiB pod reaches about 24,000 host tasks, 8 GiB about 48,000, 16 GiB about 96,000.
- **Against the ceiling:** `threads-max` is set at boot to the RAM's page count divided by `8 × THREAD_SIZE / PAGE_SIZE`. That is RAM / 128 KiB on x86-64 (16 KiB stacks), about 8,200 per GiB of RAM: 4 GB ≈ 32,700, 16 GB ≈ 131,000, 64 GB ≈ 524,000, and on this host 112,347.
- A pod with the whole machine's memory reaches about 73% of it. Everything a pod's threads cost is charged to its memory, and the plan sets no swap above the limit. So pods together reach it only if their limits and the host's own use add up past the RAM, which they can't with everything resident.

## 3. The backstop

**Host `pids.max` of 8,000, with memory 2 GiB, which allows about 12,000.** A 16,000 limit is out of reach inside 2 GiB, so the crossing was tested at 8,000.

| | |
|---|---|
| at the crossing (between 3,000 and 4,000 processes, about 8,000 host tasks) | **the whole sandbox died** |
| how it is reported | both containers exit **128**; **no OOM event**; `oom_kill` 0; the cgroup's `pids.events` max 1 |
| left behind | nothing: no sentry, the cgroup removed, the host's threads back to 7,164 |

So a backstop that is crossed looks like spike 26's: a pod gone with no reason given but the `pids.events` counter. It needs placing where no real pod reaches it.

**Ordinary heavy work:** Node's test runner on 64 test files, 16 at once (each test compresses 16 MB, runs a child shell and waits on 8 timers; 64 passed in 17 s), then 16 Python processes compressing 8 MB each.
- **Peak host tasks: 184** (the cgroup's `pids.peak`); memory peak 919 MB.
- 16,000 is about 90 times that. But 16,000 host tasks is about 8,000 guest processes, about 2.7 GiB, so pods above that size would meet the backstop before their memory.

## 4. Can gVisor refuse the `fork` itself?

| mechanism | result |
|---|---|
| `RLIMIT_NPROC` 500 in the spec's `process.rlimits`, the workload as uid 0 | **`fork` failed with `EAGAIN` at 498**; the pod carried on |
| the same, as uid 1000 | `EAGAIN` at 499 |
| the same, threads of one process (uid 1000) | `pthread_create` failed with `EAGAIN` at 499 |
| gVisor's cgroupfs: the workload mounts the pids controller (`mount -t cgroup -o pids`), makes a cgroup with `pids.max` 300 and joins it | **with `CAP_SYS_ADMIN`: `fork` failed at 297**, `pids.current` 300, the pod up. Without it (the default capabilities): the mount is refused |
| the spec's `linux.resources.pids.limit` (300) | runsc sets it on the **host** cgroup only. Nothing is mounted or limited inside (`/proc/self/cgroup` shows the guest's own hierarchy, no cgroupfs mounted). Crossing it killed the sandbox (exit 128 ×2, no OOM, `pids.events` max 1) |

- `RLIMIT_NPROC` is the one that works with no help: gVisor enforces it even on uid 0, and counts threads as well as processes.
- Its limit is **per user**. A root holding `CAP_SETUID` (in the default set) could spread processes over many uids, each with its own count. This follows from Linux semantics; it wasn't run here.
- Raising the hard limit needs `CAP_SYS_RESOURCE`, which the default set lacks.
- So it is a clean, non-fatal limit for an ordinary runaway (a fork loop, a leaky test runner), not a bound against a hostile root.
- A pod-wide bound inside the sandbox would take the cgroupfs controller set up before the workload runs, which today needs `CAP_SYS_ADMIN` in the guest.

## 5. runc

A runc pod with `pids.max` 300: `fork` failed with **`EAGAIN` at 299**. Both containers kept running, no exit events, and `pids.events` shows no kill. That is a real limit, as the plan expects.

## Versions

- gVisor release-20261123.2 (systrap), runc 1.5.2, containerd 2.4.1
- kernel 7.0.0-34-generic; host RAM 15 GB, `threads-max` 112,347

## Not run

- Pods above 2 GiB (worked out from the slopes, as the request asked).
- A real-world process's memory cost: the spawner's processes are minimal, so real workloads reach fewer host tasks per GiB.
- `RLIMIT_NPROC` spread across uids by a root with `CAP_SETUID`.
- The KVM and ptrace platforms; the 4,095-thread limit is systrap's.

## Scripts

`r43/`:
- `spawn.c`: the spawner;
- `lib43.sh`: the pod, the sampler, the guard and the watchdog;
- `run.sh`: one run, sampling at checkpoints and saying what stopped it;
- `parts345.sh`: the backstop, heavy work, the in-sandbox limits and runc.
