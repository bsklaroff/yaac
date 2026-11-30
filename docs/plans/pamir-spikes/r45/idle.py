#!/usr/bin/env python3
"""Spike 45, part 3: system calls in an strace -f -tt log after <t0>+<skip> s
(the start-up left out), counted by name, with every poll's timeout."""
import sys, re, collections, datetime
log, t0, skip = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
day = datetime.datetime.fromtimestamp(t0).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
calls, polls, first, last = collections.Counter(), collections.Counter(), None, None
pending = []
for l in open(log, errors='replace'):
    m = re.match(r'(\d+) (\d+):(\d+):(\d+\.\d+) (.*)', l)
    if not m: continue
    t = day + int(m[2]) * 3600 + int(m[3]) * 60 + float(m[4])
    rest = m[5]
    nm = re.match(r'(<\.\.\. )?(\w+)', rest)
    if not nm or rest.startswith('+++') or rest.startswith('---'): continue
    name = nm[2]
    pw = re.match(r'epoll_p?wait2?\(\d+, .*?, \d+, (-?\d+)', rest)
    if t < t0 + skip:
        if pw: pending.append(pw[1])   # a wait begun during start-up, still blocked
        continue
    if rest.startswith('<...'): calls[name + ' (resumed)'] += 1; continue
    calls[name] += 1
    if pw: polls[pw[1]] += 1
print('  calls after start-up:', sum(calls.values()), dict(calls.most_common()))
print('  poll timeouts (ms) of waits begun in the window:', dict(polls) or 'none')
print('  the last waits begun during start-up had timeouts:', pending[-3:])
