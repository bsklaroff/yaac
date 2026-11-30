#!/bin/bash
# Spike 45, part 3: what a netshim does with no relay, for SECS (600) seconds.
# Three real netshims (CTRL=retry, a, b) as host processes, each in a network
# namespace of its own as the scratch uid, each with a pod directory holding
# a bound path socket and a socket directory no relay serves. strace counts
# every system call each makes over the window, then 20 s more of each with
# the poll timeouts shown.
. /spikes/r45/lib45.sh
SECS=${SECS:-600}; O=/spikes/r45/out/idle; mkdir -p $O
setfacl -m u:$SCR:x /run/pamir/sock $S
for m in retry a b; do
  d=$S/idle-$m; pd=/tmp/idlepod-$m; rm -rf $d $pd; mkdir -p $d $pd; chown $SCR:$SCR $d $pd
  python3 -c "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])" $pd/stream.sock; chown $SCR:$SCR $pd/stream.sock
  # traced from its first instruction, so a wait that began before the window still shows
  unshare -n sh -c "ip link set lo up; exec strace -f -tt -o $O/trace-$m.txt setpriv --reuid=$SCR --regid=$SCR --clear-groups env CTRL=$m /spikes/r45/bin/shim --no-setup --egress $d/egress.sock --names $pd/names --pod-dir $pd --path-socket stream" > $O/shim-$m.log 2>&1 &
  eval "P_$m=$!"
done
T0=$(date +%s.%N); sleep $SECS
for m in retry a b; do eval "kill \$P_$m"; done; sleep 1
for m in retry a b; do
  echo "== CTRL=$m, $SECS s with no relay ($(cat $O/shim-$m.log | tr '\n' ' ' | cut -c1-160))"
  python3 /spikes/r45/idle.py $O/trace-$m.txt $T0 3
done
