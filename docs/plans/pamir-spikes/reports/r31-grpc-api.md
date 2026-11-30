Spike results for spike 31: Pamir's API over gRPC, reached by a TypeScript client through an import

**A TypeScript client works through an import with the stamp, under gVisor and under runc, and nothing found argues against the decision.**
- **tonic reads the relay's PROXY v2 stamp ahead of HTTP/2 without trouble.** The stand-in reads it on each accepted connection before handing the connection to tonic, through tonic's `Connected` trait, and every call on that connection sees the calling pod (`pod ns1/cli-runsc`).
- **`@grpc/grpc-js` dials the import's unix path** with a `unix:` target. **Connect (`@connectrpc/connect-node`, speaking gRPC) does too**, given Node's http2 a connection of its own (`nodeOptions.createConnection: () => net.connect(path)`), and it is the less code.
- **Exec latency is in line:** a keystroke through a real containerd exec has a median of 2.6 ms (gVisor) and 1.6 ms (runc), against 1.1 and 0.6 ms for 16 bytes over a plain connection on the same path.
- **A flood doesn't stall a watch.**

Three things for the plan:
1. **HTTP/2's default 64 KiB flow-control windows cap a stream** at about 26 MiB/s (gVisor) and 66 MiB/s (runc) on this path. Raising both ends' windows to 4 MiB doubles that. Bulk data at plain-connection speeds (250–1,000 MiB/s) wants a plain connection, not a gRPC stream.
2. **A listing of 1,000 realistic pods is 6.5 MB, over gRPC's 4 MB default.** Paginate, stream, or raise the client's limit.
3. **A client must set keepalive to notice a stand-in that vanished without closing.** By default nothing pings, so it waits forever.

Versions: tonic 0.14, prost 0.14, tonic-reflection 0.14 (Rust, static musl). `@grpc/grpc-js` 1.14.7 with ts-proto 2.23.9; `@connectrpc/connect` and `connect-node` 2.3.0 with `@bufbuild/protobuf` and `protoc-gen-es` 2.17.0. TypeScript 7.0.2, esbuild 0.28.2, Node 24.22.3 in the pod (Alpine; yaac's server image also has Node 24), grpcurl 1.9.3, gVisor release-20261116.0, containerd 2.4.1.

Setup: the stand-in listens on the namespace's `api.sock` (`root:pamir-relay 0660`), reading the stamp. A plain `raw.sock` beside it, also stamped, is for comparisons (echo or flood). `host.sock` (`root 0600`) reads no stamp and knows its caller by `SO_PEERCRED`. The client pod imports `api` and `raw`. Its netshim (new `--import NAME`) binds `/run/pod/NAME.sock` and carries each connection to the relay's `import-NAME.sock`; the relay stamps it and connects the namespace's socket. The client is bundled with esbuild and runs as `node /client/client.js` in the pod. An exec is a real exec through containerd: the stand-in runs `ctr t exec [-t]` on a pty of its own (a terminal) or on pipes, in a second pod (gVisor). The latencies include that path.

## 1. It works at all

| | gVisor client pod | runc client pod |
|---|---|---|
| unary `WhoAmI` | `{"caller":"pod ns1/cli-runsc","connection":"1"}` | `{"caller":"pod ns1/cli-runc",…}` |
| server-streaming `Watch` | events arrive, each naming the pod; client cancel → stand-in logs "ended by the client" | same |
| two-way `Exec` with a terminal | output `24 80`, then `40 120` after a resize, `got:hello`, then exit status 7 as the last message | same |

**Libraries and generators:**
- **`@grpc/grpc-js` + ts-proto** (`outputServices=grpc-js`, and **`forceLong=bigint`**: ts-proto's default decodes `int64` as a JS number and *throws* on a nanosecond timestamp, which failed the watch with `INTERNAL` until changed). It dials `unix:/run/pod/api.sock` directly. This is the one used for the measurements.
- **Connect + protoc-gen-es**: `createGrpcTransport({ baseUrl: "http://pamir.invalid", nodeOptions: { createConnection: () => net.connect(path) } })` reaches the same import. Unary, watch and exec all worked from the pod. It is less code: async iterators instead of event handlers, one `for await` per stream. The generated file is 524 lines against ts-proto's 2,064. It also has an in-memory transport for fakes (8).

## 2. Exec

- **A keystroke's round trip** (one byte typed into a terminal exec of `cat > /dev/null`, echoed by the terminal), 300 samples:

  | | gVisor median / p99 | runc median / p99 |
  |---|---|---|
  | keystroke through the exec (gRPC + containerd + the container's terminal) | 2.57 / 7.92 ms | 1.58 / 4.06 ms |
  | 16 bytes through gRPC's own `Echo` stream (no containerd) | 2.06 / 5.93 ms | 0.93 / 2.44 ms |
  | 16 bytes over a plain connection, same path (import → relay → stamped socket) | 1.11 / 3.74 ms | 0.60 / 2.71 ms |

  gRPC itself adds 0.3–1.0 ms over a plain connection; the exec path adds 0.5–0.6 ms more. Spike 13's 16-byte reference is the plain row.
- **Throughput of a command's output** (512 MiB):
  - exec output: 16 MiB/s (gVisor client) and 19 MiB/s (runc client);
  - `ctr t exec` alone, on the host with no gRPC: **35 MiB/s**, so the exec path through containerd is the main limit, not gRPC;
  - a plain connection on the same path: 244–253 MiB/s (gVisor) and 839–1,005 MiB/s (runc);
  - gRPC's own ceiling (`Echo`, both ways): **26–27 MiB/s (gVisor) and 62–70 MiB/s (runc) with the default 64 KiB windows** (the window over a round trip of about 2 ms and 1 ms), **47 and 130 MiB/s with 4 MiB windows** on both ends (tonic `initial_stream_window_size`/`initial_connection_window_size`, grpc-js `grpc-node.flow_control_window`). The exec's output didn't change with them.
- **A resize in order with input:** a resize followed at once by input, in one stream: the command saw the new size 20 of 20 times on each runtime.
- **The exit status as the last message:** yes (7, 3, 137 as the cases gave).
- **The client cancelling:** the stand-in saw it 4 ms after the client's cancel and killed the command; it exited 137 about 50 ms later, and nothing was left in the target pod. **Note:** a client's cancel arrives at a tonic handler as its request stream simply ending, the same as a half-close. The reliable signal is the response stream being dropped (`Sender::closed()`), so a handler must watch that, not its input.
- **An exec without a terminal refusing a resize:** `FAILED_PRECONDITION: the command has no terminal to resize`.

## 3. One connection for everything

All of a client's calls rode one HTTP/2 connection: `WhoAmI` reported connection 1 throughout. A watch (an event every 20 ms, latency from the stand-in's send time to the client's receipt, same clock), 500 events per phase:

| | gVisor median / p99 | runc median / p99 |
|---|---|---|
| no flood | 1.08–1.56 / 2.3–5.2 ms | 0.55–0.71 / 1.8–1.9 ms |
| an exec's output flooding, same connection (42 / 102 MiB/s) | 1.22 / 4.86 | 0.60 / 2.32 |
| `Echo` flooding both ways, same connection (32 / 76 MiB/s) | 1.57 / 10.90 | 0.66 / 5.49 |
| the exec flood on a second channel (its own connection) | 0.67 / 3.14 | 0.27 / 0.85 |
| the `Echo` flood on a second channel | 0.88 / 10.39 | 0.30 / 5.74 |

**The watch isn't held up:** medians are unchanged under a flood. The p99 rises under a full-speed `Echo` flood, by the same amount on its own connection as on the shared one, so that is the client's own CPU (Node's event loop), not HTTP/2 queueing. A second channel for bulk streams isn't needed for a watch's sake.

## 4. Restarts

A watch (re-subscribed on error, with `waitForReady`) and a terminal exec open; the stand-in restarted at 8 s, the relay at 22 s:

| | gVisor client | runc client |
|---|---|---|
| stand-in restarted: what the calls see | watch and exec: `UNAVAILABLE` ("Connection dropped") | same |
| the watch delivering again | **1.02 s** after it ended, on a new connection the stand-in logged as `pod ns1/cli-runsc` (stamped) | 1.01 s, stamped |
| relay restarted | watch `UNAVAILABLE`, delivering again **1.02 s** later, stamped | 1.01 s |

- The 1 s is grpc-js's initial reconnect backoff (`grpc.initial_reconnect_backoff_ms`, default 1,000), which a client can lower.
- An exec isn't resumed: the client sees `UNAVAILABLE` and must start it again.
- The command ended with the stand-in (its pty closed); nothing was left running in the target pod.
- Without `waitForReady`, a re-subscribe during the backoff fails at once, again and again (a tight loop of `UNAVAILABLE: No connection established`), so a client must set it or back off itself.

## 5. Idle

With a watch open and nothing happening, two minutes, context switches summed over every thread:

| | context switches in 120 s |
|---|---|
| stand-in (tonic, 4 threads) | **0** |
| relay | **0** |
| runc client pod's netshim | **0** |
| runc client's Node (7 threads) | 28 (its own timers) |
| gVisor client pod's sentry (host side, every thread; 10 minutes of `strace -c`) | 5,441 system calls in 600 s, about 9/s, gVisor's own background (futex, nanosleep) |

A 10-minute `strace -c` of the stand-in, relay and netshim recorded no completed system call at all: each sat in one `epoll_wait`. **Nothing pings**: grpc-js sends no keepalive by default, and tonic's server sends none.

**A stand-in that vanished without closing** (frozen with `SIGSTOP`, a watch open):
- with no keepalive, the client was still waiting 90 s later and would never notice;
- with `grpc.keepalive_time_ms: 10000`, `grpc.keepalive_timeout_ms: 5000` and `grpc.keepalive_permit_without_calls: 1`, the watch failed with `UNAVAILABLE` 15 s after it opened (the first ping unanswered).

So a client that must notice sets those three options; tonic answers pings by default.

## 6. Size and limits

- **Listing:** a realistic pod encodes to 6.5 KB (3 containers, 25 env vars and 6 mounts each, 8 labels, 2 sockets, 2 imports). 100 pods: 0.65 MB; 500: 3.25 MB; **1,000: 6.5 MB, refused by the client with `RESOURCE_EXHAUSTED: Received message larger than max (6508480 vs 4194304)`**; 5,000: 32.7 MB. At this size about 640 pods fit in 4 MB. The listing needs paging or a stream, or the client must raise `grpc.max_receive_message_length`.
- **Bundle cost:**

  | | grpc-js + ts-proto | Connect + protoc-gen-es |
  |---|---|---|
  | whole client bundled (esbuild, node) | 1,026 KB (467 KB minified) | 304 KB (144 KB minified) |
  | with npm packages left external, as tsup does | **65 KB** (34 KB minified): ts-proto's generated encoders | **5.2 KB** (3.8 KB minified) |
  | generated source | 64 KB, 2,064 lines | 14 KB, 524 lines |
  | runtime packages on disk | `@grpc/grpc-js` 4.6 MB | `@connectrpc/connect` 1.6 MB, `connect-node` 0.35 MB, `@bufbuild/protobuf` 3.0 MB |

## 7. By hand

With reflection on, `grpcurl -plaintext unix:///run/pamir/host.sock list` lists `pamir.v1.Pamir` and the reflection service. `describe` prints every rpc and message (`ExecInput`'s oneof included). `pamir.v1.Pamir/WhoAmI` answers with the caller by `SO_PEERCRED` (`uid 0 gid 0 pid …`), and `-d '{"namespace":"ns1","count":2}' … /ListPods` returns two pods, all with no schema in hand. Note: this grpcurl build's `-unix` flag still dialed the path as TCP ("missing port in address"); the `unix://` target form works.

## 8. The fake

- **grpc-js:** an object typed as ts-proto's generated `PamirServer` interface, added to an in-process `grpc.Server` bound to a unix socket in a temporary directory, with the real generated client on it.
- **Connect:** an implementation of the generated service passed to `createRouterTransport`, entirely in memory with no socket, and the ordinary generated client on that transport.

The compiler holds both to the schema: a field of the wrong type fails to compile in either (`Type 'number' is not assignable to type 'string'`; Connect's `ServerStreamingImpl` mismatch for `seq: "one"`). grpc-js's interface also requires every method (`Property 'echo' is missing`), while Connect's router takes a partial implementation; an unimplemented method answers "unimplemented" at runtime.

## Not run

- Connect through the restart and keepalive cases (grpc-js only).
- An exec through containerd's API directly. The stand-in runs `ctr`; pamird would talk to containerd's task API and FIFOs, whose ceiling `ctr` alone put at 35 MiB/s.
- TLS (none on these sockets by design).
- A load of many clients at once.
- `@grpc/grpc-js`'s HTTP/2 window being adaptive (only a fixed 4 MiB was tried).

Scripts: /home/ben/pamir-spikes/r31/ (proto/pamir.proto; standin/ (Rust, tonic); ts/client.ts, client-connect.ts, fake-grpcjs.ts, fake-connect.ts; setup.sh, run.sh, restart.sh, idle.sh, idle2.sh, rest.sh). Outputs: basic.txt, rtt-tput.txt, tput.txt, floodwatch.txt, restart.txt, idle.txt, idle2.txt, rest.txt, grpcurl.txt. netshim's `--import` is in net-rs/src/bin/shim.rs.
