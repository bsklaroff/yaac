#!/usr/bin/env python3
"""Spike 37 (e): pamird's logs call, following a container's log across the
relay's switches: read the oldest file, then each next one, waking on a watch
of the directory (inotify). Checks that every numbered line arrives in order.
  follow.py <dir> <name> <secs> [lag-per-file-s]
A lag makes it fall behind (a slow reader) to show what it then misses."""
import ctypes, glob, os, select, struct, sys, time
d, name, secs = sys.argv[1], sys.argv[2], float(sys.argv[3])
lag = float(sys.argv[4]) if len(sys.argv) > 4 else 0.0
libc = ctypes.CDLL(None, use_errno=True)
ino = libc.inotify_init1(os.O_NONBLOCK)
libc.inotify_add_watch(ino, d.encode(), 0x100 | 0x2 | 0x80)  # IN_CREATE | IN_MODIFY | IN_MOVED_TO
def seqs():
    return sorted(int(f.split(".")[-2]) for f in glob.glob(f"{d}/{name}.*.log"))
end = time.time() + secs
cur, f, buf = None, None, b""
last, gaps, lines, switches, missed_files, other = None, 0, 0, 0, 0, 0
def take(data):
    global buf, last, gaps, lines, other
    buf += data
    *done, buf = buf.split(b"\n")
    for l in done:
        if l.isdigit():
            n = int(l); lines += 1
            if last is not None and n != last + 1: gaps += 1
            last = n
        elif l and not l.startswith(b"T "): other += 1
while time.time() < end:
    if f is None:
        s = seqs()
        if s: cur = s[0]; f = open(f"{d}/{name}.{cur}.log", "rb")
        else: select.select([ino], [], [], 0.2); os.read(ino, 65536) if select.select([ino], [], [], 0)[0] else None; continue
    data = f.read()
    if data: take(data); continue
    s = seqs()
    newer = [x for x in s if x > cur]
    if newer:
        take(f.read())                       # anything written before the switch
        if lag: time.sleep(lag)
        nxt = cur + 1
        if nxt not in s:                     # fell more than one file behind: gone
            missed_files += newer[0] - nxt; nxt = newer[0]
        try:
            f = open(f"{d}/{name}.{nxt}.log", "rb"); cur = nxt; switches += 1
        except FileNotFoundError:
            missed_files += 1; s = seqs(); cur = s[0] if s else cur; f = open(f"{d}/{name}.{cur}.log", "rb") if s else None
        continue
    r, _, _ = select.select([ino], [], [], 0.2)
    if r:
        try: os.read(ino, 65536)
        except BlockingIOError: pass
print(f"follower{' (lag %.1f s a file)' % lag if lag else ''}: {lines} lines, last {last}, gaps {gaps}, switches followed {switches}, files missed {missed_files}, other lines {other}")
