#!/bin/bash
# Spike 45: a quick look at each CTRL mode with 5 stand-ins and no pods:
# the relay started after the stand-ins and before them; control
# connections made, bound reports in, status files written.
. /spikes/r45/lib45.sh
clean45; pkill -x pamir-relay
for m in retry a b; do
  CTRL=$m; : > $RLOG
  sims 5
  echo "== CTRL=$m, stand-ins first, then the relay"
  simshim; sleep 0.5; relay45; sleep 1.5
  echo "  relay: $(grep -c 'ctl .* up' $RLOG) control connections, $(grep -c 'relay: bound' $RLOG) bound reports"
  echo "  status: $(cat $ST/ns1-sim-1 2>/dev/null)"
  echo "== CTRL=$m, relay restarted (stand-ins up)"
  : > $RLOG; relay45; sleep 1.5
  echo "  relay: $(grep -c 'ctl .* up' $RLOG) control connections, $(grep -c 'relay: bound' $RLOG) bound reports"
  echo "== CTRL=$m, the relay first, then the stand-ins"
  pkill -f '[s]him-image/shim --no-setup'; : > $RLOG; relay45; sleep 0.3; simshim; sleep 1.5
  echo "  relay: $(grep -c 'ctl .* up' $RLOG) control connections, $(grep -c 'relay: bound' $RLOG) bound reports"
  grep -E 'no control dial|cannot' $RLOG | head -2 | sed 's/^/  /'
  tail -3 /var/log/simshim-r45.log | sed 's/^/  shim: /'
done
clean45; pkill -x pamir-relay
