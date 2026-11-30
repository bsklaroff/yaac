#!/bin/bash
# Spike 39 (2, 3): spike 19's reply in flight (spike 9's gap case) under a join
# rule: the importer (server-1) connects to ws-1's stream socket and writes
# "hi" then shuts its write side; ws-1's program reads only the stamp,
# replies, and closes with "hi" unread, then binds again (rename mode, no
# delay). A trial whose reply never arrives is "closed-no-reply".
# usage: JOIN=split|any|old RT=runsc|runc reply.sh <trials>
set -u
. /spikes/r9/lib.sh
IMG=localhost/pamir-spike-shim:join; N=${1:-1000}
eval "$(declare -f importer | sed 's#"args": \["pamir-shim",#"args": ["env", "JOIN='$JOIN'", "pamir-shim",#')"
eval "$(declare -f target | sed 's#while :; do pamir-shim#while :; do JOIN='$JOIN' pamir-shim#')"
pkill -f "[s]ockcheck simbind"; rm -f $R/*.json $R/.t; for p in server-1 ws-1; do pamir-node rm ns1 $p >/dev/null 2>&1; done
relay; importer; target ws-1; sleep 4
echo "== JOIN=$JOIN RT=$RT: relay $(tr '\0' ' ' < /proc/$(pgrep -f "^pamir-relay /run" | head -1)/environ | grep -o 'JOIN=[a-z]*'), netshims $(x server-1/net sh -c 'cat /proc/1/environ 2>/dev/null | tr "\0" "\n" | grep JOIN; ps -o args | grep -m1 "[J]OIN" ' | tr '\n' ' ')"
CL=$(cid server-1/client); AP=$(cid ws-1/app); secs=$(( N * 45 / 100 + 6 ))
ctr -n ns1 t exec --exec-id wd$RANDOM $CL sh -c "sockcheck watchdial /run/pod/stream ws-1 $secs > /tmp/wd.log 2>&1" & WD=$!
sleep 0.5
res=$(ctr -n ns1 t exec --exec-id cy$RANDOM $AP sockcheck cycle /run/pod/stream.sock $N 0 rename 2>&1 | tail -1)
wait $WD
echo "  $N trials: program: $res; importer: $(ctr -n ns1 t exec --exec-id r$RANDOM $CL sh -c 'grep summary /tmp/wd.log')"
