#!/usr/bin/env python3
"""Spike 45, part 1: one recovery trial from its logs.
usage: rec.py <relay log> <importer watch log> <dial log> <targets> <dialled pod>
Prints, in ms from the relay's start line: every pod's control connection up,
the importer's directory whole again, the first answered dial."""
import sys
relay, watch, dial, n, pod = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5]
t0, ctl, bound = None, {}, {}
for l in open(relay, errors='replace'):
    f = l.split()
    if l.startswith('relay: start') and t0 is None: t0 = int(f[-1])
    elif l.startswith('relay: ctl') and ' up ' in l: ctl.setdefault(f[2], int(f[-1]))
    elif l.startswith('relay: bound'): bound[f[2]] = int(f[-1])
if t0 is None: print('no relay start'); sys.exit()
ms = lambda t: (t - t0) / 1e6
targets = [k for k in ctl if k != 'ns1/server-1']
ctl_all = max(ctl.values()) if len(ctl) >= n + 1 else None
# the importer's files: start whole, apply each event after the relay's start
have, dips, whole_at = set(), 0, None
names = set()
events = []
for l in open(watch, errors='replace'):
    f = l.split()
    if len(f) < 3 or not f[0].isdigit(): continue
    events.append((int(f[0]), f[1], f[2]))
gone = set()
for t, ev, name in events:
    if t < t0 or name.startswith('.'): continue
    if ev in ('delete', 'moved_from'): gone.add(name); dips += 1
    elif ev in ('create', 'moved_to'):
        gone.discard(name)
        if not gone: whole_at = t
first = None
for l in open(dial, errors='replace'):
    f = l.split()
    if len(f) >= 3 and f[0].isdigit() and int(f[0]) >= t0 and f[1] == 'reply:' and f[2] == pod:
        first = int(f[0]); break
out = []
out.append(f"control up for all {len(ctl)}/{n + 1}: {ms(ctl_all):.0f} ms" if ctl_all else f"control up for {len(ctl)}/{n + 1} only")
if dips and gone: out.append(f"importer's files: {dips} went, {len(gone)} still missing ({' '.join(sorted(gone)[:3])})")
else: out.append(f"importer's files: {dips} went, whole again at {ms(whole_at):.0f} ms" if dips else "importer's files: none went")
out.append(f"first answered dial to {pod}: {ms(first):.0f} ms" if first else f"no answered dial to {pod}")
print('; '.join(out))
