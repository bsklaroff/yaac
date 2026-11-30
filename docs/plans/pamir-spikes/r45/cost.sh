#!/bin/bash
# Spike 45, part 5: what the relay's start costs with 1,000 pod files: its
# first wake (reading every file and taking each pod: binding its sockets,
# under b adding its watch, writing its status file), and then the time until
# every pod's control connection is up, with the stand-in netshims up and
# with none. Each mode with and without status files, 3 trials.
. /spikes/r45/lib45.sh
O=/spikes/r45/out; clean45
for CTRL in retry a b; do
  sims 1000
  for up in up none; do
    if [ $up = up ]; then simshim; sleep 3; else pkill -f '[s]him-image/shim --no-setup'; sleep 0.3; for d in $(cat /tmp/simdirs); do rm -f $d/ingress.sock; done; fi
    for st in with without; do
      for t in 1 2 3; do
        : > $RLOG; if [ $st = without ]; then NOSTATUS=1 relay45; else relay45; fi
        sleep $([ $CTRL = retry ] && [ $up = up ] && echo 7 || echo 2)
        cp $RLOG $O/cost-$CTRL-$up-$st-$t.txt
        w=$(grep -m1 'wake:.*(full)' $RLOG | sed 's/wake: //; s/ (full)//')
        echo "  CTRL=$CTRL netshims $up, status $st, trial $t: first wake: $w; $(python3 -c '
import sys
t0=None; ups={}
for l in open(sys.argv[1], errors="replace"):
    f=l.split()
    if l.startswith("relay: start") and t0 is None: t0=int(f[-1])
    if l.startswith("relay: ctl") and " up " in l: ups.setdefault(f[2], int(f[-1]))
print(f"control up for {len(ups)} pods, the last {(max(ups.values())-t0)/1e6:.0f} ms after the start" if ups else "no control connections")' $RLOG)"
      done
    done
  done
done
stoprelay; clean45
