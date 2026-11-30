Spike results for spike 34: the registry's index, kept only in memory

**An index kept only in memory is sound, with three rules the plan should state:**
1. **Subscribe before building, and don't wait for the subscription to answer.** containerd's `Subscribe` sends nothing back, not even its headers, until the first event. A stand-in that awaited it before building would wait for something to change: mine hung that way after a containerd restart until a change came. The subscription runs in a task of its own, the build starts once the request is out, and events queue until the build is done. (A sentinel change the registry makes itself, and waits to see, would prove the subscription live before the build, if a 50 ms grace is thought too loose.)
2. **Rebuild on every reconnect; that is the whole answer.** containerd's stream has no replay. A record created while the watcher was reconnecting came as no event, and the rebuild caught it.
3. **A lease's expiry gives no event.** containerd has no lease events at all, and its collector removing an expired lease and its blob publishes nothing (no `/content/delete`). So the registry must drop a lease's blobs from the index at the expiry it set, not wait to be told. It is the only writer of those leases, so it knows the time.

**The numbers:**
- At 2,000 records over 200 repositories, the index builds in 0.17–0.24 s with manifests read 32 at a time (0.8 s one at a time) and costs about 8 MB of memory. It is bounded by reading each manifest from the content store; listing the records takes 10–18 ms.
- Changes by another client reach it 0.7–2.4 ms after containerd stamps them.
- The membership check costs 88 ns against a 4 MiB download's 7–8 ms.

Versions: containerd v2.4.1 (the spike node's), containerd-client 0.9 (Rust), kernel 7.0.0-34-generic. The stand-in builds the index from containerd's image records and the manifests they name, keeps it current from `/images/*` events, and adds leases labelled `pamir.dev/repository` with their blobs.

Data: 2,000 image records (`registry.local/project-NNN/app:tag-NNNNN`) over 200 repositories, in a namespace of their own. Each has 10–20 layers: 8 from one of 10 base families (shared across repositories), 2–6 of its repository's, and 0–4 of its own, with realistic sizes. Layers are named in manifests but not stored (the index reads only manifests); configs and manifests are stored, with the manifest's `gc.ref.content.config` label. That makes 4,000 blobs in the store, 8,917 distinct blobs named, and 10,437 repository-blob entries.

## 1. The build at start

| | one manifest at a time | 32 at a time |
|---|---|---|
| list 2,000 records | 9–18 ms | 10–16 ms |
| read 2,000 manifests (4.9 MB) | 760–825 ms | 135–198 ms |
| parse and index | 30–40 ms | 33–43 ms |
| memory (RSS growth) | about 8 MB | about 8 MB |

What bounds it is reading each manifest from the content store, one gRPC round trip each (about 0.4 ms apiece in sequence). Concurrency takes the build from 0.8 s to 0.17–0.24 s in all. A manifest names its config and layers, so nothing else need be read; the configs aren't needed for membership. Memory is the maps: about 0.8 KB per repository-blob entry with its digest string, so 10× the records would be about 80 MB.

## 2. Records changed by another client

`ctr images tag` (create) and `ctr images rm` (delete) against the namespace, the stand-in watching:

| change | applied, after containerd stamped the event |
|---|---|
| create, made while the stand-in was still building | arrived when the build finished (queued), then applied |
| create, create, create, delete | 2.4, 2.2, 1.4, 0.7 ms |
| deletes after the reconnect (3) | 0.7–0.9 ms |

A create's handling reads the record and its manifest; a delete only drops the record's entries. A tag added to a repository from another repository's image brings that image's blobs into it (+12 here) until the last such tag goes. The index recounts that repository from its remaining records and leases. BuildKit writing straight into the store creates a record through the same API (spike 30) and publishes the same `/images/create`. I didn't rerun BuildKit for this.

## 3. The event stream breaking, and containerd restarting

- **containerd killed:** the stand-in's stream broke at once (`Unknown`, the connection gone). It retried every 0.5 s while containerd was down, then reconnected, re-subscribed and rebuilt (0.18 s).
- **A change made in the gap:** a record created 0.16 s after containerd came back, while the stand-in was still in its backoff, never arrived as an event. The rebuild included it (2,003 records), and its later deletion arrived as an event and was applied.
- So a rebuild on every reconnect is the whole answer, provided the order is subscribe-then-build (rule 1).
- One trap, found the hard way: awaiting `Subscribe` before building blocks until containerd has an event to send. After a restart with nothing changing, the stand-in sat with a connected stream and no index.

## 4. A lease carrying its repository

| | result |
|---|---|
| an upload: a 4 MiB blob written under lease `upload-project-150_app-…`, labels `pamir.dev/repository=project-150/app` and `containerd.io/gc.expire=<+30 s>` | created; the blob is the lease's resource |
| a cross-repository mount: a blob project-001/app's manifest names, added (`AddResource`) to a lease for project-151/app | created; no manifest of project-151 names it |
| read back by a fresh process (the stand-in restarted) | both leases listed with their repository, expiry and blob; the index built by that process holds each blob in its repository (+1 distinct blob, +2 entries) |
| after the expiry, before anything sets the collector going | **both leases still listed, the upload's blob still in the store** |
| after a deletion (the collector runs) | both expired leases gone; the upload's blob collected; the mounted blob kept (project-001 still holds it) |
| events for any of that | `/content/create` for the upload, and **nothing** for the lease's creation, expiry or removal, or for the blob's collection |

So expiry is real but lazy, and silent. An index that kept a lease's blobs until told otherwise would count them past the expiry, possibly for good. The registry should time a lease's entries out itself at the expiry it wrote.

## 5. The membership check on a download

200 downloads of a 4 MiB blob through containerd's content API: 7.2–8.0 ms each with no check, 7.4–8.4 ms with the check (noise). The check alone (two hash lookups: the repository's set, then the digest in it) takes 88 ns. It adds nothing measurable.

## 6. A repository's byte count from the index

- **A blob several repositories hold counts in each.** The sum of the 200 repositories' counts is 80.7 GB against 22.6 GB of distinct blobs, since the base families' layers are counted in every repository that uses them. That is right for a quota meaning "what this repository makes the store keep", and over-counts for one meaning "what this repository alone frees". Removing a repository frees only the blobs no other holds.
- **An upload in flight counts in no repository.** An ingest (2 of 8 MiB written, uncommitted, under a project-152 lease) shows in containerd's `ListStatuses` with its ref and offset, but has no digest yet, so it is in no set. Its bytes are on disk all the same. A quota that must include them can read `ListStatuses` (the ingest's ref names its lease), or reserve an upload's declared size when it starts.
- **Sizes come from the manifests**, which state each layer's size, and for lease-held blobs from the content store's info. A manifest that lied about a size would skew the count until the blob is in the store. Taking sizes from the store's info only would cost a call per blob at build.
- Expired leases (section 4) are counted until the registry drops them.

## Not run

- BuildKit writing a record during the watch (it uses the same image API and event).
- An index at 10× scale.
- The sentinel change for proving a subscription live.
- Lease removal through the API by another client.
- A registry serving HTTP with this check (the cost was measured on the content API's read).

Scripts: /home/ben/pamir-spikes/r34/ (regindex/: `seed`, `index`, `watch`, `lease`, `leases`, `partial`, `dlcheck`, `counts`; watch.sh, leases.sh); outputs watch.txt, leases.txt. The seeded namespace `reg34` stays in the spike node until the final cleanup.
