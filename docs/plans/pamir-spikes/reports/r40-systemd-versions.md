The small check: which hosts spike 27's units work on

**A socket unit's `NetworkNamespacePath=` takes effect from systemd 242, and I ran it working from 243.**
- **243 and up:** on systemd 243 (Fedora 31), 245 (Ubuntu 20.04), 247 (Debian 11), 249 (Ubuntu 22.04), 252 (Debian 12 and AlmaLinux 9) and 255 (Ubuntu 24.04), spike 27's units, unchanged, did all three things:
  - the socket bound in the floor's namespace and nowhere else;
  - the relay answered a pod's query over UDP and TCP on the sockets it was handed;
  - the early oneshot came up before `sockets.target` with no ordering cycle.

  A `WatchdogSec=10` unit whose notify stopped (SIGSTOP) was killed with SIGABRT and restarted on every one.
- **242:** systemd's NEWS for 242 introduces the setting for "service or socket units". The same release made `PrivateNetwork=` and `JoinsNamespaceOf=` "have an effect on .socket units: when used the listening socket is created within the configured network namespace instead of the host namespace". So 242 is where socket units began making their sockets in a namespace. No distro image with 242 was at hand.
- **Older (239, AlmaLinux 8) is the dangerous case:**
  - it **ignores the setting**, logging only `Unknown lvalue 'NetworkNamespacePath' in section 'Socket'`, and **binds in the host's namespace**;
  - with the address on the floor's loopback alone, the bind fails (`Cannot assign requested address`, the socket unit `failed`, the relay never starts);
  - **with the same address also on the host's loopback, the socket unit came up active, bound in the host's namespace and not the floor's**.

  It doesn't refuse the unit.
- **So install's check should be behaviour, not only a version.** Refuse to install where `systemctl --version` is below 242. Then, after the socket unit starts, confirm that the resolver's sockets are in the floor's namespace (`ss` inside it, or the relay checking the netns of the sockets it is handed) and that nothing on the host's namespace holds them, and refuse if not.
  - Also run `systemd-analyze verify` on the unit before enabling it; on 239 it prints the `Unknown lvalue` line, a cheap early refusal.
  - The relay itself can check: it gets its sockets as file descriptors, and `SO_NETNS_COOKIE` or `ioctl(SIOCGSKNS)` on one names the namespace it lives in. Compared with the floor's pin, that catches a wrong namespace whatever made the socket.

| distro | systemd | the socket in the floor | the relay answers (UDP, TCP) | early oneshot, ordering | the address also on the host's lo | watchdog kill and restart |
|---|---|---|---|---|---|---|
| AlmaLinux 8 | **239** | **no**: `Unknown lvalue 'NetworkNamespacePath'`; bind in the host's namespace fails, the socket unit `failed`, the relay not started | no (timeout, refused) | fine (floor-init ran first) | **socket active, bound in the host's namespace** | yes |
| Fedora 31 | 243 | yes, held by systemd and handed to the relay | 192.0.2.10, 192.0.2.10 | fine | still the floor's only | yes |
| Ubuntu 20.04 | 245 | yes | yes | fine | floor only | yes |
| Debian 11 | 247 | yes | yes | fine | floor only | yes |
| Ubuntu 22.04 | 249 | yes | yes | fine | floor only | yes |
| Debian 12 | 252 | yes | yes | fine | floor only | yes |
| AlmaLinux 9 | 252 | yes | yes | fine | floor only | yes |
| Ubuntu 24.04 | 255 | yes | yes | fine | floor only | yes |

The watchdog column, every row:
- systemd's journal reads `Watchdog timeout (limit 10s)!`, then `Killing process … with signal SIGABRT`, `Failed with result 'watchdog'`, `Scheduled restart job`;
- a new main PID was running 13 s after the SIGSTOP. That includes 239, where the watchdog long predates it.

## How it ran

- **Setup:** one privileged podman container per distro, booting its own systemd as PID 1 (`/sbin/init`), with `--dns 127.0.0.1` so the machine's resolver is the dnsmasq that spike 27 used as the upstream.
- **What was installed:** spike 27's units copied in unchanged (`pamir-floor-init.service`, `pamir-relay.socket`, `pamir-relay.service`, `pamird.service`), with its floor-init and pamird stand-ins and its dnsmasq config. The relay binary is a static musl build of the spike's relay, which takes `LISTEN_FDS`. All enabled as spike 27's install did, then **the container was booted again**, so the order is the boot's own.
- **After boot:**
  - each unit's state;
  - the journal for the units and for any ordering cycle or unknown setting;
  - port 53's sockets inside the floor and in the host's namespace;
  - a pod namespace behind the floor (spike 27's pod.sh) running `dig @10.250.0.1 a.test` over UDP and TCP.
- **The dangerous case:** `10.250.0.1/32` added to the host's own loopback too, the socket unit started again, and where its socket landed.
- **The watchdog:** a transient unit (`systemd-run -p Type=notify -p WatchdogSec=10 -p Restart=always`) running the spike-31 stand-in, which notifies every 5 s from its serving loop; SIGSTOP; read 13 s later.

**Images:**
- Debian 11's repositories have moved to archive.debian.org (its LTS ended in August 2026). Its image was built from the archive; the first attempt from deb.debian.org failed and that container didn't boot.
- Fedora 31's packages came from archives.fedoraproject.org.
- Every distro asked for booted systemd; none had to be left out.

## On a host with no systemd (Alpine, OpenRC): not run

What the three things would take there:

1. **The resolver's sockets in the floor's namespace.** Some root process has to make them, since joining the floor takes `CAP_SYS_ADMIN` and the relay mustn't keep it. Two ways:
   - **pamird makes them and hands them to the relay**, which already accepts sockets the systemd way (`LISTEN_FDS`). pamird (root, already in the floor's business) binds UDP and TCP 53 inside the floor from a thread that has joined it, then starts the relay with the two descriptors inherited, or passes them over a unix socket. The relay never holds `CAP_SYS_ADMIN` at all. I'd take this one.
   - **The relay starts with `CAP_SYS_ADMIN`, binds them itself from a thread in the floor, then drops to `CAP_SYS_RESOURCE` alone** (`setresuid` to pamir-relay with `PR_SET_KEEPCAPS`, then `capset`). That works, but every relay start is briefly a process that may join namespaces.
2. **The early ordering:** OpenRC's `depend() { need pamir-floor; }` in the relay's script, with pamir-floor's script making and pinning the namespace. There is no socket activation to order against.
3. **The watchdog:** none. OpenRC's `supervise-daemon` (`supervisor=supervise-daemon`, `respawn_delay`, `respawn_max`) restarts a program that exits, but has no liveness notify. A hung relay stays hung unless something checks it. pamird could:
   - send a periodic round trip on the relay's control socket and kill it (SIGKILL, or SIGABRT followed by SIGCONT, since a stopped process acts on neither SIGABRT nor SIGTERM until continued) when it misses, leaving `supervise-daemon` to restart it;
   - and the reverse for pamird, from a small checker or the relay.

   `mlockall` needs the memlock limit raised in the init script (`rc_ulimit="-l unlimited"`).

## Versions

- systemd 239, 243, 245, 247, 249, 252 (two), 255, as packaged by each distro (full strings in results.txt)
- podman with crun on the host, kernel 7.0.0-34-generic, cgroup v2
- the spike's relay (static musl) and the spike-31 stand-in for the watchdog

## Scripts

/home/ben/pamir-spikes/r40/:
- img/deb.Containerfile, deb11.Containerfile, rpm.Containerfile, fedora31.Containerfile;
- run.sh: per distro, on the host;
- inside.sh: `install`, `check`, `danger`, `watchdog`.

Outputs: results.txt, results-debian11.txt. The containers have been removed; the images `localhost/pamir-sdv:*` stay until the final cleanup.
