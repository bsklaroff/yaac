#!/usr/bin/env python3
"""Spike 45, part 2: one race run's trials by the measured gap between the
relay's start and netshim's ingress.sock going into place (positive: netshim
later), in buckets."""
import sys
rows = [l.split() for l in open(sys.argv[1]) if l.strip()]
b = [(-10**9, -5000), (-5000, -1000), (-1000, -300), (-300, -100), (-100, 0), (0, 100), (100, 300), (300, 1000), (1000, 5000), (5000, 10**9)]
out = []
for lo, hi in b:
    sel = [r for r in rows if r[2] != 'NA' and lo <= int(r[2]) < hi]
    if sel: out.append(f"[{lo if lo > -10**9 else '-inf'},{hi if hi < 10**9 else 'inf'}) us: {sum(r[3] == '1' for r in sel)}/{len(sel)}")
na = [r for r in rows if r[2] == 'NA']
if na: out.append(f"unmeasured: {sum(r[3] == '1' for r in na)}/{len(na)}")
print('    by measured gap (netshim in place minus relay start):', '; '.join(out))
