Spike 46 results: what a thread costs a service that locks its memory, and what bounds tokio's blocking pool

**Which build is which.** `pamir`, which is pamird, the relay and the registry, the three programs that lock their memory, is linked against glibc 2.28 through cargo-zigbuild (`pamir/justfile`) and runs on the host's own glibc. Only netshim is built for musl, and netshim does not lock its memory. So **the glibc figures below are the services'**. The musl figures bear on netshim only where they are unlocked.

Every part ran on glibc, with the stand-in built the way `pamir` is: cargo-zigbuild against glibc 2.28. It ran on glibc 2.43, the host's, and on glibc 2.28, the oldest a host may have (AlmaLinux 8). Parts 1 to 4 ran on musl too. Part 6, glibc's arenas, was added after the first report.

**Under `mlockall(MCL_CURRENT | MCL_FUTURE)` a thread's whole stack is locked and resident from the moment it starts, used or not.** That held on glibc 2.43, glibc 2.28 and musl, for `std::thread` and for tokio's blocking pool alike.
- **What a thread costs the services (glibc), with arenas left at glibc's default:** at Rust's default stack (2 MiB) each extra thread locks **2,192 kB**. At 256 KiB it locks **400 kB**, and at 64 KiB **208 kB**. That is the stack, 18 kB of guard page, TLS and the thread's own structures, and about **126 kB of the malloc arena** glibc gives each thread.
- **Each arena also counts 64 MiB in `VmLck`**, the address space it reserves. Under `LimitMEMLOCK=infinity` that is harmless.
- **glibc keeps what ended threads held, still locked.** An ended thread's stack goes to glibc's cache for the next, and its arena stays. After eight threads at 256 KiB had ended, 3,108 to 3,216 kB were still locked, as at their peak.
- **On musl (netshim)** there is no arena and no cache: 274 kB at 256 KiB, 2,066 kB at the default, and an ended thread's stack given back.
- **`MCL_ONFAULT`** locks only what a thread touches: 14 to 22 kB on glibc for a thread that does nothing. `VmLck` still counts the whole stack and the arena.
- **The named threads need little stack:** 8 kB for the relay's kind of file work and 16 kB for SQLite statements like pamird's, on glibc 2.43, 2.28 and musl alike.

**glibc's arenas want a setting, and the unit can give it: `Environment=MALLOC_ARENA_MAX=2`.**
- **The ways of giving it agree.** `MALLOC_ARENA_MAX=1` and `GLIBC_TUNABLES=glibc.malloc.arena_max=1` in a unit's `Environment=` did exactly what `mallopt(M_ARENA_MAX, 1)` in the program did, on glibc 2.43 and on 2.28. That held also for a unit run as the relay is, an unprivileged user whose one capability is ambient, which glibc does not treat as a secure exec (`AT_SECURE` 0). So no `unsafe` call is needed.
- **What a thread costs:** 268 kB at 256 KiB with one arena, and 284 kB with two, against 400 kB at glibc's default. Two arenas add 64 MiB to `VmLck` once, not once a thread.
- **What one shared heap costs:** when two threads allocate at the same time, one arena slowed allocation **4 to 14 times**. Two arenas keep the event loop and one other thread apart, so the relay's loop and its output thread never contend. On the stand-in's own work no setting made a measurable difference.
- **Freed memory under the lock:** an arena's freed memory never came back. The kernel refuses `madvise(MADV_DONTNEED)` on locked pages, and that is how glibc gives back a thread arena's memory and what `malloc_trim` uses. Only the main heap can shrink, by `brk` at its top, and only when nothing still in use sits above the freed memory. So each arena keeps its own peak. Four threads that took turns to allocate 16 MiB each left 70 MB locked with an arena each, 21 MB with two arenas, and 4 to 6 MB with one.
- **A finite memlock limit cripples glibc's `malloc`.** Every allocation by a thread other than the main one retried the arena's 64 MiB reservation, which the kernel refused (`EAGAIN`). A lone such thread allocated **300 times slower** (0.11 against 36 M allocations a second), on both versions. That is one more reason the unit's `LimitMEMLOCK=infinity` is not optional.

**`MCL_ONFAULT` does not bring back the stall that recurs, but it brings back a first-run stall for code that has never run.** This held on glibc as on musl.
- **What touched once stays.** In a cgroup held at its memory limit, no page a locked process had touched was read in again, with either set of flags, over 10 to 20 s.
- **The stall the lock prevents:** an unlocked process had its file-backed pages dropped and read back at up to 16 ms a fault, and its stack pages swapped out and read back at up to **22.7 ms** (glibc).
- **A stack page never touched before**, under `MCL_ONFAULT`, faulted in for 1 to 3 µs at the median, and once for 7 to 8 ms.
- **A file-backed page never touched before** cost one disk read per 128 KiB readahead window: up to 10.6 ms a read, 18 to 49 ms for a 4 MiB file. Code that has never run is most often an error path, which is likeliest to run for the first time when something is already wrong.
- **Without `MCL_ONFAULT` the same cost is paid at start:** mapping the 4 MiB file took 16 to 68 ms, and starting a 2 MiB thread under pressure 16 to 21 ms.

**At `TasksMax=16`, a refused thread is `EAGAIN`, and nothing hangs.** This was the same on glibc 2.43, glibc 2.28 and musl, and on glibc as real units with `TasksMax=16` and `LimitMEMLOCK=infinity` together.
- **`std::thread::Builder::spawn`** returns the error.
- **`std::thread::spawn`** panics, and under Pamir's `panic = "abort"` the service dies (`status=6/ABRT`).
- **`spawn_blocking`** past the limit queues on the pool threads already running and completes, as it does past `max_blocking_threads`. It panics only when the OS refuses a thread and no pool thread is alive to take the work. tokio logs nothing when it queues.

**With no `fs`, the only things that start a pool thread are looking up a host name and calling `spawn_blocking` yourself** (tokio's source, and the stand-in on glibc and musl). The stand-in had 2 threads idle and 2 busy: its loop and its named thread. It served 200 connections, wrote files through its thread, took 500 signals and started child processes without starting a pool thread. A host name passed to `connect` or `lookup_host` started one, and fifty lookups at once started one per lookup up to the cap. Each pool thread ended 10 s after its last task.

**`TasksMax=16` stands.** With the settings below, the relay has at most 4 threads and the registry 3.

| | Recommendation | Measured or inferred |
|---|---|---|
| Stack of the named threads | **256 KiB**, set with `thread::Builder::stack_size`, and started with `Builder::spawn` when the program starts | measured (glibc): 284 kB locked each with two arenas, 400 at glibc's default, against 2,192 at Rust's default; their work used 8 to 16 KiB. Inferred: 16 times the deepest use seen |
| Flags to `mlockall` | **`MCL_CURRENT \| MCL_FUTURE`**, without `MCL_ONFAULT` | measured: what `MCL_ONFAULT` saves and what a first touch costs, on glibc and musl. Inferred: the saving is not worth a disk read on a cold path once stacks are small |
| `max_blocking_threads` | **2**, with `thread_stack_size(256 KiB)` | measured: nothing in a service like these reaches the pool; work past the cap waits and completes; on glibc an ended pool thread's stack stays locked. Inferred: two, not one, so that one hung lookup does not hold up all later blocking work |
| `TasksMax=16` | **stands** for the relay and the registry | measured: how a refusal behaves, as real units on glibc. Counted from the design: at most 4 and 3 tasks |
| glibc's arenas | **two**, by **`Environment=MALLOC_ARENA_MAX=2`** in each of the three units | measured: the unit's way works as `mallopt` does, on 2.28 and 2.43 and for the relay's user; what one, two and many arenas cost and keep. Inferred: two rather than one, for the loop and the relay's output thread |

## How it ran

**The stand-in** is one Rust program, `r46/`, with a subcommand for each measurement. It uses tokio **1.54.1** (pinned `=1.54.1`) with Pamir's features, `rt`, `net`, `time`, `io-util`, `sync`, `macros` and `signal`, and `default-features = false`. It builds tokio's current-thread `Runtime` with the explicit builder. tokio's `process` is added under a cargo feature only to check child processes, and SQLite (rusqlite 0.43.0, bundled SQLite 3.54.1) only to measure stack depth. Builds use Pamir's release profile (`lto`, `codegen-units = 1`, `panic = "abort"`), so a panic aborts as it would in Pamir, and the program's code is the size a release's would be.

**The builds:**
- **glibc, as `pamir` is built:** cargo-zigbuild for `x86_64-unknown-linux-gnu.2.28`, through `pamir`'s own `uv` group (`uv run --project pamir --offline --locked --only-group dist`), with uv's environment in the spike's `target/`, so nothing in `pamir/` changed. Its newest symbol is `GLIBC_2.28`, as `just dist` checks. Parts 2 to 6 and the glibc depth use it.
- **glibc, linked against the build machine's glibc** (2.43): part 1's glibc rows. A program's malloc and threads are those of the glibc it runs on, and the 2.28 build repeated part 1's 256 KiB figures exactly (part 6).
- **musl** (`x86_64-unknown-linux-musl`, Rust's bundled musl 1.2.5), as netshim is built: parts 1 to 4.

**What each measure means:**
- **`Rss`** from `/proc/self/smaps_rollup`. Under the lock, everything resident is locked, so `Rss` is the locked, resident memory.
- **`VmLck`** from `/proc/self/status`. It is the size of every locked mapping, resident or not, and is what `RLIMIT_MEMLOCK` is checked against.
- **smaps' `Locked`** is proportional (PSS) and was noisy, so the tables use `Rss`.

**Where each part ran.** This user's hard memlock limit is 8 MiB, and its systemd cannot raise it, so whatever needed an unlimited lock ran in podman containers. All were named `pamir-spike-r46-*`, made from images already on the machine, and removed afterwards.
- **Real units:** two containers booted with systemd as init. One is spike 27's image (systemd 259, glibc 2.43). The other is the AlmaLinux 8 image (systemd 239, glibc 2.28). Both had `--ulimit memlock=-1:-1` and `--cap-add SYS_RESOURCE`. In them, part 3, part 4 and part 6 ran on glibc as transient units with `TasksMax=16` and `LimitMEMLOCK=infinity`, and with `Environment=` for the arena settings.
  - **Without `SYS_RESOURCE`**, systemd 239, as PID 1, set its own memlock limit to 64 MiB and could not raise a unit above it. A unit asking for `infinity` got 64 MiB, and that is how a finite limit's effect on `malloc` was found (part 6).
- **The memory matrix (1)** ran in `ubuntu:26.04` containers.
- **`TasksMax` (3) on musl** ran as units of the user's systemd with 64 KiB stacks, and in containers with `--pids-limit 16` at the default stack.
- **The stand-in (4) on musl** ran as a user unit.
- **Memory pressure (2)** ran on musl in scopes of the user's systemd, and on glibc in `ubuntu:26.04` containers, each with a limit of its own: 64 MiB, or 48 MiB, plus 256 MiB of swap. In each, a hog kept the limit reached. The machine itself was never short: it has 15 GB, with about 7 GB available when checked.

## 1. What a thread costs under the lock

Eight threads at once, each parked after using `touch` bytes of its own stack; the tables give the change per thread. The threads were `std::thread`s with the given stack (`std`), or tasks on tokio's blocking pool with `thread_stack_size` set (`pool`).

**glibc, the three services**, arenas at glibc's default (glibc 2.43 in `ubuntu:26.04`; the 256 KiB row is the same on 2.28, part 6). `Rss` added per thread, kB, with nothing touched / with 32 KiB touched, for `std` threads. The pool's threads cost the same to within 8 kB.

| stack | not locked | `MCL_CURRENT \| MCL_FUTURE` | `\| MCL_ONFAULT` | `VmLck` added, under either | still locked after all eight ended, `MCL_FUTURE`: `std` joined / pool idle |
|---|---|---|---|---|---|
| 64 KiB | 14 / 54 | **208 / 208** | 22 / 46 | 65,616 | 1,572 / 1,680 |
| 256 KiB | 22 / 46 | **400 / 400** | 14 / 58 | 65,808 | 3,108 / 3,216 |
| 1 MiB | 14 / 50 | **1,168 / 1,168** | 22 / 50 | 66,576 | 9,252 / 9,360 |
| Rust's and tokio's default, 2 MiB | 20 / 60 | **2,192 / 2,192** | 22 / 51 | 67,600 | **17,444 / 17,552** |

- **Without `MCL_ONFAULT`, the whole stack is locked when the thread starts.** The thread's stack is mapped after `mlockall`, so `MCL_FUTURE` populates all of it, and using it adds nothing. glibc maps it writable at once.
- **glibc gives each new thread a malloc arena** when the thread first allocates (Rust's thread start does). It reserves 64 MiB of address space, which `VmLck` counts, and the 126 kB above musl's figure is the part it commits, which `MCL_FUTURE` populates and locks. Part 6 limits them.
- **glibc keeps what ended threads held.** It caches ended threads' stacks for reuse (up to 40 MiB by default), and the cached stacks stay locked: glibc releases a cached stack's pages with `madvise(MADV_DONTNEED)`, which the kernel refuses on locked pages (`EINVAL`, seen with `strace`). An ended thread's arena stays too. So the "after" column is the peak.
- **`MCL_ONFAULT` locks only the pages touched.** It does not lower `VmLck`, though, so it is no help under a finite memlock limit.
- **A tokio pool thread costs what a `std::thread` of its stack costs.** tokio passes `thread_stack_size` to `thread::Builder`, and without it Rust's 2 MiB default applies.
- **The current-thread runtime itself** added 8 kB under `MCL_FUTURE` (64 kB on musl), and starts no thread.

**musl, netshim.** netshim does not lock its memory, so for it only the "not locked" column applies. The locked columns show what a thread costs without glibc's arena.

| stack | not locked | `MCL_CURRENT \| MCL_FUTURE` | `\| MCL_ONFAULT` | `VmLck` added, under either |
|---|---|---|---|---|
| 64 KiB, std | 6 / 38 | **82 / 82** | 6 / 44 | 90 |
| 64 KiB, pool | 6 / 45 | **82 / 82** | 12 / 44 | 90 |
| 256 KiB, std | 14 / 38 | **274 / 274** | 14 / 46 | 282 |
| 256 KiB, pool | 14 / 44 | **274 / 274** | 14 / 46 | 282 |
| 1 MiB, std | 6 / 38 | **1,042 / 1,042** | 6 / 46 | 1,050 |
| 1 MiB, pool | 12 / 45 | **1,042 / 1,042** | 6 / 46 | 1,050 |
| Rust's default (2 MiB), std | 6 / 46 | **2,066 / 2,066** | 6 / 38 | 2,074 |
| tokio's default (Rust's, 2 MiB), pool | 14 / 38 | **2,066 / 2,066** | 14 / 46 | 2,074 |

- **The same whole stack is locked at start.** musl maps the stack `PROT_NONE` and then `mprotect`s it writable, and the kernel populates a locked mapping when it becomes writable. The 18 kB above the stack is the guard page, TLS and the thread's own structures.
- **musl gives an ended thread's stack back** once it is joined: 12 kB were left over eight threads. One exception is the pool. After its threads end, one ended thread's stack stays mapped and locked (2,064 kB above the runtime's baseline at the default stack), because tokio keeps the last ended thread's `JoinHandle` to join later (`last_exiting_thread` in `runtime/blocking/pool.rs`). On glibc that stack would be in the cache anyway.

## 2. What `MCL_ONFAULT` changes, and what a first touch costs

**The program's own code.** Under `MCL_CURRENT | MCL_FUTURE` the whole program is locked, used or not.
- **glibc:** the stand-in built as `pamir` is (701 KB, dynamically linked) locked **3,492 kB** at start on glibc 2.43, and 2,220 to 2,440 kB under `MCL_ONFAULT`, about 1,100 kB less. Part of that is `libc.so` and the loader, whose pages the host's other processes share. On AlmaLinux 8 (glibc 2.28) it mapped 9.4 MB at start (`VmLck` 9,372 kB), 3,244 kB of it resident.
- **musl:** the 783 KB static stand-in locked **944 kB**, and 620 kB under `MCL_ONFAULT`, about 320 kB less.
- **Shared once:** a file-backed page is in the page cache once, however many processes map it. So locking all of `pamir`'s code, and the host's `libc.so`, costs one copy per machine for the three services together ("It costs no memory" in the plan). This was inferred, not run on Pamir's binary.

**What a first touch costs.** Each case is one run of `r46 fault`:
- **A new thread's stack:** each frame uses one page, and each page's first touch is timed from the caller, since the prologue's stack probe is what faults it in.
- **A page of code:** a cold 4 MiB file, its cached pages dropped first (`POSIX_FADV_DONTNEED` on that file alone), mapped `PROT_READ | PROT_EXEC` and `MAP_PRIVATE` as a program's code is, and each page read once.
- **Again:** with a wait, both are kept and touched again after it.

There were three kinds of hog, each with the process in a cgroup of its own:
- **none;**
- **anon:** 128 MiB written over and over under a 64 MiB limit, which swaps itself, at memory PSI of 1 to 4% "some";
- **file:** a 512 MiB file read over and over, which churns the cgroup's page cache and keeps the disk busy.

There was also a heavier case: a 48 MiB limit, a 192 MiB anon hog and a 2 MiB stack, at PSI of about 5%. The disk is a virtual one (QEMU, not rotating), swap is a file on the same disk, `swappiness` is 60, and MGLRU is on. Each case ran once.

**A first touch, 256 KiB stack (48 pages used), 4 MiB file (1,024 pages).** Each cell is glibc (the 2.28 build, on 2.43) / musl:

| hog | flags | thread start, ms | stack pages, µs: median, max | mapping the file, ms | file pages: total, max per fault, ms |
|---|---|---|---|---|---|
| none | `MCL_FUTURE` | 0.27 / 0.29 | 0.4, 33 / 0.7, 85 (already resident) | **16.15 / 18.95** (it reads the file) | 0.08, 0.0005 / 0.08, 0.0004 |
| none | `\| MCL_ONFAULT` | 0.05 / 0.06 | 1.8, 5.2 / 1.6, 4.7 | 0.01 / 0.01 | **19.50, 0.91 / 18.08, 0.70** |
| none | not locked | 0.06 / 0.06 | 2.1, 8.1 / 1.3, 4.3 | 0.01 / 0.01 | 19.20, 0.76 / 19.32, 1.05 |
| anon | `MCL_FUTURE` | **0.62 / 6.28** | 0.9, 1.4 / 0.3, 0.5 | **63.54 / 43.57** | 0.08, 0.008 / 0.06, 0.0005 |
| anon | `\| MCL_ONFAULT` | 0.06 / 0.10 | 1.4, 12 / 1.4, 30 | 0.02 / 0.01 | **39.36, 7.94 / 37.79, 8.37** |
| anon | not locked | 0.06 / 0.06 | 1.3, 3.8 / 1.2, 8.1 | 0.01 / 0.01 | 49.18, 13.89 / 58.99, 9.70 |
| file | `MCL_FUTURE` | 0.24 / 0.16 | 0.2, 4.4 / 0.5, 0.8 | **26.94 / 21.68** | 0.08, 0.03 / 0.11, 0.02 |
| file | `\| MCL_ONFAULT` | 0.11 / 0.10 | 1.4, 17 / 3.1, 43 | 0.02 / 0.01 | **26.81, 3.51 / 39.13, 3.89** |
| file | not locked | 0.06 / 0.11 | 2.0, 21 / 3.1, 90 | 0.02 / 0.01 | 20.86, 1.40 / 39.41, 4.59 |

Each file read took 32 faults over 100 µs, one for each 128 KiB of readahead. The rest found their page already read.

**Touched, then kept beside the hog, then touched again** (glibc / musl):

| hog, wait | flags | stack pages again: total / max | file pages still resident | file pages again: total / max |
|---|---|---|---|---|
| anon, 10 s | `\| MCL_ONFAULT` | 0.03 ms, 1.0 µs / 0.03 ms, 1.5 µs | 1,024 / 1,024 of 1,024 | 0.05 / 0.06 ms |
| anon, 10 s | not locked | **2.76 ms, 0.59 ms / 3.68 ms, 0.79 ms** (6 pages read from swap) | **0 / 0** | **44.36 ms, 7.96 ms / 53.14 ms, 9.74 ms** |
| file, 10 s | `\| MCL_ONFAULT` | 0.03 / 0.02 ms | 1,024 / 1,024 | 0.13 / 0.07 ms |
| file, 10 s | not locked | 0.03 / 0.02 ms | 1,024 / 1,024 (the reader's own pages went first) | 0.09 / 0.04 ms |
| heavy anon, 20 s, 2 MiB stack (384 pages) | `MCL_FUTURE` | 0.30 / 0.22 ms | 1,024 / 1,024 | 0.11 / 0.07 ms |
| heavy anon, 20 s | `\| MCL_ONFAULT` | 0.23 / 0.19 ms | 1,024 / 1,024 | 0.07 / 0.10 ms |
| heavy anon, 20 s | not locked | **48.63 ms, 22.66 ms / 38.11 ms, 10.50 ms** (54 and 52 pages over 100 µs) | **0 / 0** | **37.73 ms, 6.00 ms / 67.56 ms, 15.63 ms** |

The heavy case's first touches (glibc / musl):
- **`MCL_FUTURE`:** starting the 2 MiB thread took **16.07 / 21.47 ms**, and mapping the file 49.21 / 68.49 ms.
- **`MCL_ONFAULT`:** thread start 0.11 / 0.05 ms. Its first stack touches took 20.40 / 9.31 ms in all, **one page 7.38 / 8.26 ms**. The file's first reads took 47.90 / 36.89 ms, up to 10.61 / 7.27 ms a read.
- **Not locked:** the first stack touches took 11.42 / 16.34 ms, up to 5.09 / 5.52 ms a page.

**What this says** (the same on both builds):
- **The recurring stall is what the lock prevents, and `MCL_ONFAULT` keeps it away.** A page touched once is locked from then on, and none was read in again.
- **A never-touched stack page costs what any new anonymous memory costs.** It needs a free page and no read: microseconds, and milliseconds while the cgroup reclaims. `MCL_FUTURE` pays the same at the thread's start, for all its pages at once (16 to 21 ms under heavy pressure). So for stacks, `MCL_ONFAULT` moves the cost; it does not add one.
- **A never-touched page of code costs a disk read.** That is the stall the lock is there to remove, once for each 128 KiB window. Here it was up to 10.6 ms a read, on a fast virtual disk and in a cgroup whose swap I/O was the only contention. On a machine short of memory as a whole, that read waits behind the machine's own swapping; that was not run. A service's untouched code is mostly the paths it has not needed yet, error handling first among them, which is what runs when something has gone wrong.

## 3. At `TasksMax=16`

Each case is one unit with `TasksMax=16`; each blocking task sleeps 200 ms; `held` named threads sleep through the run, standing for the service's own threads.
- **glibc:** system units with `LimitMEMLOCK=infinity` as well, on systemd 259 with glibc 2.43, and on systemd 239 with glibc 2.28.
- **musl:** units of the user's systemd with 64 KiB stacks, then containers with `--pids-limit 16` at the default stack.

Under `MCL_CURRENT | MCL_FUTURE` the results were the same on all three, case for case, unless the table says otherwise:

| case | what happened |
|---|---|
| `std::thread`s, one after another, 64 KiB or default stacks | 15 started (16 tasks with the main thread). The 16th `Builder::spawn` returned `Err`: `Resource temporarily unavailable (os error 11)`, kind `WouldBlock` |
| then `std::thread::spawn` | panicked, `failed to spawn thread: Os { code: 11, … }`; under `panic = "abort"` the unit ended `Result=signal`, `status=6/ABRT` |
| 30 × `spawn_blocking`, cap 512 (tokio's default), none held | every call returned at once. 15 pool threads started, and the OS refused the rest, which queued. **30 of 30 completed** in 0.41 to 0.44 s; peak 16 threads |
| the same, 14 held | one pool thread; 30 of 30 in 6.00 s |
| the same, **15 held** | the first `spawn_blocking` panicked: `OS can't spawn worker thread: Resource temporarily unavailable (os error 11)`, at the caller's line. Aborted, `status=6/ABRT` |
| 30 × `spawn_blocking`, `max_blocking_threads(4)` | 4 pool threads; 30 of 30 in 1.60 s; peak 5 |
| the same, 13 held | 2 pool threads, as the limit allowed; 30 of 30 in 3.01 s |
| the settings recommended (glibc): 256 KiB, `max_blocking_threads(2)`, the relay's one thread held, one arena | 2 pool threads; 30 of 30 in 3.00 s; peak 4 |
| no `TasksMax`, an 8 MiB memlock limit, default stacks, pool | glibc 2.43 and musl: 2 or 3 pool threads, the next refused with the same `EAGAIN`, its stack passing the lock limit; 30 of 30 in 2.0 to 3.0 s. **glibc 2.28 on AlmaLinux 8: `mlockall` itself failed, `ENOMEM`**, the process already mapping more than 8 MiB at start |
| the same, `std::thread` | glibc 2.43 and musl: `Builder::spawn` returned `EAGAIN` at the 3rd or 4th, `std::thread::spawn` panicked. glibc 2.28: `mlockall` failed |

- **The source agrees** (`runtime/blocking/pool.rs`, 1.54.1). At the cap, work queues. When a spawn fails with `WouldBlock` and a pool thread is alive, work queues. Any other failure, or `WouldBlock` with no pool thread alive, becomes a panic in `spawn_blocking`.
- **Nothing ever hung.** No case queued work with no thread to run it.
- **A memlock limit too small** refuses a thread as `TasksMax` does, or refuses the lock itself where the program already maps more than the limit. That is a second reason the unit's `LimitMEMLOCK=infinity` is not optional, and part 6 adds a third.

## 4. What starts a pool thread

**From tokio's source (1.54.1).** With `rt`, `net`, `time`, `io-util`, `sync`, `macros` and `signal`, and without `fs` and `io-std`, the blocking pool is reached from two places:
- `net/addr.rs`, when `ToSocketAddrs` is given a host name that is not an address. That covers `TcpStream::connect`, `TcpListener::bind`, `UdpSocket::bind`/`connect`/`send_to` and `lookup_host` given `"name:port"` or `("name", port)`. An address, `"127.0.0.1:80"`, or a `SocketAddr` is resolved at once.
- a `spawn_blocking` of the program's own.

`signal` uses a socket pair registered with the event loop, and `process` reaps children on `SIGCHLD` through it, so neither starts a thread. `fs`, `io-std` (`stdin`/`stdout`) and `process` on Windows would. Among the crates `pamir/Cargo.lock` already holds, hyper-util's `GaiResolver`, which a client given a URL with a host name uses, calls `spawn_blocking`. tonic, h2, hyper and tower start no threads of their own, so tonic over a unix socket with its own connector reaches no pool. Neither does signal-hook-registry, which `signal` brings in. That is from their source, not run.

**The stand-in.** One event loop listened on a unix socket, ticked a 1 s timer and handled `SIGHUP` and `SIGTERM`. One named thread ("writer", 256 KiB) did its file work with `std::fs`, handed over a channel and answered over a oneshot. It ran as a unit with `TasksMax=16` and `MCL_CURRENT | MCL_FUTURE`, with `max_blocking_threads(4)` and tokio's default keep-alive.
- **glibc:** the 2.28 build with `process`, as a system unit with `LimitMEMLOCK=infinity`. It ran on glibc 2.43 twice under each arena setting, and on 2.28 once.
- **musl:** as a user unit.

Its threads were sampled every 10 ms through each phase. Every glibc run and the musl run saw the same:

| phase | most threads seen |
|---|---|
| idle, 3 s | **2** (the loop, `writer`) |
| 200 connections × 500 echoes | 2 |
| 50 connections × 200 writes through `writer` | 2 |
| 500 `SIGHUP`s | 2 |
| all three at once | 2 |
| `TcpStream::connect("127.0.0.1:1")` | 2 |
| `lookup_host(("127.0.0.1", 0))` | 2 |
| child processes, three times (`tokio::process`, with the feature) | 2 |
| `TcpStream::connect("localhost:1")` | **3**: one `tokio-rt-worker`, still there after the call, gone 11 s later |
| 50 × `lookup_host(("localhost", 0))` at once | **6**: four pool threads, the cap |

**Locked at the end, with six threads:**

| run | resident | `VmLck` |
|---|---|---|
| musl | 2.7 MB | 2.7 MB |
| glibc 2.43, arenas at the default | 7.0 to 8.2 MB | 334 to 335 MB |
| glibc 2.43, one arena | 6.0 MB | 6.0 MB |
| glibc 2.43, two arenas | 6.0 to 6.5 MB | 71 MB |
| glibc 2.28, default | 6.8 MB | 342 MB |

The client's times were the same under every setting, within the spread between runs: 0.34 to 0.50 s for the echoes and 0.47 to 0.53 s for everything at once.

Pool threads are named `tokio-rt-worker` unless `thread_name` is set. A lookup of `localhost` loaded no NSS module on glibc 2.43 (`hosts: files dns`, which glibc has built in since 2.34). On 2.28 (`hosts: files dns myhostname`) it loaded `libnss_files`, whose code is then locked with the rest. Whether a host's other modules start threads was not run.

**How deep the named threads go.** Each piece of work ran on a thread with an 8 MiB stack and no lock; what of that stack was resident afterwards is the deepest it went. A thread doing nothing measured 8 kB (TLS and the top frames), and 64 KiB used on purpose read 72 kB, which checks the measure.

| work | stack resident afterwards: glibc 2.43, glibc 2.28 (the 2.28 build), musl |
|---|---|
| nothing | 8, 8, 8 kB |
| 64 KiB, on purpose | 72, 72, 72 kB |
| file work like the relay's output thread: a FIFO read into the heap, appended to a file, `sync_data`, a rename, a failed open formatted, a directory listed, 100 rounds | **8, 8, 8 kB** |
| SQLite like pamird's: WAL, `synchronous=FULL`, a table and an index, 1,000 inserts of a 6 KB JSON spec in one transaction, an update, a select with a subquery, `json_extract` and `ORDER BY`, an `ALTER TABLE`, a delete, `VACUUM` | **16, 16 kB**; not built for musl, as there is no musl C compiler here |

## 5. The budget

Counted from the plan's design and the settings recommended here. The thread counts are inferred from the design. The costs are measured on glibc under `MCL_CURRENT | MCL_FUTURE` (parts 1 and 6). Each figure is given with two arenas, the recommendation, and with arenas at glibc's default in brackets.

| | the relay | the registry | pamird |
|---|---|---|---|
| the event loop (the main thread; its stack grows as used) | 1 | 1 | 1 |
| named threads | 1: container output | 0 | 2: the control and the worker databases |
| pool threads, as designed | 0: it dials addresses and unix sockets, and forwards DNS to addresses | 0: its only peer is containerd's socket | 0 on one machine; one while a host name is looked up, if a node dials by name |
| pool threads at most, `max_blocking_threads(2)` | 2 | 2 | 2 |
| **tasks at most** | **4** | **3** | **5** |
| `TasksMax` | 16 | 16 | infinity |
| locked by its named threads, 256 KiB stacks | **about 400 kB** (400): the first thread beyond the loop brings the second arena | **0** | **about 690 kB** (800) |
| locked by the pool, once two blocking tasks have run at once | about 570 kB (800), kept after they end, in glibc's stack cache | about 670 kB (800): its first pool thread brings the second arena | about 570 kB (800) |
| `VmLck` added by arenas | 64 MiB once (64 MiB for each thread, up to 3) | 64 MiB once, when a pool thread first runs (up to 2) | 64 MiB once (up to 4) |
| the same threads at Rust's and tokio's defaults, arenas at the default | 2,192 kB, and 2,192 kB for each pool thread, up to 15 under `TasksMax` (33 MB), kept | 0, and up to 33 MB, kept | 4,384 kB, and with no `TasksMax` up to 512 pool threads: about 1.1 GiB locked, kept |

What each arena holds at its peak stays locked as well. With two arenas there are two such peaks, the main heap's and the other threads' together (part 6).

Against what each already locks (the relay 1.3 MB idle, spike 31; a pamird of 5 MB, spike 5), 256 KiB stacks keep the relay's named thread to under a third of its idle lock. The defaults would have more than doubled it. On glibc, what the pool reaches it keeps, so its cap is a cap on locked memory for the program's life.

## 6. glibc's arenas

glibc's `malloc` gives threads arenas of their own so that they do not contend for one lock: by default up to eight times the cores. A thread gets one on its first allocation, the arena reserves 64 MiB of address space, and an ended thread's arena passes to the next thread. The main thread's arena is the main heap, which grows and shrinks by `brk`. Every case here is a unit with `TasksMax=16` and `LimitMEMLOCK=infinity`, unless it says otherwise. They ran on systemd 259 with glibc 2.43 and on systemd 239 with glibc 2.28, with the 2.28 build, under `MCL_CURRENT | MCL_FUTURE`.

**The setting, four ways.** Eight threads with 256 KiB stacks, as `std::thread`s and as the pool's:

| arenas | given by | `Rss` per thread, kB: 2.43, 2.28 | `VmLck` per thread, kB |
|---|---|---|---|
| glibc's default | nothing | 400, 400 | 65,808 |
| one | `mallopt(M_ARENA_MAX, 1)`, first thing in `main` | 268, 268 | 272 |
| one | `Environment=MALLOC_ARENA_MAX=1` | 268, 268 | 272 |
| one | `Environment=GLIBC_TUNABLES=glibc.malloc.arena_max=1` | 268, 268 | 272 |
| two | `Environment=MALLOC_ARENA_MAX=2` | 285, 284 | 8,464: one arena of 64 MiB over eight threads |

- **The three ways of asking for one arena** gave the same result in every case on both versions: the costs above, freed memory, the stand-in's locked total.
- **They held for the relay's identity too.** Run as an unprivileged user whose one capability, `CAP_SYS_RESOURCE`, is ambient, with `NoNewPrivileges=yes`, as the relay's unit runs it, the process was not a secure exec (`AT_SECURE` 0 in its auxiliary vector), and both variables took effect, 268 kB a thread. Without either, 400 kB.
- **One arena brings a glibc thread to musl's cost.** The 268 kB is the stack and its 18 kB, with no arena. glibc's cache of ended threads' stacks remains: eight pool threads at 256 KiB still left 2.1 MB locked once idle, against 3.2 MB with their arenas.

**Freed memory under the lock.** Each thread allocated 16 MiB in 16 KiB blocks (below the size glibc maps on its own), and freed it, while the thread lived. The threads met at barriers, which allocate nothing. Then `malloc_trim(0)` asked glibc to give back what was free anywhere. Totals in kB:

| case | allocated | freed | after `malloc_trim` | threads joined |
|---|---|---|---|---|
| 4 threads, an arena each, 2.43 | 70,264 | **70,264** | 70,176 | 70,256 |
| 4 threads, an arena each, 2.28 | 70,028 | **70,028** | 69,936 | 70,016 |
| 4 threads, one arena, 2.43 (each of the three ways) | 70,192 | **70,192** | 70,164 | 70,116 |
| 4 threads, one arena, 2.28 (each of the three ways) | 69,960 | **4,352** | 4,224 | 4,304 |
| 1 thread, its own arena, 2.43 / 2.28 | 20,176 / 19,940 | 20,176 / 19,940 | 20,088 / 19,848 | 20,204 / 19,964 |
| 1 thread, one arena, 2.43 / 2.28 | 20,112 / 19,868 | 20,112 / **3,548** | 20,084 / 3,420 | 20,072 / 3,536 |
| not locked: 4 threads, an arena each, 2.43 / 2.28 | 68,160 / 67,972 | 2,984 / 2,796 | 2,980 / 2,792 | 3,116 / 2,928 |
| not locked: 4 threads, one arena, 2.43 / 2.28 | 68,248 / 68,008 | 68,256 / 2,464 | 2,588 / 2,316 | 2,720 / 2,452 |

- **A thread's own arena never gave back under the lock**, on either version. Unlocked, it gave back at the free. glibc shrinks a thread's arena with `madvise(MADV_DONTNEED)`, and the kernel refuses that on locked pages.
- **`malloc_trim` gave back nothing under the lock.** `strace` showed its `madvise` calls failing `EINVAL`.
- **The main heap shrinks by `brk`**, which works under the lock, but only from its top: on 2.28 that freed everything, and on 2.43 nothing. On 2.43, `strace` showed the freed 2 MiB of a smaller run lying below a few kB still in use, so `brk` could not reach it, and `malloc_trim`'s `madvise` of it failed. Which way it goes is a matter of what else the program allocated last, so the main heap's peak should be counted as staying too.

**Threads taking turns.** Four threads, all alive, took turns to allocate 16 MiB and free it. kB locked after each turn:

| arenas | after turn 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| glibc's default, 2.43 | 21,392 | 37,688 | 53,984 | **70,280** |
| glibc's default, 2.28 | 21,156 | 37,452 | 53,748 | **70,044** |
| one, 2.43 | 5,856 | 5,856 | 5,856 | **5,856** |
| one, 2.28 | 4,368 | 4,368 | 4,368 | **4,368** |
| two, 2.43 | 4,712 | 4,748 | 21,048 | **21,048** |
| two, 2.28 | 20,764 | 20,800 | 20,800 | **20,816** |

With an arena each, every thread's peak stays locked and they add up. With one arena, each turn reused the last one's freed memory. With two, the peaks of at most two arenas stay.

**What one heap costs.** `churn`: each thread replaces random blocks in a working set of 1,024 as fast as it can, for 2 s; median of three runs, millions of allocations a second for all threads together. Blocks up to 1,032 bytes are served from a cache of each thread's own; larger ones go to its arena, under the arena's lock. With two arenas the main thread was one of the threads, as a service's loop is, so that it kept the main heap.

| blocks | threads | glibc 2.43: an arena each / one / two | glibc 2.28: an arena each / one / two |
|---|---|---|---|
| 16 to 512 B | 1 | 69.1 / 71.0 / — | 36.7 / 35.9 / — |
| 16 to 512 B | 2 | 138.5 / **36.2** / 142.5 | 70.7 / **10.9** / 71.1 |
| 16 to 512 B | 4 | 256.6 / 21.8 / 95.8 | 140.8 / 6.9 / 44.9 |
| 16 to 512 B | 8 | 456.1 / 21.3 / 54.7 | 221.9 / 6.4 / 18.8 |
| 16 B to 4 KiB | 1 | 9.9 / 10.1 / — | 9.0 / 8.6 / — |
| 16 B to 4 KiB | 2 | 20.3 / **1.5** / 20.8 | 17.4 / **1.5** / 18.1 |
| 16 B to 4 KiB | 4 | 39.9 / 1.0 / 11.5 | 35.2 / 0.9 / 10.3 |
| 16 B to 4 KiB | 8 | 63.7 / 0.7 / 3.0 | 56.5 / 0.7 / 3.9 |

- **One thread alone** costs the same under every setting.
- **Two threads allocating at once on one arena** ran 4 to 6.5 times slower with small blocks and 12 to 14 times slower with larger ones.
- **Two arenas** let the loop and one other thread allocate as fast as with an arena each. They slow only when three or more threads allocate at once, on the second arena.
- **This is the worst case**, threads doing nothing but allocate. On the stand-in's own work, a loop serving 200 connections while its writer thread wrote, the client's times were the same under all three settings (part 4).

**A finite memlock limit.** A unit whose limit was 64 MiB, where systemd 239 put it (see "How it ran"), with arenas at glibc's default:
- **A lone thread other than the main one** allocated at **0.11 M** a second, against 35.7 to 37.4 without the limit, on glibc 2.28 and 2.43 alike.
- **Why:** under the user's 8 MiB limit, `strace` showed glibc trying to reserve a new arena over and over, `mmap` of 128 MiB and then 64 MiB, each refused `EAGAIN`, about 15,000 times in a second.
- **The main thread, which needs no new arena,** was not slowed. Two threads, the main one among them, reached 42 to 50 M a second whatever the arena setting.

So a finite limit does not only end the program at the allocation that crosses it ("Three programs" in the plan): before that, it makes every other thread's `malloc` hundreds of times slower.

## Recommendations

The figures quoted are glibc's, which the three services are, unless they say otherwise.

**1. The named threads' stack: 256 KiB.** Give it with `thread::Builder::new().name(…).stack_size(256 * 1024)`, and start each thread with `Builder::spawn` when the program starts, so a refusal is an error at start, not a panic.
- *Measured:* on glibc each thread locks 284 kB with two arenas (recommendation 5) and 400 kB with arenas at the default, against 2,192 kB at Rust's default. The relay's kind of file work used 8 kB of stack and SQLite statements like pamird's 16 kB, on glibc 2.43 and 2.28.
- *Inferred:* 256 KiB is 16 times the deepest use seen. That leaves room for SQLite statements deeper than those run here, for a panic's message and for future code. An overflow hits the guard page, and Rust reports it and aborts, so a stack too small would show as a crash and a restart, not as corruption. 64 KiB (208 kB locked with the default arenas) would save 192 kB a thread for four times the deepest use; at 1.3 MB idle for the relay the saving is not worth that margin.

**2. The flags to `mlockall`: `MCL_CURRENT | MCL_FUTURE`, without `MCL_ONFAULT`.**
- *Measured:* with 256 KiB stacks and two arenas, threads cost 284 kB each under these flags, so threads are no reason to add `MCL_ONFAULT`. `MCL_ONFAULT` does not lower `VmLck`, so it does not ease a finite limit either. In return, it leaves each page never touched to fault in when first used, on glibc and musl alike. That was microseconds for a stack page, and for code a disk read of up to 10.6 ms per 128 KiB in a cgroup at its limit. A page touched once was never read in again under either set of flags.
- *Inferred:* what `MCL_ONFAULT` would save at start is the code never run, about 1,100 kB for the glibc stand-in, its shared libraries included. For `pamir` (3.5 to 4.4 MB) it is at most its size and the host's `libc.so`, once per machine, since three processes of one file share its pages. The cost is a disk read the first time an untouched path runs, which is most often an error path on a machine already in trouble. That is the stall the plan locks memory to avoid, so the saving does not pay for it.

**3. `max_blocking_threads`: 2, with `thread_stack_size(256 * 1024)`**, and `thread_name("pamir-blocking")` so that one shows when it runs.
- *Measured:* nothing a service like these does under load reached the pool, on glibc or musl. Only a host name looked up did. Blocking work past the cap waited and completed. On glibc each pool thread locks 285 kB at 256 KiB with two arenas, and 2,192 kB at tokio's default with default arenas, and **its stack stays locked after it ends**, in glibc's cache. So the stack size matters as much as the cap, and the cap bounds what the pool holds for the program's life.
- *Inferred:* with tokio's default cap of 512 and no `TasksMax`, as for pamird, a flood of blocking work could lock about 1.1 GiB and keep it. Two, not one, so that one lookup that hangs on a resolver's timeouts does not hold up every later blocking call. More than two buys nothing these services should need. The relay then has at most 4 tasks, and no pool thread is refused with none alive, the one case that panics.

**4. `TasksMax=16`: it stands** for the relay and the registry.
- *Measured:* a refusal at the limit is `EAGAIN`, the same on glibc 2.43, 2.28 and musl, and on glibc as real units with `LimitMEMLOCK=infinity` beside `TasksMax=16`. It is an error from `Builder::spawn`, a wait for `spawn_blocking` while a pool thread lives, and a panic only from `std::thread::spawn` or from `spawn_blocking` with no pool thread alive. Nothing hangs.
- *Inferred from the design:* the relay has at most 4 tasks and the registry 3, which leaves 12 and 13 spare. Neither starts a child process, which would count. A lower limit would not make a refusal any likelier to be noticed. pamird keeps `TasksMax=infinity`, as its unit has it, and its pool cap of 2 is what bounds its threads.

**5. glibc's arenas: two, with `Environment=MALLOC_ARENA_MAX=2` in each of the three units.**
- *Measured, the way:* the unit's variable did on glibc 2.28 and 2.43 exactly what `mallopt(M_ARENA_MAX, n)` in the program did. That held under the relay's own identity too, a user of its own with one ambient capability. `GLIBC_TUNABLES=glibc.malloc.arena_max=n` did the same. So the setting needs no `unsafe` call into `libc`. It applies only under the unit: run by hand, the program gets glibc's default arenas, which costs memory and breaks nothing. netshim, on musl, needs nothing.
- *Measured, the number:* with arenas at glibc's default, each thread locks 126 kB of arena and 64 MiB of `VmLck`, and each arena's peak stays locked for good: four threads taking turns at 16 MiB left 70 MB locked. One arena brings a thread to 268 kB and let each turn reuse the last one's memory. But when two threads allocate at once it slowed allocation 4 to 14 times. Two arenas cost one arena once (about 130 kB and 64 MiB of `VmLck`), 284 kB a thread. They keep the loop and one other thread from ever sharing a lock, and kept the turns to two peaks.
- *Inferred:* two, because the relay is exactly a loop and an output thread. The plan has that thread copying output at full speed at times, and with one arena every allocation either made then would wait on the other's lock. pamird's two database threads and its pool share the second arena, where they rarely allocate at once. One arena would save about 130 kB once, and one arena's peak. A thread's arena never gives memory back under the lock, so a named thread that allocates a large buffer for a moment keeps it locked: the named threads should reuse their buffers.
- *`mallopt` instead:* the same effect from inside the program, whatever starts it, for one `unsafe` call before any thread starts. The planner may prefer it if running by hand should match the unit. The measurements do not choose between the two.

## Edits the plan would need

In `docs/plans/pamir.md`, as text; the plan is not edited.

**(a) "Three programs", the paragraph "systemd's watchdog ends a program that hangs".** Replace:

> So each of the three locks its memory in RAM
> (`mlockall`, with the unit's `LimitMEMLOCK=infinity`): megabytes for
> each as a rule, tens for a registry or a pamird with thousands of
> images or pods, and the relay's 450 MB only at its caps.

with:

> So each of the three locks its memory in RAM
> (`mlockall` with `MCL_CURRENT` and `MCL_FUTURE`, and the unit's
> `LimitMEMLOCK=infinity`): megabytes for
> each as a rule, tens for a registry or a pamird with thousands of
> images or pods, and the relay's 450 MB only at its caps. A page is
> resident from the moment it is mapped, a thread's whole stack among
> them ("Language and footprint"). `MCL_ONFAULT` would lock a page only
> once it is touched, and leave code never yet run to be read from disk
> the first time it runs: up to 10 ms a read in a cgroup at its limit,
> for paths that most often run first when something has gone wrong
> (spike 46).

and in the same paragraph replace:

> The unit's
> limit is not optional. Under the usual one of 8 MiB the lock is taken,
> and the relay then dies at the allocation that passes it, near 1,500
> connections, so install sets the limit and checks it took.

with:

> The unit's
> limit is not optional. Under the usual one of 8 MiB the lock is taken,
> and the relay then dies at the allocation that passes it, near 1,500
> connections. Before that, a thread whose stack would pass it is
> refused, and glibc's `malloc` in any thread but the first tries for
> an arena the limit refuses on every allocation, which made it 300
> times slower (spike 46). Where the program already maps more than the
> limit, the lock itself is refused. So install sets the limit and
> checks it took.

**(b) "Each unit is confined to what its program does", the first bullet.** Replace:

> Each has a few threads, and its unit lets it no
> more than a few tasks (`TasksMax=`).

with:

> The relay has two threads and the registry one, and
> each at most two of tokio's for blocking work ("Language and
> footprint"), so its unit lets it no more than 16 tasks (`TasksMax=`).
> A thread the limit refuses fails the program's start, and never
> panics later (spike 46).

**(c) "Language and footprint": after the paragraph that begins "Kernel loopback carries the same stream", insert:**

> **One event loop, and a thread only where this plan names one.**
> pamird, the relay, the registry and netshim each run tokio's
> current-thread runtime, built by hand rather than by `#[tokio::main]`,
> with the features `rt`, `net`, `time`, `io-util`, `sync`, `macros` and
> `signal`, and not `fs`. The other threads are the relay's for what
> containers print and one for each of pamird's two databases ("Pamir
> keeps what each container prints", "Pods"). They talk to the loop over
> channels and do their file work with `std::fs`. Under the lock a
> thread's whole stack is resident from its start ("systemd's watchdog
> ends a program that hangs"): 2 MiB at Rust's default. So each of these
> threads is given 256 KiB, where their work used 16 KiB at most,
> SQLite's included. tokio's blocking pool is capped at two threads of
> 256 KiB (`max_blocking_threads`, `thread_stack_size`). Without `fs`,
> only a host name looked up or a `spawn_blocking` reaches it, and a
> stand-in that listened, ticked, took signals and wrote through its
> thread under load never started one. Blocking work past the cap waits
> its turn and completes. So the relay is at most four threads, the
> registry three and pamird five, and spike 5's single thread for pamird
> predates its databases'. A thread refused by `std::thread::spawn`, or
> a `spawn_blocking` refused with no pool thread alive, panics and the
> program aborts. So each thread is started with `Builder::spawn` at the
> program's start, where a refusal fails the start (spike 46).
>
> **glibc's malloc is held to two arenas.** `pamir` runs on the host's
> glibc, which gives each thread a heap of its own, an arena: 126 kB
> more locked for each thread and 64 MiB counted against the memlock
> limit. Under the lock an arena never gives back what it freed, since
> the kernel refuses the call glibc gives it back with, so each arena's
> peak stays locked for good. Each unit sets `MALLOC_ARENA_MAX=2`
> (`Environment=`): the event loop keeps the main heap and every other
> thread shares one arena. A thread of 256 KiB then locks 284 kB, against
> 400 kB, and the loop and the relay's output thread never wait on each
> other's allocations, which on one shared arena ran four to fourteen
> times slower when both allocated at once (spike 46).

**(d) "Spikes", a new item after 45:**

> 46. **What a thread costs under the lock, and what bounds tokio's
>     blocking pool.** A stand-in on tokio 1.54.1's current-thread
>     runtime with the plan's features, built against glibc 2.28 as
>     `pamir` is and for musl as netshim is, run on glibc 2.43 and 2.28,
>     as units of systemd 259 and 239 with `TasksMax=16` and
>     `LimitMEMLOCK=infinity`:
>
>     | Each thread beyond the loop, locked | Rust's default, 2 MiB | 1 MiB | 256 KiB | 64 KiB |
>     |---|---|---|---|---|
>     | glibc, `MCL_CURRENT \| MCL_FUTURE`, glibc's arenas | 2,192 kB | 1,168 | 400 | 208 |
>     | glibc, `MALLOC_ARENA_MAX=2` | | | 284 | |
>     | glibc, `MALLOC_ARENA_MAX=1` | | | 268 | |
>     | glibc, with `MCL_ONFAULT` | 14 to 22 kB | | | |
>     | musl, `MCL_CURRENT \| MCL_FUTURE` | 2,066 kB | 1,042 | 274 | 82 |
>
>     A thread of tokio's blocking pool costs what a `std::thread` of
>     its stack does. The whole stack is locked when the thread starts,
>     used or not. glibc keeps an ended thread's stack, locked, for the
>     next, and with its arenas at the default each thread's arena, which
>     counts 64 MiB against the memlock limit. Under the lock no arena
>     gave back what was freed in it (`madvise` refused, and
>     `malloc_trim` with it), and the main heap only by `brk` from its
>     top: four threads taking turns at 16 MiB left 70 MB locked with an
>     arena each, 21 MB with two, and 4 to 6 MB with one. Two threads
>     allocating at once on one arena ran 4 to 14 times slower; on two,
>     the main thread and one other ran as fast as with an arena each.
>     `MALLOC_ARENA_MAX` and `GLIBC_TUNABLES` in the unit did what
>     `mallopt` did, for the relay's user and capability too. Under a
>     memlock limit of 64 MiB, a thread other than the main one
>     allocated 300 times slower, glibc retrying an arena on every call.
>
>     In a cgroup of 48 or 64 MiB that a hog kept at its limit, nothing
>     touched once was read in again under the lock, either way.
>     Unlocked, a stand-in's file-backed pages were dropped and read back
>     at up to 16 ms a fault, and its stack pages swapped out and read
>     back at up to 23 ms. Under `MCL_ONFAULT`, a stack page's first
>     touch took 1 to 3 µs, and once 8 ms. A page of a 4 MiB file mapped
>     as code is took a read of up to 11 ms for each 128 KiB, 18 to
>     49 ms for all of it. Without `MCL_ONFAULT` the cost moves to the
>     start: mapping the file took 16 to 68 ms, and starting a 2 MiB
>     thread 16 to 21 ms.
>
>     At 16 tasks, a refused thread is `EAGAIN`: `Builder::spawn`
>     returns it and `std::thread::spawn` panics. `spawn_blocking` past
>     the limit queues on the pool's threads and completes, as it does
>     past `max_blocking_threads`, and panics only when no pool thread
>     is alive to take it. Nothing hung.
>
>     Idle and busy (200 connections, file writes through its thread,
>     500 signals, a child process), the stand-in held its loop and its
>     one thread. Only a host name looked up started a pool thread, one
>     for each lookup at once up to the cap, and each was gone 10 s
>     later. File work like the relay's used under 8 KiB of stack, and
>     SQLite statements like pamird's 16 KiB.
>
>     Not run: a machine short of memory as a whole; Pamir's own
>     programs.

**(e) Not the plan.** The units in `pamir/systemd/`: `pamird.service`, `pamir-relay.service` and `pamir-registry.service` each gain `Environment=MALLOC_ARENA_MAX=2`, with a comment that glibc's arenas keep what they once held locked. Choosing `mallopt` instead (recommendation 5) leaves the units as they are. `pamir-spikes/README.md`'s table of reports gains "46 | `r46`", and its code table gains "`r46` | the stand-in of spike 46: a thread's locked cost, `TasksMax`, the blocking pool, first touches under pressure and glibc's arenas".

## Which build each figure is from

| part | glibc 2.43, the host's | glibc 2.28, the oldest a host may have | musl (netshim) |
|---|---|---|---|
| 1, a thread's cost | measured | measured at 256 KiB (part 6) | measured |
| 2, first touches under pressure | measured | not run | measured |
| 3, `TasksMax` | measured, as real units | measured, as real units | measured |
| 4, what starts a pool thread | measured, under each arena setting | measured | measured |
| 6, glibc's arenas | measured | measured | not applicable |
| stack depth | measured (file work and SQLite) | measured (file work and SQLite) | measured (file work) |

Parts 2 to 6 on glibc used the stand-in built against glibc 2.28, as `pamir` is. netshim does not lock its memory, so of all this only the unlocked costs of part 1 and the thread counts of part 4 bear on it.

## Versions

- kernel 7.0.0-34-generic (x86-64, 8 cores, 15 GB RAM, 16 GB swap file, `swappiness` 60, MGLRU on, THP `madvise`), on a QEMU virtual disk
- systemd 259 (259.5-0ubuntu3.4) as the user's manager, 259 (259.9-0ubuntu0.1) in spike 27's image, 239 (239-82.el8_10.20) in AlmaLinux 8
- glibc 2.43 (2.43-2ubuntu2.4 in `ubuntu:26.04` and spike 27's image, 2.43-2ubuntu2.7 on the host) and 2.28 (AlmaLinux 8); musl 1.2.5 as Rust bundles it
- tokio 1.54.1 (as in `pamir/Cargo.lock`), libc 0.2.191, rusqlite 0.43.0 with SQLite 3.54.1
- Rust 1.100.1 (Pamir's `rust-toolchain.toml`); cargo-zigbuild 0.24.1 and zig 0.17.1 from `pamir`'s `uv.lock`, through uv 0.13.10 and the system's Python 3.14
- podman 5.7.0, root service

## Not run

- **A machine short of memory as a whole.** Every case with pressure ran in a cgroup with its own limit, as the owner required. Global reclaim, kswapd, and a disk queue full of the machine's own swapping were not reproduced. They are what would make a first read of untouched code slower than measured here.
- **Part 2 on glibc 2.28.** It ran on 2.43. Its timings are the kernel's, and the 2.28 build ran there.
- **SQLite built for musl.** There is no `x86_64-linux-musl-gcc` here. pamird is glibc, where SQLite was measured.
- **Pamir's own programs**, the depth of statements pamird will actually run, and how often the relay's output thread allocates. The last decides how much two arenas save over one.
- **Repeats.** Each case of part 2 ran once. An earlier run of the whole part on musl, whose stack timings missed the fault, showed the same pattern for the file's pages and for pages read in again. The timings of part 6 are medians of three runs on a machine other agents were using.
- **Whether a host's NSS modules**, beyond `libnss_files`, start threads or lock much when a name is looked up.
- **`MCL_ONFAULT` with the program's code read in ahead** (`MAP_POPULATE`, `madvise(MADV_WILLNEED)`). The recommendation does not need it.

## Scripts

`r46/`. The builds:
- musl: `cargo build --release --target x86_64-unknown-linux-musl`;
- glibc against the build machine's: `cargo build --release`;
- glibc as `pamir` is: `uv run --project <pamir> --offline --locked --only-group dist cargo zigbuild --release --target x86_64-unknown-linux-gnu.2.28 --target-dir target/z228`, with `UV_PROJECT_ENVIRONMENT=target/uv-env`;
- the `process` and `sqlite` features into `target/z228p` and `target/z228s` (and on musl into `target/process`).

The files:
- `src/main.rs`: the program. `stack` for part 1; `fault` and `hog` for part 2; `tasks` for part 3; `standin` and `client` for part 4; `depth` for the stack depth; `freed`, `turns` and `churn` for part 6. `R46_MALLOPT_ARENA_MAX=<n>` calls `mallopt(M_ARENA_MAX, n)` before anything else;
- `q1.sh`, run in a container by `run.sh q1.sh`: the matrix of part 1; `table.awk` summarises its output;
- `q2.sh`, with `q2-in.sh` inside each scope: part 2 on musl (`q2.sh light` or `heavy` runs half); `q2-glibc.sh`: the same cases in containers with the glibc build;
- `q3.sh`: part 3 as user units; `q3-default.sh`: its default-stack cases in containers; `q3-units.sh`: part 3 on glibc as real units;
- `q4.sh <path of r46>`: part 4, as a user unit, or a system unit inside a container (`USER_UNITS=`, `WORK=`, `PROPS=`);
- `q5.sh`: part 6's four ways, freed memory and `churn`; `q6.sh`: two arenas and the turns; `q7.sh`: the arena variables under the relay's user and ambient capability; `churn.awk`: the medians;
- `run-units.sh <sd|alma> [-e VAR=value]... <script> [args]`: runs a script inside one of the two containers booted with systemd; its comment gives the `podman run` lines that start them;
- `out/`: what each script printed. `q5-228-capped-64M.txt` is part 6 on systemd 239 before its container could give units `infinity`, the run that showed the finite limit's effect. `arena-finite-limit.txt` and `arena-ambient.txt` are the cases run by hand.
