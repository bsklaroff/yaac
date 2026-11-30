Spike results for request 7 — pipe memory under runc

What ran: a runc pod started by the spike node program (containerd 2.4.1, runc from nerdctl-full, Linux 7.0), memory limit 32 MiB with swap 0 in the spec (memory.max 33554432, memory.swap.max 0), its one process running as uid 54412 (unused on the host, no capabilities). A static program (/home/ben/pamir-spikes/r7/pipefill.c) made pipes one at a time and wrote 64 KiB into each, pausing every 64 pipes; the host sampled the container's cgroup (memory.current, memory.stat, memory.events) as it went. uid 54412's pipe allowance (1,024 default pipes, 64 MiB) is twice the memory limit, so the cgroup limit is what bites first.

Results:
- **The bytes in a pipe are the container's memory.** memory.current rose with them, charged as `kernel` in memory.stat (27 MiB current, of which kernel 25 MiB, anon 0, at ~28 MiB written).
- **Passing the limit OOM-kills the container.** At ~28-32 MiB written: memory.events `oom 1, oom_kill 1`, containerd's `/tasks/oom` then `/tasks/exit` with status 137. No write failed and none blocked or came back short before the kill.
- Control, the same pipes with nothing written: 510 pipes cost 4 MiB of the container's memory (the pipes' own structures) before the program hit its 1,024-descriptor limit; no OOM.

So under runc a netshim's pipes (and its workloads') are its pod's memory, as the plan assumes, and a pod that fills them past its limit is OOM-killed like one that fills any other memory. The pipe objects themselves are small (≈8 kB each here); it is the bytes held in them that count.

Not run: runc with a user mapping (the charge is per cgroup, so it should not differ, but not tried); a limit that lets the per-user pipe allowance bite first (spike 10 covers the allowance itself).
