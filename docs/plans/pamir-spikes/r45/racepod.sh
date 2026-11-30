#!/bin/bash
# Spike 45, part 2 in real pods: one target pod (ws-1, RT) whose netshim
# runs in a loop, restarted 0.2 s after it dies. Each trial kills netshim
# inside the pod (ctr exec) and, a swept 0 to 0.6 s later, restarts the
# relay, so the relay's start and netshim's falls each side of the other.
# The gap is measured from the logs (netshim's ingress.sock in place minus
# the relay's start). A trial passes when netshim logs this trial's marker
# from the relay after its new start, and the relay logs its bound report,
# within 2 s.
# usage: RT=runsc|runc CTRL=a|b racepod.sh <trials>
set -u
. /spikes/r45/lib45.sh
IMG=localhost/pamir-spike-shim:46; NT=$1; O=/spikes/r45/out; RAW=$O/racepod-$RT-$CTRL${TAG:+-$TAG}.txt; : > $RAW
clean45; : > $RLOG; relay45; target45 ws-1; sleep 3
NL=/var/log/pamir/ns1/ws-1/net.log
DEL=(${DELS:-0 0.05 0.1 0.15 0.2 0.25 0.3 0.35 0.4 0.45 0.5 0.6})
pass=0; fail=0
for n in $(seq $NT); do
  l0=$(wc -l < $NL)
  d=${DEL[$(( n % ${#DEL[@]} ))]}
  x ws-1/net pkill -x pamir-shim >/dev/null 2>&1 & KP=$!
  sleep $d; stoprelay; : > $RLOG; TRIAL=$n relay45
  ok=0
  for i in $(seq 200); do
    if tail -n +$((l0 + 1)) $NL | grep -q "control: trial $n " && grep -q 'relay: bound ns1/ws-1' $RLOG; then ok=1; break; fi
    sleep 0.01
  done
  wait $KP
  tr=$(awk '/relay: start/ {print $NF; exit}' $RLOG); ti=$(tail -n +$((l0 + 1)) $NL | awk '/ingress.sock in place/ {print $NF}' | tail -1)
  gap=$([ -n "$tr" ] && [ -n "$ti" ] && echo $(( (ti - tr) / 1000 )) || echo NA)
  b=$(tail -n +$((l0 + 1)) $NL | grep -c 'replaces the one held')
  echo "$n $d $gap $ok $b" >> $RAW
  [ $ok = 1 ] && pass=$((pass + 1)) || { fail=$((fail + 1)); [ $fail -le 3 ] && echo "   fail n=$n gap=${gap}us: relay: $(grep -E 'ctl|no control' $RLOG | cut -c1-80 | tr '\n' ';') shim: $(tail -n +$((l0 + 1)) $NL | grep -E 'control|ingress' | cut -c1-80 | tr '\n' ';')"; }
  sleep 0.3
done
echo "  [$RT CTRL=$CTRL] $NT trials in a real pod: $pass with a control connection, $fail without; both ends' dials through in $(awk '$5 > 0' $RAW | wc -l)"
python3 /spikes/r45/race.py $RAW | sed 's/(-inf/(-inf/'
