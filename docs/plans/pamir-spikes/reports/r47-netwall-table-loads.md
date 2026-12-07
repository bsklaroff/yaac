Spike 47 results: whole-table loads, a follower of the tables with no window and no loop, a dead pod's connection records, and a table brought to its render at a restart

**Load a table whole only when it is absent, and make every other change in place: a whole replacement lets packets through the netwall while it commits. Neither follower design survives the kernel's usual receive buffer: both loop. With a buffer forced to hold a whole load, both pass every case, and I would build the generation watermark. Where the kernel has `persist` (6.9), an owned netwall table needs no follower at all. Delete a dead pod's conntrack records after its veth goes, in the netwall's namespace always and the host's as well: 4 to 72 ms each.**

1. **A whole load is not atomic for packets** (part A, item 7).
   - During every replacement, for a moment, the new rules are in force while the new interval sets match nothing. Packets to `nonpublic` addresses then pass the netwall.
   - With a listener subscribed, as pamird will have one, the window is about 1.5 µs per entry: 17 ms at 10,000 entries and 131 ms at 90,000. During back-to-back loads of the largest table, 10% of the packets to a dropped destination got through.
   - Changes in place, 458 of them on the largest table, let nothing through and dropped nothing.
   - A guard set declared last makes a replacement fail closed instead.
2. **Cost is not the deciding point** (items 1 to 6).
   - **Whole load, netwall's table:** 10 ms empty; 126 ms at 10,000 entries; 1.23 s at 90,000 (30,000 pods × 3). `nft` itself takes 490 ms of user CPU for the largest, and peaks at 94 MiB.
   - **One pod added in place:** 4 to 12 ms at any size.
   - **Removal in place from the interval set `opened`** grows with the set (157 ms for one pod at 90,000 entries; 13.5 s for 100 pods in one run).
   - **`opened` without `flags interval`** (every opening is single values) removes 100 pods in 11 ms at any size, loads a third faster, and keeps its entries through a replacement.
3. **One whole load's events fill the socket at 206 bytes an entry** (item 5). A listener that reads nothing during the load needs 29 KB plus that, and the plan's usual buffer (213 KB) overflows at about 900 entries.
4. **Both follower designs loop when a load's own events overflow the buffer** (part B).
   - **The count** loops even with no other program running: 624 loads in 20 s at 3,000 entries.
   - **The watermark** loops when other tables change during the load, as Docker's do: 465 loads.
   - **With a buffer that holds a load,** both were right in every case: flushes once, 100 times, and without end; tampering; a foreign change between commit and exit; refused loads; killed loads; two namespaces at once; five-minute mixes.
5. **What holds, by running** (part B, items 1 to 3):
   - A successful `nft -f` is one transaction, one `NEWGEN`, and one generation step; a refused one is none.
   - The kernel reported 1,058,927 transactions in order, with `NEWGEN` matching `GETGEN`.
   - No event was lost without an `ENOBUFS`, though the kernel reports `ENOBUFS` ahead of data queued before the loss.
   - `nft` can exit 0 having committed nothing, which breaks the count for any change that is not a whole replacement.
6. **A third design, an owned table** (`flags owner, persist`, through a long-lived `nft -i`).
   - Run: no other process could change it, `flush ruleset` skipped it, and the follower never reloaded.
   - But `persist` needs Linux 6.9 (inferred) against Pamir's 5.19, and an owned table makes other tools' whole-ruleset restores fail. So it fits the netwall's namespace only.
7. **A dead pod's records do reach the next pod** (part C).
   - Late TCP data reached B, and B reset it; a late UDP datagram was delivered to B's socket.
   - **The netwall's deletion alone protects B.** The host's alone does not, because of an opening to the host's own address.
   - **The deletion must follow the veth's removal;** records deleted before it came back within 2 s.
   - **The messages:** a filtered `IPCTNL_MSG_CT_GET` (`CTA_FILTER`, kernel 5.8, so 5.19 has it) and one `IPCTNL_MSG_CT_DELETE` per record, by tuple and `CTA_ID`.
   - **The cost:** 4 ms at 1,000 records and 73 ms at a full table of 262,144.

8. **At a restart, a table already in force can be brought to the render with nothing let through** (part D).
   - **The rewrite** (the table kept; every chain and set flushed and filled again in one transaction) let nothing through and dropped nothing at any size, with rules changing on every load, and kept every live connection. With a hash `opened` it costs about one whole load (1.0 s at 90,000 entries).
   - **Make before break** (the whole table under a second name, then the old one deleted) let nothing through at any size, and dropped nothing with a hash `opened`. Both steps in one transaction leak, and while both tables hold, a packet must pass both.
   - **pamird should rewrite** when the kernel's sets and chains have the rendered definitions, and **use make before break** when an upgrade changed them.
   - **One writer is now safe either way**, but it costs 100 to 1,000 times an in-place change from 10,000 entries. I would keep two writers.

The report's path is `docs/plans/pamir-spikes/reports/r47-netwall-table-loads.md`. Spike files are in `docs/plans/pamir-spikes/r47/`.

## What was asked

The implementation plan (`pamir/pamir-netwall-plan.md`, open questions 10, 11, and 12) asks for numbers and for a test of two designs:

- **Part A (question 10):** the plan would load each `inet pamir` table whole on every change, as one transaction that names the table, deletes it, and defines it. The design document adds and removes single `opened` entries. Measure both, on the two tables as `pamir.md` gives them, with `opened` holding 0 to 30,000 pods with one opening each and with three.
- **Part B (question 12):** two ways for pamird to tell another program's change to its table from its own, with no window and no reload loop: a count of its own unread loads, and a generation watermark. Test both, try to break each, and say which to build.
- **Part C (added by the plan's author):** a dead `internet` pod's conntrack records still deliver replies to the next pod given its address. Show the fault, and test deleting the records over ctnetlink at a pod's end.
- **Part D (added by the plan's author, after the owner chose two writers):** at a restart while pods run, the table is in force with contents pamird cannot trust. Bring it to the render without letting through a packet either version would drop. Test a rewrite in one transaction and make before break with two tables, and say whether one writer with make before break should replace two writers.

## What ran

- One machine: x86-64, 8 cores, Linux 7.0.0-34, nftables 1.1.6, rootlesskit 3.2.0. Everything ran as an unprivileged user inside `rootlesskit unshare -n`. That is root in a user namespace, with network namespaces of its own (nested ones made with `unshare -n` and entered with `nsenter -n`, which work there). No `nft` ran outside a namespace I made, and nothing used podman.
- **The tables** are rendered by `r47/gen.py` from `pamir.md`'s listing, rule for rule. Its sets hold spike 40's values (one `nodeaddrs` prefix, two in `denied`, six in `routed`, the fifteen `nonpublic` entries). `opened` holds N pods (pod i at 10.250.0.0 + 2i + 1, a `/31` each) with K openings each, all distinct.
- **The follower** is `r47/follow`, a Rust crate of its own (libc only, built in debug mode, offline). It speaks netlink by hand: it subscribes to `NFNLGRP_NFTABLES`, reads `NFT_MSG_GETGEN`, and assembles each transaction up to its `NEWGEN`. `follow run count|gen|own` is the follower under each design, with fault injection; `follow listen` logs every transaction and every `ENOBUFS` as ground truth; `follow meter` measures what is queued on a socket. `r47/follow/src/bin/ct.rs` is part C's ctnetlink tool, also by hand.
- **The other machine load:** other agents ran on this machine throughout (load average about 5 on 8 cores). The timings are medians over 20 runs unless said otherwise, with the minimum and maximum beside them.

## Part A: a whole-table load against a change in place

### 1 to 4. Loads, changes, listings, and memory

The netwall's table. Every run had a subscribed listener, drained after each run, because the kernel builds events only when someone listens. Each load replaces a table of the same size.

| pods × openings | entries | whole load `nft -f`, ms | user CPU | system CPU | `nft -c -f`, ms | add one pod | remove one pod | `nft list table` |
|---|---|---|---|---|---|---|---|---|
| 0 × 1 | 0 | 10.3 (7.5–14.7) | 2 | 2 | 9.6 (7.4–15.4) | 3.7 (2.6–6.0) | 9.3 (6.9–13.1) | 3.9 (3.2–6.4) |
| 100 × 1 | 100 | 12.4 (8.9–19.1) | 2 | 4 | 12.1 (8.6–19.2) | 3.6 (2.8–5.7) | 10.3 (7.2–18.2) | 5.4 (3.7–8.1) |
| 100 × 3 | 300 | 13.5 (9.7–22.3) | 4 | 5 | 13.3 (10.1–19.7) | 3.6 (2.8–6.3) | 13.6 (8.7–20.5) | 5.9 (4.4–12.9) |
| 1,000 × 1 | 1,000 | 27.3 (18.1–38.5) | 11 | 10 | 22.7 (18.8–35.5) | 5.3 (3.1–7.3) | 13.0 (8.4–18.7) | 13.5 (8.1–23.2) |
| 1,000 × 3 | 3,000 | 41.0 (34.2–64.4) | 18 | 16 | 43.3 (27.9–60.5) | 4.7 (2.8–7.1) | 44.1 (33.7–67.7) | 31.4 (18.3–43.8) |
| 3,000 × 1 | 3,000 | 48.4 (34.8–66.8) | 22 | 17 | 38.0 (29.5–59.3) | 3.7 (3.1–5.8) | 21.8 (15.7–31.7) | 29.3 (18.0–44.2) |
| 3,000 × 3 | 9,000 | 114 (101–165) | 56 | 51 | 97 (76–126) | 5.1 (3.5–10.7) | 101 (92–135) | 57 (54–85) |
| 10,000 × 1 | 10,000 | 126 (114–151) | 56 | 56 | 107 (94–142) | 4.6 (4.0–7.1) | 54 (39–79) | 69 (61–103) |
| 10,000 × 3 | 30,000 | 377 (337–664) | 167 | 193 | 327 (293–576) | 4.4 (3.4–7.9) | 52 (47–85) | 199 (172–226) |
| 30,000 × 1 | 30,000 | 348 (330–413) | 164 | 178 | 304 (272–349) | 5.1 (3.6–20.2) | 27 (21–66) | 188 (177–231) |
| 30,000 × 3 | 90,000 | 1,232 (1,174–1,403) | 490 | 718 | 1,071 (983–1,336) | 11.9 (8.8–26.3) | 157 (138–197) | 558 (545–601) |

- **The host's table** costs the same within 10% at every size: 1,257 ms for a whole load at 90,000 entries, 343 ms at 30,000 × 1, 9.2 ms empty (`r47/out/tables.md` has its full table).
- **Where a load's time goes.** User CPU is `nft` reading the text and building the batch. System CPU is the kernel's work (the commit, and building events for the listener). At 90,000 entries that is 490 ms against 718 ms. `nft -c -f` runs nearly as long as the load (1,071 ms against 1,232), because `nft -c` sends the whole batch to the kernel, which checks it and aborts it: its system CPU is 552 ms against the load's 718, and its user CPU the same (494 against 490). So the difference, about 160 ms at 90,000 entries, is what the commit and its events add beyond that check. `nft -c` moved no generation and sent no `NEWGEN` (part B, item 1).
- **An entry added in place costs the same at every size**, 4 to 12 ms.
- **An entry removed in place does not.** Removal grows with the set: 157 ms for one pod at 90,000 entries, and 100 ms at only 9,000. It is `nft`'s own user CPU, interval work for the interval set `opened`; the kernel's share is small. The growth is not smooth (3,000 × 3 costs more than 10,000 × 3), and I did not find why.
- **Peak memory of `nft`:** 15 MiB up to 1,000 pods; 35 MiB for a whole load of 30,000 entries and 94 MiB for 90,000; 158 MiB for a listing of 90,000; 20 to 34 MiB for one pod's change at any size. The load's text is 3.4 MB at 90,000 entries, and its listing 3.8 MB.

**`opened` as a hash set.** Every opening is one pod's address, one address, and one port, so `opened` needs no `flags interval`. Without it the kernel uses a hash set, and the numbers change (10 runs; `r47/hashset.py`):

| pods × openings | whole load, ms | add one pod | remove one pod | remove 100 pods in one `nft` |
|---|---|---|---|---|
| 1,000 × 1 | 26 | 4.6 | 7.9 | 10.0 |
| 3,000 × 3 | 87 | 3.7 | 8.5 | 13.1 |
| 10,000 × 3 | 276 | 4.0 | 9.9 | 11.3 |
| 30,000 × 1 | 293 | 3.8 | 7.6 | 10.2 |
| 30,000 × 3 | 841 | 4.4 | 9.2 | 11.2 |

The other sets (`nonpublic`, `nodeaddrs`, `denied`, `routed`) hold prefixes and need intervals; they change only when the host's addresses or routes do.

### 5. The events of one whole load, and the buffer that holds them

Each set element sends a message of its own, about 92 bytes. The kernel packs them into datagrams of up to 3,772 bytes, and each datagram charges the socket about twice its size (the skb's true size). A replacement also sends one message for each rule, chain, set, and table it deletes and defines, but none for the elements of the table it deletes (as spike 36 found).

| pods × openings | messages | bytes | charged to the buffer |
|---|---|---|---|
| 0 × 1 | 100 | 15,688 | 28,864 |
| 100 × 1 | 200 | 24,888 | 47,808 |
| 1,000 × 1 | 1,100 | 107,688 | 233,664 |
| 3,000 × 1 | 3,100 | 291,688 | 647,616 |
| 3,000 × 3 | 9,100 | 843,688 | 1,885,120 |
| 10,000 × 1 | 10,100 | 935,688 | 2,086,080 |
| 30,000 × 1 or 10,000 × 3 | 30,100 | 2,775,688 | 6,207,680 |
| 30,000 × 3 | 90,100 (inferred) | 8.3 MB (inferred) | 18.6 MB (inferred) |

- **The buffer below which a listener that reads nothing during the load gets `ENOBUFS`** is the charge itself, to within about 400 bytes. A binary search at six sizes found it each time (`r47/thresh.py`): for example, 2,086,402 bytes was enough for 10,000 × 1 and 2,085,890 was not. So **a load needs a buffer of 29 KB plus 206 bytes per entry**.
- **The kernel's usual buffer here is 212,992 bytes** (`net.core.rmem_default`), which a load of about 900 entries already overflows. The plan's section 8 keeps that buffer for both tables.
- **The largest table (90,000 entries) needs about 18.6 MB.** I could not run this. Without `CAP_NET_ADMIN` in the host's user namespace, `SO_RCVBUFFORCE` is refused, and `SO_RCVBUF` stops at twice `net.core.rmem_max`: 8 MiB here. The 18.6 MB is extrapolated from the six sizes, which lie on one line. pamird runs as real root and can force any size.
- **A listener's read buffer must hold a whole datagram,** or `recvmsg` truncates it silently (`MSG_TRUNC`). The largest datagram seen was 3,772 bytes; the follower reads with 1 MiB.

### 6. A hundred pods at once

The time from the first change until the last entry is in force, and the children's CPU (median, then minimum–maximum, in ms; `r47/burst.py`, `r47/burstdel.py`). "The plan" is one load of the table with the first pod while the other 99 fold into one waiting load of the table with all 100: two whole loads.

| pods × openings | 100 adds in place, one by one | 100 adds in one `nft` | the plan: two whole loads | 100 removals in place, one by one | 100 removals in one `nft` | the plan, removing |
|---|---|---|---|---|---|---|
| 0 × 1 | 433 (365–473); 396 | 6 | 24 (17–34); 13 | 990; 449 | 17 | 24 |
| 100 × 1 | 436 (373–496); 398 | 7 | 28 (22–37); 16 | 1,094; 529 | 51 | 28 |
| 100 × 3 | 439 (384–480); 398 | 9 | 35 (31–47); 26 | 1,535; 994 | 326 | 36 |
| 1,000 × 1 | 408 (342–471); 363 | 6 | 47 (37–70); 38 | 1,443; 918 | 349 | 49 |
| 1,000 × 3 | 436 (368–539); 397 | 8 | 98 (79–139); 84 | 4,713; 4,207 | 2,949 | 100 |
| 3,000 × 1 | 414 (372–525); 376 | 5 | 91 (75–130); 77 | 2,402; 1,910 | 1,067 | 93 |
| 3,000 × 3 | 526 (489–579); 468 | 10 | 229 (201–295); 212 | 10,786; 10,147 | 8,903 | 233 |
| 10,000 × 1 | 505 (445–572); 436 | 5 | 233 (215–268); 224 | 4,992; 4,482 | 3,291 | 239 |
| 10,000 × 3 | 548 (448–656); 473 | 10 | 726 (677–815); 703 | 6,042; 5,542 | 4,209 | 732 |
| 30,000 × 1 | 499 (457–574); 441 | 9 | 710 (657–799); 690 | 2,915; 2,425 | 1,452 | 706 |
| 30,000 × 3 | 638 (553–707); 543 | 14 | 2,459 (2,351–2,599); 2,406 | 15,313; 14,722 | 13,470 | 2,463 |

- **Adding:** 100 runs of `nft` in a row cost about 0.4 to 0.6 s at any size. The plan's two loads cost less up to about 10,000 entries and more beyond, 2.5 s at 90,000. Folding the 100 adds into one in-place run, as the plan folds loads, costs 5 to 14 ms at every size.
- **Removing** in place from an interval `opened` is the slow case at every size from 1,000 entries: one `nft` with all 100 removals still costs 13.5 s at 90,000 entries, against 2.5 s for the plan's two loads. With `opened` as a hash set, the same 100 removals in one `nft` cost 11 ms (the table above).

### 7. Packets during a whole load: the replacement is not atomic for packets

A veth path: a pod (10.250.0.3, pod 1, whose `opened` entry allows 10.0.0.2:443) → this namespace as the netwall with its table → `up` → a server (10.0.0.2). The pod sent TCP SYNs from fixed ports at 10,000 a second to each of 10.0.0.2:443 (allowed) and 10.0.0.2:444 (nothing opens it; `nonpublic` drops it). The server counted both in its prerouting hook. Each run had a control period with no loads, then a period of whole loads back to back, then a second control period (`r47/packets.py`).

**Both control periods were exact at every size: every allowed packet arrived, and no dropped one did.** During loads, at every size:

| table | variant | loads | allowed packets dropped | dropped packets let through | of those sent | window per load (inferred) |
|---|---|---|---|---|---|---|
| 0 pods (443 is not opened either) | as `pamir.md` | 976 | — | 143 to 443, 95 to 444 | 100,000 each | 0.01 ms |
| 0 pods | with a listener | 858 | — | 2,413 to 443, 2,329 to 444 | 100,000 each | 0.3 ms |
| 100 × 1 | as `pamir.md` | 832 | 76 | 199 | 100,000 | 0.02 ms |
| 100 × 1 | with a listener | 789 | 59 | 3,753 | 100,000 | 0.5 ms |
| 1,000 × 1 | as `pamir.md` | 414 | 209 | 9,172 | 100,000 | 2.2 ms |
| 3,000 × 1 | as `pamir.md` | 222 | 433 | 12,524 | 100,000 | 5.6 ms |
| 10,000 × 1 | with a listener | 71 | 420 | 11,929 | 100,000 | 17 ms |
| 30,000 × 1 | with a listener | 25 | 442 | 12,107 | 100,000 | 48 ms |
| 30,000 × 3 | as `pamir.md` | 28 | 1,222 | 2,066 | 300,000 | 7 ms |
| 30,000 × 3 | with a listener | 16 | 665 | 20,917 | 200,000 | 131 ms |
| 30,000 × 3 | `opened` a hash set | 32 | **0** | 3,027 | 200,000 | 9 ms |
| 30,000 × 3 | changes in place, with a listener: 458 adds and removals in `opened`, `routed`, and `nodeaddrs` | 458 | **0** | **0** | 200,000 | none |
| 1,000 × 1 | every set flushed and filled again, table kept | 53 | **0** | **0** | 100,000 | none |
| 30,000 × 3 | the same | 1 (159 s) | 0 | 0 | 100,000 | none |
| 1,000 × 1 | a guard (below) | 360 | 8,643 | **0** | 100,000 | — |
| 30,000 × 3 | a guard | 8 | 10,304 | **0** | 100,000 | — |

The window is the packets let through divided by the rate and the number of loads. The runs without a listener vary from size to size more than the runs with one.

- **During every replacement, for a moment, the new table's rules are in force while its interval sets match nothing.** A packet to a `nonpublic` address then misses every drop rule and meets the last rule, which accepts TCP, UDP, and ICMP: so the netwall lets through what it exists to stop. A packet that `opened` should allow is dropped when `opened` is still empty but `nonpublic` is already filled.
- **With a listener, as pamird will have, the window is about 1.5 µs per entry**: 17 ms at 10,000 entries and 131 ms at 90,000. That is 10% of the time during back-to-back loads of the largest table.
- **Why (inference, from my reading of the kernel, not checked against its source here):** the commit flips the generation first, which brings every new rule into force at once. It then walks every object of the transaction, building an event for each when someone listens. Interval sets (pipapo, and rbtree on this kernel) swap their new contents in only after that walk. Hash sets take their elements by the generation alone, which is why the hash `opened` dropped nothing; `nonpublic`, an interval set, still leaked.
- **Spike 36's finding stands as far as it went:** a replacement is one transaction, and listings and events see old or new and nothing between (part B, item 1). It is not atomic for packets.
- **What is safe:**
  - Changes in place: elements added or removed in a set that stays. Lookups see the set as it was until the commit swaps it, and an element in both versions never drops out.
  - Flushing every set and filling it again in one transaction, with the table kept. But `nft` took 159 s to do this at 90,000 entries, so it is no remedy at size. (Corrected by part D: that slowness is the interval `opened`'s. With a hash `opened` the same, with every chain flushed and refilled as well, cost 1.0 s at 90,000 entries and let nothing through: part D's rewrite.)
- **A guard fails closed instead of open:** an interval set `guard` holding `0.0.0.0/0`, declared after every other set so that its elements come last in the batch, and a first `forward` rule `ip daddr != @guard drop`. While the window is open the guard matches nothing, and everything is dropped. Nothing leaked, at either size. The window then costs allowed traffic (9% of it during back-to-back loads), but nothing gets through. That `guard` swaps last because its elements come last is my inference from the order of the kernel's walk; it held in both runs.
- **Where the window bites:** the window opens on every load of a table that is in place. A load at pamird's first start after a boot, or after a flush, replaces no table, and nothing held before it. (Corrected by part D: at a restart while pods run, after an upgrade, and for a reload after a foreign change that left the table, the table *is* in place.) Every load the plan makes while pods run does replace one: one for each pod's start and end, each host change, and each reload after a foreign change. Each opens it, at the netwall, which is the wall that holds pods in.

### What follows for question 10

- **The plan's "No packet meets half a table either way" is false for a replacement.** It is true for a change in place.
- **Cost is not the deciding point.** Whole loads are cheaper than in-place changes up to about 10,000 entries, and 2.5 s for two loads of the largest table is within reason.
- **I would load the table whole only when it is absent** (at pamird's start, and after a foreign flush or deletion), **and make every other change in place.** Each change is the difference between two rendered states of each set, folded like the plan's waiting load, so a burst of 100 pods is one `nft` run. That is the design document's two writers. A replacement while pods run needs the guard above or something like it. (Corrected by part D: part D's rewrite, or make before break, needs no guard and drops nothing with a hash `opened`.)
- **`opened` should drop `flags interval`** unless an opening can name a range. Removal is then cheap at every size (11 ms for 100 pods at 90,000 entries), whole loads are a third faster, and `opened` keeps its entries through a replacement.
- **The listener's buffer must hold a whole load's events,** 29 KB plus 206 bytes per entry, or the follower loops (part B). With changes in place, only the loads at start and after a flush are large.

## Part B: knowing a foreign change from pamird's own

### How it ran

- **The follower** (`follow run DESIGN`) runs in the table's namespace, one for each table. It reads no event while a load runs, takes everything queued before it acts, and folds any number of reasons into one load. It has no backoff, as asked, so a loop shows as a loop. Every load is a whole replacement read from a file. Its own changes come every 250 to 300 ms on average, at random, from a set of rendered tables. A failed or killed load is retried after 1 s, as the plan retries at the next change.
  - **Design 1, the count**, is exactly as briefed.
  - **Design 2, the watermark**, is as briefed. One point the brief leaves open is filled in: a load that failed or was killed counts every transaction in (g0, g1] that named the table as foreign, since that transaction may or may not have been its own.
  - **Design 3** is below.
- **The foreign programs** (`foreign.py`):
  - **churn:** 300 transactions a second on `inet docker2`, one set element each, through one `nft -i`, as Docker makes;
  - **flush:** `nft flush ruleset` once, 100 times 50 ms apart, or back to back without end;
  - **tamper:** 5 changes a second to `inet pamir` (an element added to `opened`, the set flushed, a rule added, the table deleted).
- **The faults inside the follower:**
  - **between:** with a chance of 30%, a foreign `nft -f` adds an element to `opened` after the load commits and before the runner reports it done;
  - **fail:** with a chance of 30%, the load's text ends with a command the kernel refuses, so the whole batch aborts;
  - **kill:** with a chance of 30%, `nft` is killed 0 to 40 ms into the load (the mix's tables take 10 to 50 ms);
  - **killowner:** the third design's owner is killed twice a second.
- **Each case ran 20 s,** then the foreign programs stopped, the follower was told to make no more changes of its own, and 8 s passed. The two **mixed** cases ran 5 minutes each:
  - churn;
  - a flush every 0.7 s;
  - tamper at 2 a second;
  - the owner killed every 3 s;
  - fail, kill, and between at 5% each;
  - tables from 10 to 3,000 pods.
- **The buffer** is the kernel's usual 212,992 bytes unless the case names another: 2 KiB for "small buffer", and 8 MiB (the most this machine allows) for "huge" and "sized".
- **Ground truth:** beside the follower, a listener with 8 MiB logged every transaction, its generation, its process, and whether it named `inet pamir`. A second listener with 2 KiB checked for losses without `ENOBUFS`.
- **Judging (`judge.py`):**
  - The table at the end must list the same as the follower's last intended text, loaded alone into a scratch namespace.
  - The follower **loops** when its reloads exceed the foreign transactions that named the table, plus its failed or killed loads and owner restarts, plus 3; or when it loaded more than once after the foreign programs stopped.
  - `partb.py`'s own verdict counted every `ENOBUFS` as a loss that may cause a load, which passes a follower that causes its own losses. `judge.py` does not.

### 1. What one `nft -f` is

`r47/txcheck.py`, with a listener:

- **A load that succeeds** is exactly one transaction, one `NEWGEN` from that process, and one step of the generation. That held in 20 of 20 loads at each of 10, 3,000, and 30,000 entries, and in every load of part B: 9,669 of design 2's own loads carried a `NEWGEN` generation in (g0, g1].
- **A load the kernel refuses** (exit 1) is none: no `NEWGEN`, and the generation unmoved, 20 of 20. **An aborted batch does not move the generation.**
- **`nft -c -f`** is none, though the kernel checks the whole batch (part A).
- **`nft` can exit 0 having committed nothing.** Adding a table that exists, adding an element that exists, destroying an absent table, or destroying an absent element: each exits 0 with no `NEWGEN` and no step of the generation. A whole replacement is never empty, since it always deletes and defines the table. But a change in place can be such a run, and design 1 counts it as a load whose event will come.
- **`nft` killed** by `SIGKILL` 0 to 500 ms into a load of 10,000 × 3 over a table of 9,000 × 3, 52 times:

  | when | runs | generation step | `NEWGEN` | table in force |
  |---|---|---|---|---|
  | before the commit (killed at 0–300 ms) | 30 | 0 | 0 | the old, entire |
  | after the commit, before exit (killed at 280–340 ms) | 5 | 1 | 1 | the new, entire |
  | after exit | 17 | 1 | 1 | the new, entire |

  Never anything between. A kill after the commit leaves the new table in force, but `nft`'s exit is by a signal, so pamird cannot know that it committed.

### 2. Order, and `NEWGEN` against `GETGEN`

`r47/orderchk.py` over all 127 listener logs of part B (`r47/out/orderchk.txt`):

- **The kernel reported 1,058,927 transactions, and no generation ever came lower than the one before it.** Every gap in the generations was matched by an `ENOBUFS` read (item 3).
- **Design 2's own `NEWGEN` against `GETGEN`:** in 9,669 loads, the `NEWGEN` from its own `nft` carried a generation in (g0, g1]. In all 261 loads where g1 = g0 + 1, it carried exactly g1.
- **A `GETGEN` round trip costs 4 µs.**
- **The generation and its event are not one step (inference, not seen):** by my reading of the kernel, the generation is bumped before the commit's events are queued. So a `GETGEN` can return g before the `NEWGEN` for g is on the socket. Design 2 must therefore wait for the event of g1 rather than assume it has arrived; the follower does, with a 2 s limit that was never reached.

### 3. A lost event without a later `ENOBUFS`

- **None:** 21,214 generation gaps and 113,501 `ENOBUFS` reads across all listeners; the 2 KiB listener alone saw thousands. No datagram was truncated: the follower reads with 1 MiB, and the largest datagram was 3,772 bytes.
- **One trap:** the kernel reports `ENOBUFS` on the next read, **before** the datagrams that were already queued ahead of the loss. A listener that takes the transactions after an `ENOBUFS` as later than the loss is wrong. My own listener's first count of "silent" losses was wrong in just this way (it reported up to 273 a case); the right test is whether gaps outnumber the `ENOBUFS` read so far, and by that test there are none.
- **The owner's worry,** pamird's counted load losing its event so that a foreign transaction is then taken for pamird's own: it did not happen, because every loss came with an `ENOBUFS`, and design 1 then forgets its count.
- **The count can still go wrong another way:** an `nft` that exits 0 having committed nothing (item 1). That leaves the count one too high, and the next foreign transaction is taken for pamird's own and ignored. I did not run that in the follower, since its loads are whole replacements, but item 1 shows that the condition happens.

### 4 and 5. Every case

Judged by `judge.py` (`r47/out/judge.md`). "Own changes" counts the initial load. A reload is any load not for pamird's own change or a retry. The last column is the 2 KiB listener's losses that came without an `ENOBUFS` read before them, out of the gaps it saw. The third design's first ten cases and its tamper case are from a second run, after its renderer was fixed (see the third design).

| case | design | verdict | loads: own changes / retries / reloads | foreign transactions naming the table | ENOBUFS | failed or killed loads | loads after the foreign programs stopped | table right | follower CPU, ms | small listener: losses without ENOBUFS |
|---|---|---|---|---|---|---|---|---|---|---|
| idle | count | pass | 75 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 91 | 0 (of 5 gaps, 68 ENOBUFS) |
| idle | gen | pass | 62 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 77 | 0 (of 9 gaps, 50 ENOBUFS) |
| idle | own | pass | 62 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 61 | 0 (of 5 gaps, 58 ENOBUFS) |
| churn | count | pass | 70 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 442 | 0 (of 62 gaps, 64 ENOBUFS) |
| churn | gen | pass | 63 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 446 | 0 (of 53 gaps, 59 ENOBUFS) |
| churn | own | pass | 97 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 335 | 0 (of 81 gaps, 84 ENOBUFS) |
| big-default | count | **loops** | 1 / 0 / 624 | 0 | 624 | 0 | 174 | yes | 278 | 0 (of 61 gaps, 7901 ENOBUFS) |
| big-default | gen | pass | 1 / 0 / 0 | 0 | 1 | 0 | 0 | yes | 14 | 0 (of 0 gaps, 7 ENOBUFS) |
| big-default | own | pass | 1 / 0 / 0 | 0 | 1 | 0 | 0 | yes | 15 | 0 (of 0 gaps, 8 ENOBUFS) |
| big-default-changes | count | **loops** | 17 / 0 / 576 | 0 | 576 | 0 | 176 | yes | 260 | 0 (of 386 gaps, 7307 ENOBUFS) |
| big-default-changes | gen | **loops** | 1 / 0 / 465 | 0 | 466 | 0 | 1 | yes | 2014 | 0 (of 433 gaps, 6773 ENOBUFS) |
| big-default-changes | own | pass | 36 / 0 / 0 | 0 | 36 | 0 | 0 | yes | 394 | 0 (of 33 gaps, 451 ENOBUFS) |
| huge-max | count | **loops** | 1 / 0 / 23 | 0 | 23 | 0 | 7 | yes | 68 | 0 (of 3 gaps, 7145 ENOBUFS) |
| huge-max | gen | pass | 1 / 0 / 0 | 0 | 1 | 0 | 0 | yes | 74 | 0 (of 0 gaps, 381 ENOBUFS) |
| huge-max | own | pass | 1 / 0 / 0 | 0 | 1 | 0 | 0 | yes | 57 | 0 (of 0 gaps, 512 ENOBUFS) |
| big-sized | count | pass | 12 / 0 / 2 | 0 | 2 | 0 | 0 | yes | 755 | 0 (of 15 gaps, 1452 ENOBUFS) |
| big-sized | gen | pass | 14 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 1038 | 0 (of 14 gaps, 1792 ENOBUFS) |
| big-sized | own | pass | 16 / 0 / 0 | 0 | 2 | 0 | 0 | yes | 823 | 0 (of 13 gaps, 2045 ENOBUFS) |
| small-buffer | count | **loops** | 69 / 0 / 1998 | 0 | 1998 | 0 | 736 | yes | 577 | 0 (of 1073 gaps, 1688 ENOBUFS) |
| small-buffer | gen | **loops** | 1 / 0 / 1482 | 0 | 1483 | 0 | 1 | yes | 620 | 0 (of 1285 gaps, 1329 ENOBUFS) |
| small-buffer | own | pass | 111 / 0 / 0 | 0 | 103 | 0 | 0 | yes | 295 | 0 (of 71 gaps, 82 ENOBUFS) |
| flush-once | count | pass | 85 / 0 / 1 | 1 | 0 | 0 | 0 | yes | 433 | 0 (of 71 gaps, 76 ENOBUFS) |
| flush-once | gen | pass | 83 / 0 / 1 | 1 | 0 | 0 | 0 | yes | 482 | 0 (of 60 gaps, 68 ENOBUFS) |
| flush-once | own | pass | 109 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 322 | 0 (of 68 gaps, 77 ENOBUFS) |
| flush-100 | count | pass | 52 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 444 | 0 (of 158 gaps, 173 ENOBUFS) |
| flush-100 | gen | pass | 86 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 523 | 0 (of 189 gaps, 213 ENOBUFS) |
| flush-100 | own | pass | 83 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 322 | 0 (of 63 gaps, 65 ENOBUFS) |
| flush-continuous | count | pass | 73 / 0 / 1081 | 1149 | 0 | 0 | 0 | yes | 760 | 0 (of 1339 gaps, 1449 ENOBUFS) |
| flush-continuous | gen | pass | 22 / 0 / 1369 | 1371 | 0 | 0 | 0 | yes | 974 | 0 (of 1142 gaps, 1931 ENOBUFS) |
| flush-continuous | own | pass | 106 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 322 | 0 (of 74 gaps, 79 ENOBUFS) |
| tamper | count | pass | 53 / 0 / 102 | 102 | 0 | 0 | 0 | yes | 457 | 0 (of 130 gaps, 132 ENOBUFS) |
| tamper | gen | pass | 72 / 0 / 101 | 102 | 0 | 0 | 0 | yes | 520 | 0 (of 150 gaps, 159 ENOBUFS) |
| tamper | own | pass | 98 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 345 | 0 (of 76 gaps, 85 ENOBUFS) |
| between | count | pass | 103 / 0 / 46 | 46 | 0 | 0 | 0 | yes | 468 | 0 (of 119 gaps, 123 ENOBUFS) |
| between | gen | pass | 117 / 0 / 50 | 50 | 0 | 0 | 0 | yes | 514 | 0 (of 131 gaps, 138 ENOBUFS) |
| between | own | pass | 154 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 459 | 0 (of 117 gaps, 126 ENOBUFS) |
| fail | count | pass | 101 / 9 / 0 | 0 | 0 | 35 | 1 | yes | 448 | 0 (of 56 gaps, 58 ENOBUFS) |
| fail | gen | pass | 129 / 9 / 0 | 0 | 0 | 42 | 1 | yes | 503 | 0 (of 77 gaps, 85 ENOBUFS) |
| fail | own | pass | 128 / 12 / 0 | 0 | 0 | 49 | 1 | yes | 412 | 0 (of 75 gaps, 78 ENOBUFS) |
| kill | count | pass | 105 / 10 / 15 | 0 | 0 | 22 | 1 | yes | 521 | 0 (of 88 gaps, 162 ENOBUFS) |
| kill | gen | pass | 117 / 1 / 13 | 0 | 0 | 15 | 1 | yes | 545 | 0 (of 104 gaps, 214 ENOBUFS) |
| kill | own | pass | 122 / 0 / 30 | 0 | 6 | 30 | 0 | yes | 479 | 0 (of 109 gaps, 258 ENOBUFS) |
| killowner | count | pass | 69 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 459 | 0 (of 48 gaps, 51 ENOBUFS) |
| killowner | gen | pass | 80 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 445 | 0 (of 64 gaps, 71 ENOBUFS) |
| killowner | own | pass | 70 / 0 / 36 | 0 | 0 | 3 | 1 | yes | 469 | 0 (of 81 gaps, 93 ENOBUFS) |
| churn-two | count | pass | 71 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 364 | 0 (of 37 gaps, 38 ENOBUFS) |
| churn-two | gen | pass | 111 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 430 | 0 (of 75 gaps, 84 ENOBUFS) |
| churn-two | own | pass | 67 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 412 | 0 (of 56 gaps, 59 ENOBUFS) |
| churn-two-inner | count | pass | 74 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 367 | 0 (of 40 gaps, 42 ENOBUFS) |
| churn-two-inner | gen | pass | 115 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 485 | 0 (of 79 gaps, 87 ENOBUFS) |
| churn-two-inner | own | pass | 67 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 413 | 0 (of 53 gaps, 58 ENOBUFS) |
| flush-100-two | count | pass | 84 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 430 | 0 (of 140 gaps, 157 ENOBUFS) |
| flush-100-two | gen | pass | 107 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 460 | 0 (of 154 gaps, 192 ENOBUFS) |
| flush-100-two | own | pass | 65 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 418 | 0 (of 57 gaps, 63 ENOBUFS) |
| flush-100-two-inner | count | pass | 62 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 418 | 0 (of 130 gaps, 143 ENOBUFS) |
| flush-100-two-inner | gen | pass | 113 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 560 | 0 (of 176 gaps, 194 ENOBUFS) |
| flush-100-two-inner | own | pass | 55 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 400 | 0 (of 45 gaps, 49 ENOBUFS) |
| mixed | count | **loops** | 1125 / 98 / 1708 | 1091 | 820 | 212 | 0 | yes | 7510 | 0 (of 2756 gaps, 17653 ENOBUFS) |
| mixed | gen | **loops** | 941 / 71 / 1649 | 1084 | 756 | 191 | 1 | yes | 9672 | 0 (of 2507 gaps, 16640 ENOBUFS) |
| mixed | own | pass | 1145 / 44 / 124 | 70 | 231 | 128 | 0 | yes | 5017 | 0 (of 1069 gaps, 6039 ENOBUFS) |
| mixed-max | count | pass | 1191 / 87 / 1036 | 1064 | 0 | 157 | 0 | yes | 9112 | 0 (of 2304 gaps, 10397 ENOBUFS) |
| mixed-max | gen | pass | 1182 / 71 / 1057 | 1086 | 0 | 140 | 0 | yes | 8786 | 0 (of 2278 gaps, 10607 ENOBUFS) |
| mixed-max | own | pass | 1178 / 49 / 123 | 75 | 0 | 132 | 1 | yes | 5444 | 0 (of 1108 gaps, 5811 ENOBUFS) |

### What broke each design

**Design 1, the count, loops whenever one whole load's events do not fit the buffer, and whenever the buffer is small for the traffic.** The suspected weakness is confirmed:

- **A table of 3,000 entries with the kernel's usual buffer (630 KB of events into 213 KB), with no foreign program at all:** 624 loads in 20 s, and 174 more after everything else had stopped. Each load overflows the buffer, the follower reads `ENOBUFS`, empties the socket, and loads again, without end.
- **The same with changes and churn:** 576 loads.
- **The largest table (90,000 entries) with 8 MiB:** 23 loads of 1.2 s each, back to back.
- **2 KiB with churn:** 1,998 loads.
- **The mixed run with the usual buffer:** 820 loads caused by its own `ENOBUFS`.

Otherwise it was right in every case: the table always ended as meant, and its reloads equalled the foreign transactions that named the table (1 flush, 100 flushes, 102 tampers, 46 betweens), or the killed loads that had committed anyway (15). With a buffer that holds a load ("sized": 6.2 MB into 8 MiB, with churn), it passed. The five-minute mixed run with 8 MiB passed: 1,036 reloads for 1,064 foreign transactions, and none after they stopped.

**Design 2, the watermark, loops when a load's events do not fit and another table changes while it loads.** Docker's churn moves the generation during almost every load: g1 = g0 + 1 in only 3 of 63 loads with churn. So design 2 must read the events, and when its own load has overflowed them it cannot tell, and loads again.

- **Without churn it does not loop:** 3,000 entries at the usual buffer, and 90,000 at 8 MiB, each one load. g1 = g0 + 1, and the `ENOBUFS` that follows finds the generation still at `ok`.
- **With changes and churn at 3,000 entries:** 465 loads, 464 of them because events were lost.
- **2 KiB with churn:** 1,482 loads.
- **The mixed run with the usual buffer:** 749 loads for lost events.

It stopped each time the churn stopped. Otherwise it was right in every case, with reloads equal to the foreign transactions. Under the "between" fault it saw two transactions naming the table in (g0, g1] and loaded again, 50 of 50. With the sized buffer it passed. The five-minute mixed run with 8 MiB passed: 1,057 reloads for 1,086 foreign transactions and 140 failed or killed loads, and none after they stopped.

**Both loops have one cause:** the follower cannot tell a loss of its own load's events from a loss of a stranger's, and a reload makes the same loss again. **The cure for both is a buffer that holds a whole load's events plus the churn of other tables during the load.** pamird, as real root, can set that with `SO_RCVBUFFORCE`: 29 KB plus 206 bytes per entry for the load (18.6 MB at 90,000 entries), and twice that or more for headroom (inference: I could not run above 8 MiB). The kernel charges only what is queued, so a large limit costs nothing while idle. With changes made in place (part A), only the load at the start and after a flush is large.

### The third design: an owned table

nftables can give a table to the netlink socket that made it (`flags owner`, Linux 5.12):

- **While that socket lives,** every other process's change to the table fails with `EPERM`.
- **`nft flush ruleset`** succeeds and skips the table.
- **With `flags persist`,** the table outlives its owner, unowned, and the next owner can take it.

`nft` exits after each run, so pamird keeps one `nft -i` for each namespace. Its socket owns the table. Each load is a line `include "/path/to/table.nft"`, followed by `describe meta mark`, whose output on the same pipe marks the end of the include's output. "Error" before that mark means the load failed. Run, in `own2.py`, `own3.sh`, and `follow run own`:

- **Nothing else can change the table.** Another `nft`'s `add element` and `delete table` failed with `EPERM`, and `flush ruleset` left the table alone. In part B:
  - 100 flushes, endless flushes, the tamperer's 5 a second, and the "between" process: no foreign transaction named the table, and the follower made **no load but its own changes and its owner's restarts, in any case, at any buffer size.**
  - It acts on no event (this one read them only to be judged), so nothing it does depends on the buffer, on churn, or on the size of its own loads.
- **A killed owner** leaves the table in force and unowned. pamird starts a new `nft -i` and loads, which takes the table again. 36 kills (killowner) and 30 kills mid-load gave 66 restarts, each one load, and the table right at the end.
- **The mixed runs.** 124 and 123 restarts. The 70 and 75 foreign transactions that named the table all landed while its owner was dead, and each restart's load covered them. The table was right at the end of both.
- **The first line of every load must carry the flags:** `table inet pamir { flags owner, persist; }`. A bare `table inet pamir` would clear `owner`, which the kernel refuses (`EOPNOTSUPP`), and the whole load fails. My first runs of this design failed for that reason, before I found it.
- **Its costs:**
  - **The kernel.** `persist` is Phil Sutter's "netfilter: nf_tables: Introduce NFT_TABLE_F_PERSIST", accepted in January 2024 ([patchwork](https://patchwork.kernel.org/project/netdevbpf/patch/20240129145807.8773-3-fw@strlen.de)), so Linux **6.9** (my inference from the date), above Pamir's floor of 5.19. Without `persist`, an owned table goes when its owner does. The netwall's forward chain would then be gone with forwarding on, so pods would pass through unfiltered: **on kernels before 6.9 this design is unsafe** for the netwall.
  - **Other tools.** A tool that saves the whole ruleset and loads it again (`nft list ruleset > f; nft -f f`) now fails, all of it, with `EPERM`, because the saved text holds Pamir's owned table. After a flush, that means its own tables are not restored either (`own3.sh`). An `nftables.service`-style reload (`flush ruleset` and its own definitions) is unaffected. In the host's namespace that is a real hazard to the host's own firewall. In the netwall's namespace no other tool runs.
  - **An operator** cannot change the table by hand while pamird runs (`EPERM`); `nft list` works.
  - **A long-lived child and a text protocol** on its pipes, instead of one run per change.

### 6. What each design costs

- **For each of pamird's own loads:**
  - Design 1 adds nothing.
  - Design 2 adds two `GETGEN` round trips (8 µs), and, when the generation moved by more than one (nearly always beside Docker), the reading of the events up to g1, which it must read anyway.
  - Design 3 saves the `nft` process start: a load through the running `nft -i` is a line on a pipe.
- **For each foreign transaction on another table,** designs 1 and 2 read its messages: about 60 µs of CPU each in this debug build. The follower's CPU over 28 s with churn was 442 ms (design 1) and 446 ms (design 2), against 91 and 77 ms idle, for about 6,000 transactions. Design 3 need not subscribe at all; this follower did, for the record, and spent the same.
- **No design lists the table, or runs `nft` for anything but loads.**

### Which I would build

**Design 2, with a forced buffer, for both tables; and for the netwall's table, the owned table where the kernel has `persist`.**

- **Designs 1 and 2 as briefed both loop** with the buffer the plan keeps, and design 1 loops even with no other program on the machine once the table passes about 900 entries. Neither should be built without the buffer above.
- **With it, both passed** the cases run with it ("sized" and the five-minute mixed run), as they passed every case where their loads fit the buffer. Design 2 is then the better:
  - It does not loop on its own large load while nothing else changes.
  - An `ENOBUFS` costs it a `GETGEN`, and a load only if the generation moved (beside Docker it always has, so a sized buffer matters to it as much).
  - It does not depend on every `nft` that exits 0 having committed exactly one transaction. Design 1 does, and part A's recommendation (changes in place) would break that: an add of an existing element exits 0 and commits nothing. Design 2 needs one rule for that case: a run that exits 0 with g1 = g0 committed nothing, and leaves `ok` as it was.
- **Under make before break** (part D), design 2 filters on `pamir` and `pamir-*` and counts up to two transactions of its own per load. It passed part B's cases that way.
- **The owned table is the simplest and the safest:** nothing to follow, nothing to decide, no loop possible. But only on 6.9 and later, and only in the netwall's namespace, where it breaks no other tool. On older kernels the netwall uses design 2 like the host. The host's table should never be owned, because that breaks other tools' restores of the ruleset.


## Part C: deleting a dead pod's connection records

### The path

`r47/partc.py` builds `pamir.md`'s drawing inside `rootlesskit unshare -n`. This namespace is the host; the others are nested in it:

```
pod A, later pod B (10.250.1.1/31) ── pmrA ── netwall (10.250.1.0/31; up 10.250.0.1/31) ── up / pamir0 ── host (pamir0 10.250.0.0/31; wan0 11.0.0.1/30) ── wan0 ── server (11.0.0.2/30, and 8.8.8.8 on lo)
```

- **The tables** are `pamir.md`'s (`gen.py`), with `opened` holding `10.250.1.1 . 11.0.0.1 . 8080`: an opening to the host's own address, which is not masqueraded. `nodeaddrs` holds 11.0.0.0/30. `uplinks` is `wan0`. Forwarding is on in the netwall and on the host. The host routes `10.250.0.0/16` to `up` and everything else to the server, and masquerades the pods.
- **Pod A** (`peer.py pod`) opens three flows:
  - TCP from port 40000 to 8.8.8.8:80 (masqueraded);
  - TCP from port 40001 to the host's 11.0.0.1:8080 (through the opening; not masqueraded);
  - UDP from port 5000 to 8.8.8.8:5000, which the server answers, so the flow is two-way.
  
  It sends on all three every second.
- **Pod B** gets the same address on a new namespace and a new veth of the same name. It binds UDP port 5000, and captures with an `AF_PACKET` socket (`tcpdump` could not be signalled in the user namespace, so `peer.py cap` stands in).
- **The late reply:** the server sends `late` on its TCP connection and to its UDP peer; the host's service sends `late` on its connection. Each then reports what came back within 1.5 s.

### 1. The fault

A removed with no close: the veth deleted first, then A's processes killed. Then B arrives, and the late replies are sent.

- **B's capture:**
  ```
  in  tcp 8.8.8.8:80 > 10.250.1.1:40000 flags PA payload 5
  out tcp 10.250.1.1:40000 > 8.8.8.8:80 flags R payload 0
  in  udp 8.8.8.8:5000 > 10.250.1.1:5000 payload b'late'
  in  tcp 11.0.0.1:8080 > 10.250.1.1:40001 flags PA payload 5
  out tcp 10.250.1.1:40001 > 11.0.0.1:8080 flags R payload 0
  ```
- **The UDP datagram was delivered to B's socket** on port 5000: `datagram b'late\n' from ('8.8.8.8', 5000)`.
- **B's kernel answered each TCP segment with a reset**, which went back out through the netwall and the host's masquerade. The server's and the host's connections both ended `ECONNRESET`, and the four TCP records turned `CLOSE` (10 s).
- So a dead pod's peer reaches the next pod with that address: by TCP data, which B resets, and by UDP, which B's program reads as if it came for it.

### 2. The records A leaves, and how long each lives

Listed over ctnetlink (`ct list 10.250.1.1`) half a second after A was gone:

| | netwall | host |
|---|---|---|
| **Removed with no close** (veth first) | TCP to 8.8.8.8:80 `ESTABLISHED` 431,998 s; TCP to 11.0.0.1:8080 `ESTABLISHED` 431,998 s; UDP to 8.8.8.8:5000 118 s | the same three, the masqueraded ones with reply 8.8.8.8 → 11.0.0.1 |
| **Orderly: processes end, then the veth goes** | both TCP `CLOSE_WAIT` 58 s (the pod sent FIN; the server's program had not closed); UDP 117 s | the same |

- **The kernel's timeouts** (unchanged defaults): `ESTABLISHED` 432,000 s (5 days), `CLOSE_WAIT` 60 s, `FIN_WAIT` and `TIME_WAIT` 120 s, `CLOSE` 10 s, two-way UDP 120 s (`udp_timeout_stream`), one-way UDP 30 s.
- **The orderly stop leaves the fewest:** minutes rather than five days for TCP. But it leaves the same UDP record. In the orderly run the late TCP data still reached B (the records were in `CLOSE_WAIT`), and so did the UDP datagram. **No order of teardown leaves none.**

### 3. The deletion, by hand

`ct del ADDR` in `r47/follow/src/bin/ct.rs` is what pamird would send. All on `NETLINK_NETFILTER`, subsystem `NFNL_SUBSYS_CTNETLINK` (1), nfgenmsg family `AF_INET`, version 0, `res_id` 0. Nested attributes carry `NLA_F_NESTED`: the kernel parses `CTA_FILTER` strictly and refuses it without the flag.

1. **List:** `IPCTNL_MSG_CT_GET` (1), `NLM_F_REQUEST | NLM_F_DUMP`, with
   - `CTA_TUPLE_ORIG` { `CTA_TUPLE_IP` { `CTA_IP_V4_SRC` = the pod's address } }
   - `CTA_FILTER` { `CTA_FILTER_ORIG_FLAGS` = `CTA_FILTER_FLAG_CTA_IP_SRC` (1), `CTA_FILTER_REPLY_FLAGS` = 0 } (u32 in host order)

   The kernel sends only the records whose original source is the address, then `NLMSG_DONE`. Each carries `CTA_TUPLE_ORIG`, `CTA_TUPLE_REPLY`, `CTA_STATUS`, `CTA_TIMEOUT`, `CTA_PROTOINFO`, and `CTA_ID`.
2. **Delete each:** `IPCTNL_MSG_CT_DELETE` (2), `NLM_F_REQUEST | NLM_F_ACK`, with
   - `CTA_TUPLE_ORIG` { `CTA_TUPLE_IP` { `CTA_IP_V4_SRC`, `CTA_IP_V4_DST` }, `CTA_TUPLE_PROTO` { `CTA_PROTO_NUM`; `CTA_PROTO_SRC_PORT` and `CTA_PROTO_DST_PORT` (big-endian u16), or for ICMP `CTA_PROTO_ICMP_ID`, `_TYPE`, and `_CODE` } }, copied from the listing
   - `CTA_ID` (big-endian u32) from the listing, so that a record made since with the same tuple is not deleted (run: with a wrong id the kernel answered `ENOENT` for each and kept all five records)

   Many deletes go in one datagram; the kernel answers each with an ack.
3. **In one message, on newer kernels:** `IPCTNL_MSG_CT_DELETE` with no tuple but the same `CTA_FILTER` and partial `CTA_TUPLE_ORIG` is a flush of the matching records alone. On 7.0 it deleted exactly the 256 records of one source out of 1,000.

**Which kernels can do this.** I could not run 5.19. I read:

- **Filtering a dump by tuple (`CTA_FILTER`)** is Romain Bellan's "netfilter: ctnetlink: add kernel side filtering for dump", commit cb8aa9a3affb, in **5.8** ([lore](https://lore.kernel.org/all/20200529175026.30541-2-pablo@netfilter.org/), [SUSE's backport naming v5.8-rc1](https://code.opensuse.org/kernel/kernel-source/blob/4afe74fcfdc2b10867fb8d46e3f7c1af040ce4f2/f/patches.suse/netfilter-ctnetlink-add-kernel-side-filtering-for-du.patch)). **So 5.19 filters the listing itself.**
- **A filtered flush** is Changliang Wu's "netfilter: ctnetlink: support CTA_FILTER for flush", commit 1ef7f50ccc6e, applied to net-next in September 2024 ([openwall](https://lists.openwall.net/netdev/2024/09/07/27), [mirror](https://mirrors.lzu.edu.cn/git/linux-nf/-/commit/1ef7f50ccc6e8e2b5de96ad1e304684a277a3055)). That points to **6.12** (my inference from the date). The patch says a flush refused `CTA_FILTER` before it, so an older kernel answers with an error rather than flushing everything (inference from the patch's text; not run).
- **So on 5.19, pamird takes the filtered listing and deletes each record (1 and 2 above).** It works on every kernel Pamir supports. The one-message flush saves nothing that matters: 71 ms against 72 ms plus 0.3 ms at a full table (item 6).

### 4. Where the deletion is needed

The same fault, with A's records deleted after its veth went and before B arrived:

| deleted in | what reached B | the server's TCP | the server's UDP | the host's service (the opening, not masqueraded) |
|---|---|---|---|---|
| nowhere | TCP data on both connections, and the UDP datagram to B's socket | reset by B | delivered to B | reset by B |
| **both** | **nothing** | reset by the host (no record, so the packet is for the host itself) | not delivered | nothing back: the netwall drops it (no record, so not `established`) |
| the host's alone | **TCP data from the host's service**, which B reset | reset by the host | not delivered | **reset by B** |
| the netwall's alone | nothing | nothing back: the host still turns it back to 10.250.1.1, and the netwall drops it | not delivered | nothing back |

- **The netwall's deletion is the one that protects B.** It is enough for every flow, because a reply from `up` passes only as `established`.
- **The host's deletion alone is not enough.** A connection through an opening to the host's own address is not masqueraded, so the host's own socket still sends to the pod's address, and the netwall's record lets it in.
- **The host's deletion is still worth making:**
  - The host's table is shared with the host's own connections, and a dead pod's `ESTABLISHED` records would hold their place in it for five days.
  - With them gone, a server gets a reset at once instead of retransmitting into the netwall's drop.
  
  When only the netwall's records went, the host's were still there at the end, at 299 s (`tcp_timeout_max_retrans`, after the server's retransmissions).

### 5. The safe order

- **The deletion must follow the removal of the veth.** Records deleted while A still ran were all back within 2 s (`del-early`): its next TCP segment made a new `ESTABLISHED` record (conntrack picks up a connection mid-stream; `nf_conntrack_tcp_loose` is 1 by default), and its next datagram a new UDP record. After a stop where the processes end first, the kernel still sends FIN retransmissions from the dead sockets while the veth exists.
- **After the veth is gone, nothing made a record from the pod's address again** (`del-gap`):
  - The server and the host's service sent late before B arrived. Neither namespace then held any record whose source was the pod's address.
  - After B arrived and they sent again, nothing reached B.
- **The host's own socket does make one record:** its retransmissions to the dead pod are picked up mid-stream as `tcp 11.0.0.1:8080 -> 10.250.1.1:40001 ESTABLISHED` (300 s), with the pod's address as the destination. The netwall drops those packets, since it holds no record, so B never sees them. Deleting by destination as well would not help: the socket retransmits for as long as TCP keeps trying (about 15 minutes by default) and makes the record again each time.
- **So: stop the pod's processes, delete the veth, delete the records in the netwall's namespace and then the host's, and only then give the address again.** The plan's delay before reusing an address is then not needed for this (inference).

### 6. The cost at a pod's end

A namespace filled with unrelated TCP records over netlink (`IPCTNL_MSG_CT_NEW` with both tuples, `CTA_STATUS` = `IPS_SEEN_REPLY | IPS_ASSURED | IPS_CONFIRMED`, `CTA_TIMEOUT` 3,600, TCP state `ESTABLISHED`), plus 10 records from the pod's address, made again before each round. 20 rounds each (`r47/partc_cost.py`); median (min–max) in ms:

| unrelated records | listing with the kernel's filter | listing without it (filtered by the program) | 10 deletes | the one-message flush (6.12+) |
|---|---|---|---|---|
| 1,000 | 4.1 (3.2–7.6) | 9.5 (7.5–18.5) | 0.16 | 1.5 |
| 10,000 | 6.5 (4.7–10.5) | 62 (51–85) | 0.30 | 4.0 |
| 100,000 | 28 (24–39) | 533 (500–628) | 0.27 | 32 |
| 262,134 (with the pod's 10, the table is full) | 72 (63–95) | 1,377 (1,332–1,428) | 0.30 | 71 |

- The kernel still walks the whole table with its filter, but sends only the matches: 72 ms against 1.4 s at a full table.
- A delete costs about 30 µs.
- At a pod's end in a full table, the whole step costs about 73 ms in each namespace.

### 7. A namespace under a user namespace

- **`nf_conntrack_max` and `nf_conntrack_buckets` are read-only there** (`Permission denied` on writing), and show the host's values (262,144). The limit is checked against each namespace's own count: this namespace started at 0 records while the host held its own, and filled to exactly 262,144, after which a create failed with `ENOMEM`. So each namespace may hold up to the host's limit on its own (inference from that: the netwall's table and the host's are bounded separately, each by `nf_conntrack_max`). I believe a namespace that root makes, such as the real netwall's, also cannot set the limit, because the kernel makes those two read-only in every namespace but the first (inference, from my reading of the kernel; not run as real root).
- **The timeouts can be set in the namespace** (`nf_conntrack_tcp_timeout_established` took a write).
- **Nothing else differed** that I could see. The records, their states, their timeouts, and ctnetlink's dumps, deletes, and filtered flush behaved as on a host. `tcpdump` could not be signalled from the user namespace once it had started, which is a tool's problem and not the kernel's.

### Verdict on part C

**Yes, pamird should delete a dead pod's records at its end:**

- **In the netwall's namespace always.** That deletion is what stops a late reply from reaching the next pod. It is required for a connection through an opening to the host's own address, and enough for every other flow.
- **In the host's namespace as well.** That frees the host's shared table of records that would otherwise live for up to five days, and gives the far end a prompt reset.
- **After the veth is gone,** never before.
- **The messages:** one filtered `IPCTNL_MSG_CT_GET` dump (`CTA_FILTER` on the original source, kernel 5.8 and later, so on Pamir's 5.19) and one `IPCTNL_MSG_CT_DELETE` per record, by original tuple and `CTA_ID`. The one-message filtered flush (6.12 and later, inferred) is no faster at these sizes.
- **The cost:** 4 to 72 ms in each namespace, from 1,000 to 262,144 unrelated records, nearly all of it the kernel's walk of the table.

## Part D: bringing a table already in force to what pamird renders

### What was asked

The owner chose two writers: a whole load only where the table is absent, every other change in place. Left over is pamird's restart while pods run. Its table is then in force, with contents pamird cannot be sure of: a set may have drifted while it was down, and after an upgrade the rules may differ from those it now renders. It must bring the table to what it renders without letting through a packet that either the old or the new table would drop. Dropping allowed packets for a moment is acceptable where nothing else works, and is to be measured. The candidates:

1. **The rewrite:** keep the table, and in one transaction flush every chain and add its rules again, and flush every set and fill it again. Also the sets alone.
2. **Make before break:** load the new table whole under a second name (`inet pamir-b` beside `inet pamir-a`) in one transaction, then delete the old one in a second.
3. **Anything cleaner.**

### What ran

- **Packets** (`packets.py`'s part D variants, `partd.py` for the texts): part A's path, 10,000 SYNs a second to each of an allowed and a dropped destination for 10 s, while the change ran back to back. A listener was subscribed and drained after each change, and control periods ran before and after. Sizes as in part A.
  - The rewrite ran with the interval `opened` of `pamir.md` (to 3,000 entries; beyond, `nft` takes minutes, part A) and with a hash `opened` (to 90,000).
  - `rewrite-old` alternates between an older rule set (the IPv6 and IP-options rules missing, `nonpublic` checked before `nodeaddrs`) and the current one, so that the rules change on every load.
- **The state between make before break's two transactions** (`partd_between.py`).
- **Live connections across every kind of swap, on both tables** (`partd_host.py`, on part C's path): a masqueraded TCP connection and UDP flow to a server, and a TCP connection through an opening to the host's own address.
- **Costs** (`partd_cost.py`, 10 runs each, with a listener).
- **Design 2 following a table whose name alternates** (`partb.py` with `MBB=1`, the follower's `mbb=1`), on part B's cases.

### Packets

| variant | pods × openings | changes | ms each (median) | allowed packets dropped | dropped packets let through | control periods |
|---|---|---|---|---|---|---|
| mbb | 0 × 1 | 483 | 11 + 9 | — | **0** | exact |
| mbb | 100 × 1 | 458 | 12 + 9 | 33 of 99,969 | **0** | exact |
| mbb | 1,000 × 1 | 288 | 23 + 9 | 148 of 99,998 | **0** | exact |
| mbb | 3,000 × 1 | 160 | 46 + 9 | 338 of 99,999 | **0** | exact |
| mbb | 10,000 × 1 | 66 | 123 + 10 | 448 of 99,999 | **0** | exact |
| mbb | 30,000 × 1 | 21 | 390 + 13 | 374 of 99,973 | **0** | exact |
| mbb | 30,000 × 3 | 7 | 1376 + 25 | 335 of 99,997 | **0** | exact |
| mbb+hash | 1,000 × 1 | 286 | 22 + 9 | 0 of 100,000 | **0** | exact |
| mbb+hash | 30,000 × 3 | 11 | 808 + 35 | 0 of 100,000 | **0** | exact |
| mbb1tx | 1,000 × 1 | 381 | 23 | 200 of 100,000 | **45** | exact |
| mbb1tx | 10,000 × 1 | 71 | 126 | 430 of 99,999 | **12** | exact |
| mbb1tx | 30,000 × 3 | 8 | 1337 | 449 of 99,990 | **1** | exact |
| rewrite | 0 × 1 | 950 | 10 | — | **0** | exact |
| rewrite | 100 × 1 | 494 | 19 | 0 of 100,000 | **0** | exact |
| rewrite | 1,000 × 1 | 54 | 189 | 0 of 100,000 | **0** | exact |
| rewrite | 3,000 × 1 | 9 | 1138 | 0 of 99,998 | **0** | exact |
| rewrite+hash | 0 × 1 | 924 | 10 | — | **0** | exact |
| rewrite+hash | 100 × 1 | 776 | 12 | 0 of 100,000 | **0** | exact |
| rewrite+hash | 1,000 × 1 | 339 | 25 | 0 of 100,000 | **0** | exact |
| rewrite+hash | 3,000 × 1 | 167 | 49 | 0 of 99,999 | **0** | exact |
| rewrite+hash | 10,000 × 1 | 64 | 120 | 0 of 100,000 | **0** | exact |
| rewrite+hash | 30,000 × 1 | 23 | 372 | 0 of 100,000 | **0** | exact |
| rewrite+hash | 30,000 × 3 | 10 | 1021 | 0 of 100,000 | **0** | exact |
| rewrite-sets+hash | 1,000 × 1 | 360 | 23 | 0 of 100,000 | **0** | exact |
| rewrite-sets+hash | 30,000 × 3 | 10 | 1028 | 0 of 100,000 | **0** | exact |
| rewrite-old+hash | 1,000 × 1 | 350 | 24 | 0 of 100,000 | **0** | exact |
| rewrite-old+hash | 30,000 × 3 | 10 | 999 | 0 of 100,000 | **0** | exact |

For make before break the time is the new table's load plus the old one's deletion. "Control periods" says whether both quiet periods, before and after, passed every allowed packet and no dropped one.

- **The rewrite let nothing through and dropped nothing,** at every size it ran, with the interval `opened` and with a hash one, and with rules that changed on every load. The new rules come into force with the generation, and the sets they use are the same sets, so no rule ever meets an empty set (inference from the result and part A's account; the measurement stands either way).
- **Make before break let nothing through at any size.** With the interval `opened` it dropped 0.03% to 0.45% of allowed packets during back-to-back swaps: the new table's own window, in which its `nonpublic` can match before its `opened` does. With a hash `opened` it dropped none, at 1,000 and 90,000 entries.
- **Both steps in one transaction leaked,** at all three sizes (45, 12, and 1 packets), so the two transactions are needed.

### Between the two transactions, both tables hold

`partd_between.py`, 6,000 SYNs to each port in each step:

| tables | the allowed port | the dropped port |
|---|---|---|
| `pamir-a` alone, without pod 1's opening | 0 passed | 0 |
| `pamir-a` without, `pamir-b` with: **an opening only the new table has** | **0 passed** | 0 |
| `pamir-b` alone, with it | 6,000 passed | 0 |
| `pamir-b` with, `pamir-a` without: **an entry only the old table has** | **0 passed** | 0 |
| `pamir-a` alone, without | 0 passed | 0 |

- **While both hold, a packet must pass both:** a drop in either is final. An opening is in force only when the old table has gone, and an entry the new table lacks is closed as soon as the new table is in.
- The deletion took 7 to 30 ms and queued a constant 9.7 KB of events: no element messages, so its buffer cost does not grow with the table.
- With a hash `opened`, make before break dropped nothing at all, so the deletion opens no window of its own (the interval runs' drops fit the new table's load).

### Live connections, and the host's `nat` chain

`partd_host.py`. After each step the server and the host's service sent on every flow, a new connection was opened to each, and pod A's records were listed in both namespaces:

| step | the server's late TCP data, on the masqueraded connection | UDP, masqueraded | through the opening to the host | new masqueraded connection | pod A's records |
|---|---|---|---|---|---|
| netwall: `pamir-b` beside `pamir` | reached A | reached A | reached A | works, seen from 11.0.0.1 | all 3 kept, same ids |
| netwall: old deleted | reached A | reached A | reached A | works | kept |
| netwall: replaced whole in one transaction | reached A | reached A | reached A | works | kept |
| host: `pamir-b` beside `pamir` (two `nat` chains) | reached A | reached A | reached A | works, masqueraded once (seen from 11.0.0.1) | kept |
| host: old deleted | reached A | reached A | reached A | works | kept |
| host: replaced whole in one transaction | reached A | reached A | reached A | works | kept |
| netwall, then host: the rewrite | reached A | reached A | reached A | works | kept |
| **host: no table at all for a second** | **reset by the host** | **lost** | reached A | **timed out** | kept |
| host: loaded again | (the connection was dead) | reached A again | reached A | works | kept |

- **Two `nat` chains at once change nothing.** A new connection is masqueraded once, and an existing one keeps its binding, which lives in its conntrack record.
- **No swap or rewrite of either table lost a record or a flow;** records keep their ids when the table that made them is deleted.
- **What does break masquerading is a moment with no `nat` chain at all.** The server's packet is then no longer turned back toward the pod, the host answers it with a reset, and new connections fail until the table is back. That is the case of a whole load after a foreign flush, and of part A's "absent" load; a restart that keeps a table never meets it.

### Costs per change

| pods × openings | whole load (part A) | make before break, interval `opened`: new + old deleted | the same, hash `opened` | rewrite, hash `opened` | rewrite, interval `opened` | add one pod in place | remove one pod in place, hash `opened` |
|---|---|---|---|---|---|---|---|
| 0 × 1 | 10 | 9.5 + 7.2 | 8.1 + 8.3 | 9.8 | 7.9 | 3.7 | — |
| 100 × 1 | 12 | 12 + 8.5 | 9.8 + 8.4 | 12 | 19 | 3.6 | — |
| 100 × 3 | 13 | 13 + 7.9 | 14 + 10 | 14 | 50 | 3.6 | — |
| 1,000 × 1 | 27 | 27 + 9.7 | 23 + 8.2 | 20 | 176 | 5.3 | 7.9 |
| 1,000 × 3 | 41 | 42 + 8.5 | 47 + 8.7 | 45 | 1,155 | 4.7 | — |
| 3,000 × 1 | 48 | 42 + 7.7 | 32 + 8.4 | 51 | 1,134 | 3.7 | — |
| 3,000 × 3 | 114 | 112 + 10 | 89 + 9.7 | 122 | not run (159 s at 90,000) | 5.1 | 8.5 |
| 10,000 × 1 | 126 | 122 + 9.4 | 105 + 10 | 118 | not run (159 s at 90,000) | 4.6 | — |
| 10,000 × 3 | 377 | 407 + 13 | 281 + 15 | 367 | not run (159 s at 90,000) | 4.4 | 9.9 |
| 30,000 × 1 | 348 | 401 + 14 | 275 + 14 | 357 | not run (159 s at 90,000) | 5.1 | 7.6 |
| 30,000 × 3 | 1,232 | 1,339 + 20 | 825 + 30 | 1,000 | not run (159 s at 90,000) | 12 | 9.2 |

| pods × openings | buffer charge: whole load | make before break, hash: new table | its deletion | rewrite, hash `opened` |
|---|---|---|---|---|
| 0 × 1 | 29 KB | 18 KB | 10 KB | 31 KB |
| 100 × 1 | 48 KB | 35 KB | 10 KB | 65 KB |
| 100 × 3 | 90 KB | 69 KB | 10 KB | 130 KB |
| 1,000 × 1 | 234 KB | 180 KB | 10 KB | 354 KB |
| 1,000 × 3 | 648 KB | 508 KB | 10 KB | 1.0 MB |
| 3,000 × 1 | 648 KB | 508 KB | 10 KB | 1.0 MB |
| 3,000 × 3 | 1.9 MB | 1.5 MB | 10 KB | 3.0 MB |
| 10,000 × 1 | 2.1 MB | 1.6 MB | 10 KB | 3.3 MB |
| 10,000 × 3 | 6.2 MB | 4.9 MB | 10 KB | > 8.4 MB (overflowed the meter) |
| 30,000 × 1 | 6.2 MB | 4.9 MB | 10 KB | > 8.4 MB (overflowed the meter) |
| 30,000 × 3 | > 8.4 MB (overflowed the meter) | > 8.4 MB (overflowed the meter) | 10 KB | > 8.4 MB (overflowed the meter) |

The whole load and the in-place changes are part A's. Make before break costs about one whole load plus 7 to 30 ms. Its new table charges the buffer about 163 bytes per entry with a hash `opened`, and its deletion 10 KB. The rewrite costs about one whole load in time with a hash `opened`. Its flushes queue a message for every element removed, so it charges about 330 bytes per entry, twice a whole load. With the interval `opened` the rewrite is slow from 1,000 entries (part A's 159 s at 90,000).

### Design 2 following an alternating name

The follower's `mbb=1`: each load writes the whole table under the other of `pamir-a` and `pamir-b`, then deletes the old name. It needed two changes:

- **The filter:** a transaction concerns pamird when it names family `inet` and a table `pamir` or `pamir-*`. It must cover both names, and an old name left by a crash between the two transactions.
- **The count of its own transactions:** a load is now up to two. The follower records how many of them committed (the second runs only if the first did), and takes the load as its own when g1 = g0 + that number, or when exactly that many transactions in (g0, g1] named a `pamir` table. A load killed in either transaction counts any named transaction as foreign, as in part B.

Run (`judge.py`'s rules; `r47/out/d-judge.md`):

| case | design | verdict | loads: own changes / retries / reloads | foreign transactions naming the table | ENOBUFS | failed or killed loads | loads after the foreign programs stopped | table right | follower CPU, ms | small listener: losses without ENOBUFS |
|---|---|---|---|---|---|---|---|---|---|---|
| between-mbb | gen | pass | 132 / 0 / 67 | 67 | 0 | 0 | 0 | yes | 481 | 0 (of 255 gaps, 288 ENOBUFS) |
| big-default-changes-mbb | gen | **loops** | 1 / 0 / 447 | 0 | 448 | 0 | 0 | yes | 2058 | 0 (of 673 gaps, 6684 ENOBUFS) |
| big-default-mbb | gen | pass | 1 / 0 / 0 | 0 | 1 | 0 | 0 | yes | 14 | 0 (of 0 gaps, 12 ENOBUFS) |
| big-sized-mbb | gen | pass | 17 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 1021 | 0 (of 24 gaps, 1710 ENOBUFS) |
| churn-mbb | gen | pass | 84 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 368 | 0 (of 102 gaps, 107 ENOBUFS) |
| churn-two-mbb | gen | pass | 141 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 402 | 0 (of 116 gaps, 171 ENOBUFS) |
| churn-two-mbb-inner | gen | pass | 135 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 470 | 0 (of 145 gaps, 156 ENOBUFS) |
| fail-mbb | gen | pass | 148 / 15 / 0 | 0 | 0 | 47 | 1 | yes | 420 | 0 (of 146 gaps, 163 ENOBUFS) |
| flush-100-mbb | gen | pass | 106 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 464 | 0 (of 242 gaps, 290 ENOBUFS) |
| flush-100-two-mbb | gen | pass | 153 / 0 / 100 | 100 | 0 | 0 | 0 | yes | 488 | 0 (of 217 gaps, 283 ENOBUFS) |
| flush-100-two-mbb-inner | gen | pass | 130 / 0 / 99 | 100 | 0 | 0 | 0 | yes | 532 | 0 (of 236 gaps, 265 ENOBUFS) |
| flush-continuous-mbb | gen | pass | 27 / 0 / 814 | 814 | 0 | 0 | 0 | yes | 839 | 0 (of 740 gaps, 1101 ENOBUFS) |
| flush-once-mbb | gen | pass | 106 / 0 / 1 | 1 | 0 | 0 | 0 | yes | 405 | 0 (of 143 gaps, 157 ENOBUFS) |
| idle-mbb | gen | pass | 55 / 0 / 0 | 0 | 0 | 0 | 0 | yes | 88 | 0 (of 20 gaps, 88 ENOBUFS) |
| kill-mbb | gen | pass | 136 / 0 / 9 | 0 | 0 | 9 | 1 | yes | 504 | 0 (of 180 gaps, 251 ENOBUFS) |
| mixed-max-mbb | gen | pass | 704 / 35 / 490 | 502 | 0 | 64 | 0 | yes | 4824 | 0 (of 1599 gaps, 5220 ENOBUFS) |
| small-buffer-mbb | gen | **loops** | 4 / 0 / 1042 | 0 | 1045 | 0 | 1 | yes | 809 | 0 (of 1531 gaps, 1566 ENOBUFS) |
| tamper-mbb | gen | pass | 108 / 0 / 60 | 60 | 0 | 0 | 0 | yes | 415 | 0 (of 223 gaps, 246 ENOBUFS) |

- **Its own two transactions did not confuse it:** no reload in the idle, churn, sized-buffer, and two-namespace cases.
- **Everything else matched part B's design 2:** reloads equal to the foreign transactions, the table right at the end, and loops only where a load's events overflow the buffer while another table changes.
- **The listeners** saw 140,243 transactions in part D's runs, none out of order, and every gap with an `ENOBUFS` (`r47/out/d-orderchk.txt`).
- **The tamperer** changes either name at random. Its changes to the live table were taken as foreign, 60 of 60.

### The third candidate: applying a difference by handle

I did not build it, since the rewrite does the same thing more simply. Listing the table, comparing rules, and replacing them by handle (`replace rule … handle N`) in one transaction would keep the sets, as the rewrite does, and so would open no window either (inference). But it needs a parser for `nft`'s listing and a comparison, and it can no more change a set's type or a base chain's hook in place than the rewrite can. It also leaves the risk that a rule listed differently from how it was fed (part B's note on `nft`'s output) is taken for a change.

### What the rewrite cannot do

Inference from nftables' rules, not run:

- **It cannot change a set's type or flags,** or a base chain's type, hook, or priority, because those cannot be changed in place.
- **A set added or replaced in the same transaction is a new set.** If it is an interval set, it matches nothing until the commit ends, while the new rules that use it are in force: part A's window, for that set's rule.
- **So the rewrite is right exactly when the kernel's sets and chains have the definitions pamird renders,** whatever their elements and rules. An upgrade of Pamir that changes a set or a chain must use make before break. A base chain's policy can be changed in place (not run).

### What pamird should run at a restart

1. **Look at what is there:** the `pamir` tables in the namespace, and the definitions of their sets and chains without elements (`nft -t list table`, or the same over netlink). A version that pamird stamps on the table (`comment "pamir netwall 3"`) would make the check one comparison, but comparing the definitions also catches a chain or set added by hand.
2. **No table:** a whole load, as at a first start.
3. **One table whose sets and chains have the rendered definitions:** the rewrite, in one transaction. It keeps the name and drops nothing. It costs one whole load's time and twice its events, so the listener's buffer must hold 330 bytes per entry for it.
4. **Anything else** (an upgrade that changed a set or a chain, an unknown chain, or two `pamir` tables left by a crash mid-swap): make before break, to a name that is not in use. Then delete every other `pamir` table in the second transaction. It lets nothing through, and drops nothing with a hash `opened`.
5. **The same rule serves the follower's reload** after a foreign change that leaves the table in place (part B): the rewrite, not a whole load.

**`opened` should be a hash set for all of this** (part A): with the interval `opened`, the rewrite takes over a second from 1,000 entries, and make before break drops some allowed packets.

**If make before break is to keep a fixed name,** a second swap back (`pamir-b` to `pamir`) costs one more whole load. That is affordable for an upgrade, which is rare. Otherwise the table's name alternates, which the follower handles and an operator's `nft list table inet pamir` does not.

### One writer with make before break, against two writers

- **Both are safe now:** make before break lets nothing through, and so does the rewrite. One writer would render every change whole and swap it in one of these ways, with no in-place code and no difference to compute.
- **The cost is what separates them.** Per change, at 10,000 entries, make before break with a hash `opened` costs 115 ms and the rewrite 118 ms, against 4.6 ms to add a pod and 8–10 ms to remove one in place. At 90,000 entries: 855 ms or 1,000 ms against 12 ms and 9 ms. Each whole change also queues 163 to 330 bytes of events per entry, which the follower reads beside Docker's churn, and the buffer must hold.
- **Below about 1,000 entries,** one writer costs 20–30 ms a change, and the difference hardly matters.

**I would still build two writers:** in-place changes for pods and host changes, and the rewrite (or make before break where the structure differs) for the restart and for repairs. If the owner prefers one writer for its simplicity, I would use the rewrite rather than make before break: it is as safe, it drops nothing even with an interval `opened`, it keeps the table's name, and the follower needs no change. Its price is twice the events.

### Corrections to parts A to C

Made in place above, each marked "(corrected by part D)":

- **Part A, item 7:** a load at pamird's start replaces no table only at the first start after a boot. At a restart, after an upgrade, or for a reload after a foreign change that left the table, the table is in force, and a whole load opens the window.
- **Part A, item 7:** flushing every set and filling it again, which part A found too slow at size, is fast with a hash `opened`. With the chains flushed and refilled too, it is the rewrite, which needs no guard.
- **Part B:** design 2 under make before break filters on `pamir` and `pamir-*` and counts its own transactions per load. Run, it passed as part B's design 2 did.

## What contradicts the plan

In `pamir/pamir-netwall-plan.md`, as it read when this spike began:

- **Question 10 and section 4.**
  - **"No packet meets half a table either way" is false for a whole load.** A replacement lets packets to `nonpublic` addresses through for up to 131 ms at the largest size (part A, item 7).
  - **"One writer"** (a whole load for every change) therefore opens that window at every pod's start and end, on the wall that holds pods in. I would keep the design document's two writers: whole loads only for an absent table, and changes in place otherwise, folded as the plan folds loads.
  - **The system test it asks for** ("time a load of a table with ten thousand entries"): 126 ms at 10,000 × 1, and 377 ms at 10,000 × 3.
- **Section 8, "Each socket keeps the kernel's usual buffer … a loss costs one comparison and nothing needs reading again."** Under either proposed design, a loss costs a load. With the usual buffer, a load of more than about 900 entries makes its own loss, and the follower loads without end. The buffer must be forced to hold a whole load's events (29 KB plus 206 bytes per entry, about 18.6 MB at 90,000) with headroom.
- **Question 12, option 3: "a load is counted only once `nft` has reported it done, so the number is never above the count of pamird's own unread events."** It is above it whenever an `nft` exits 0 having committed nothing, which an in-place add of an existing element does. With whole replacements alone it holds. And "the machine reads no event while a load runs" is the cause of design 1's loop.
- **Question 12's tests.**
  - "One load is exactly one transaction that names the table, and a load that fails is none": both confirmed.
  - **A load whose `nft` is killed** may have committed (5 of 52 kills did), and its exit says nothing either way. Section 6 calls a run past its deadline "failed", but the table may hold the new text.
- **Question 16, delaying an address's reuse,** is not the remedy for a dead pod's connections: part C's deletion, after the veth goes, is. Records left alone live up to five days in each namespace.
- **Pamird's start (section 7):** a whole load at a restart replaces a table that is in force, and opens part A's window while pods run. Part D's rewrite, or make before break where the structure differs, does not.
- **"What a host must have", "the netwall's sets of an address, an address and a port (5.6)".** If `opened` drops `flags interval`, it becomes a hash set, and the 5.6 requirement (concatenations in interval sets) may no longer apply to it (inference; I did not check older kernels).

## Versions

- Linux 7.0.0-34-generic, x86-64, 8 cores
- nftables v1.1.6
- rootlesskit 3.2.0
- Python 3.14.4 (the harnesses), Rust 1.100.1 with libc 0.2 (the follower and the ctnetlink tool), debug builds

## Not run, and inferred

- **Kernel 5.19.** Everything ran on 7.0. What part C says of 5.19, and what part B's third design says of `NFT_TABLE_F_PERSIST`, is read and not run.
- **A forced receive buffer above 8 MiB.** That needs `CAP_NET_ADMIN` in the host's user namespace, and the spike ran without it. The 18.6 MB for the largest table is extrapolated from six measured sizes.
- **Real root.** The netwall's real namespace is made by root, not under a user namespace. I expect the same results for everything here except the buffer cap and the conntrack limit, which item 7 covers (inference).
- **The kernel's code.** The account of why a replacement leaks (the generation flips before interval sets swap) and of why `nf_conntrack_max` is read-only is my reading of the kernel, not checked against its source on this machine. The measurements stand either way.
- **IPv6, iptables-nft as the foreign program,** and an operator's `nft` on a pamird that crashed mid-load.
- **Part D:**
  - The rewrite was not run with a set or chain whose definition changes; what it cannot do there is inference.
  - Make before break was not run in pamird's restart order (two tables left by a crash mid-swap); the state with both tables holding was run.
  - The difference applied by handle was not built.

## Scripts

All under `r47/`; each says how to run it at its top. Everything runs inside `rootlesskit unshare -n`.

- `gen.py`: renders the two tables, one pod's change, and the variants.
- `parta.py`, `thresh.py`, `burst.py`, `burstdel.py`, `hashset.py`, `packets.py`, `tables_md.py`: part A.
- `txcheck.py`: part B, item 1.
- `foreign.py`, `partb.py`, `partb_all.sh`: part B's foreign programs, cases, and judging.
- `own2.py`: the first probe of an owned table.
- `peer.py`, `partc.py`, `partc_cost.py`: part C.
- `partd.py` (the texts), `partd_packets.sh` with `packets.py`, `partd_between.py`, `partd_host.py`, `partd_cost.py`, `partd_partb.sh` with `partb.py` (`MBB=1`), `partd_table.py`: part D.
- `follow/`: the crate (`follow` and `ct`). Build with `cargo build --offline`; its `target/` is removed.
- `out/`: every result as JSON and text. `tables.md` is part A's tables. `judge.md`, `orderchk.txt`, `d-judge.md`, and `d-orderchk.txt` hold what `judge.py` and `orderchk.py` read from parts B's and D's per-case logs, which were removed for size (98 MB). The rendered tables (`tables/`, 77 MB) were removed too; the scripts render them again.
