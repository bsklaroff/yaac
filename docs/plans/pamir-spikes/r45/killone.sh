#!/bin/bash
# Spike 45, part 2: a netshim killed and started again alone under runc,
# with the relay up. ws-1's netshim (its pod's loop starts it again 0.2 s
# after it dies) is killed from the host by its pid, NT times. A trial
# passes when the new netshim has a control connection (it logs one after
# its ingress.sock went into place) and the relay has its bound report,
# within 2 s; the time is from ingress.sock in place to the control
# connection.
# usage: CTRL=retry|a|b killone.sh <trials>
set -u
. /spikes/r45/lib45.sh
RT=runc; NT=$1
clean45; : > $RLOG; relay45; target45 ws-1; sleep 3
NL=/var/log/pamir/ns1/ws-1/net.log; pass=0; fail=0; : > /tmp/killone.t
for n in $(seq $NT); do
  l0=$(wc -l < $NL); r0=$(wc -l < $RLOG)
  p=$(pgrep -f '^pamir-shim --no-setup --egress /run/pamir-sock/egress.sock .*--path-socket stream' | head -1)
  [ -z "$p" ] && { sleep 0.3; continue; }
  kill -9 $p
  ok=0
  for i in $(seq 200); do
    if tail -n +$((l0 + 1)) $NL | grep -q 'control up via' && tail -n +$((r0 + 1)) $RLOG | grep -q 'relay: bound ns1/ws-1'; then ok=1; break; fi
    sleep 0.01
  done
  ti=$(tail -n +$((l0 + 1)) $NL | awk '/ingress.sock in place/ {print $NF}' | tail -1); tc=$(tail -n +$((l0 + 1)) $NL | awk '/control up via/ {print $NF}' | tail -1)
  [ -n "$ti" ] && [ -n "$tc" ] && echo $(( (tc - ti) / 1000 )) >> /tmp/killone.t
  [ $ok = 1 ] && pass=$((pass + 1)) || { fail=$((fail + 1)); [ $fail -le 3 ] && echo "   fail n=$n: $(tail -n +$((l0 + 1)) $NL | tr '\n' ';' | cut -c1-200)"; }
done
echo "  [runc CTRL=$CTRL] netshim killed alone $NT times: $pass with a control connection, $fail without; from ingress.sock in place to control up (us): $(sort -n /tmp/killone.t | awk '{a[NR]=$1} END {print "median " a[int(NR/2)+1] ", 90th " a[int(NR*0.9)] ", max " a[NR]}'); via: $(grep -o 'control up via [a-z]*' $NL | sort | uniq -c | tr '\n' ' ')"
