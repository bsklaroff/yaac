# Spike 45 (the control connection with no retry timer): shared setup.
# CTRL=retry|a|b picks the relay's and netshim's behaviour (net-rs).
# Builds on spike 19's pods (r9/lib.sh): an importer `server-1` that
# imports every `stream`, and targets ws-N that declare `stream` as a path
# socket with server-1 as caller. Host-process netshims and the stand-ins
# run as a scratch uid (54445) in network namespaces of their own.
. /spikes/r9/lib.sh
IMG=localhost/pamir-spike-shim:46; ST=/run/pamir/relay-status; SCR=54445; CTRL=${CTRL:-retry}
RLOG=${RLOG:-/var/log/relay-r45.log}
now() { date +%s%N; }
# the relay as pamir-relay, on CPUs 1-3, logging to $RLOG; waits for its start line
relay45() {
  stoprelay
  chown root:pamir-relay /run/pamir/sock $S /run/pamir/relay; chmod 0750 /run/pamir/sock $S /run/pamir/relay; setfacl -m u:$SCR:x /run/pamir/sock $S
  mkdir -p $ST; chown pamir-relay:pamir-relay $ST; chmod 0755 $ST
  local n0=$(grep -c 'relay: start' $RLOG 2>/dev/null); n0=${n0:-0}
  setsid prlimit --nofile=1048576:1048576 taskset -c 1-3 setpriv --reuid=pamir-relay --regid=pamir-relay --init-groups --inh-caps=-all,$C --ambient-caps=-all,$C --bounding-set=-all,$C \
     env CTRL=$CTRL $([ -n "${NOSTATUS:-}" ] || echo STATUS=$ST) TIMING=1 READ=named LOGBOUND=1 ${TRIAL:+TRIAL=$TRIAL} ${RELAY_ENV:-} pamir-relay $R >> $RLOG 2>&1 &
  echo $! > /run/relay45.pid
  for i in $(seq 500); do [ "$(grep -c 'relay: start' $RLOG 2>/dev/null)" -gt "$n0" ] 2>/dev/null && break; sleep 0.01; done
}
alive() { [ -e /proc/$1 ] && [ "$(awk '{print $3}' /proc/$1/stat 2>/dev/null)" != Z ]; }
stoprelay() { # the relay this library started (by pid), waited for
  local p=$(cat /run/relay45.pid 2>/dev/null); [ -n "$p" ] || return 0
  kill ${1:--TERM} $p 2>/dev/null; for i in $(seq 200); do alive $p || break; sleep 0.005; done; rm -f /run/relay45.pid; }
relay_start_ns() { grep 'relay: start' $RLOG | tail -1 | awk '{print $NF}'; }
pfile() { # id [extra json] : a target's relay file (declares stream, server-1 its caller)
  echo "{\"ns\":\"ns1\",\"id\":\"$1\",\"sockdir\":\"$S/$1\",\"broker\":\"/x\",\"deliver\":\"ingress\",\"sockets\":[{\"name\":\"stream\",\"form\":\"path\",\"callers\":[\"pod:server-1\"]}]${2:-}}" > $R/.t && mv $R/.t $R/ns1-$1.json; }
shimcmd() { echo "CTRL=$CTRL exec pamir-shim --no-setup --egress /run/pamir-sock/egress.sock --names /run/pamir-sock/names --pod-dir /run/pod $*"; }
importer45() {
  prep server-1; rm -rf /run/pamir/podrun/server-1/stream
  echo "{\"ns\":\"ns1\",\"id\":\"server-1\",\"sockdir\":\"$S/server-1\",\"broker\":\"/x\",\"imports\":[{\"name\":\"stream\",\"socket\":\"stream\"}]}" > $R/.t && mv $R/.t $R/ns1-server-1.json
  cat > /tmp/server-1.json <<JSON
{"namespace": "ns1", "id": "server-1", "image": "$IMG", "runtime": "$RT", $(ann server-1)
 "containers": [
  {"name": "net", $(user) "args": ["sh", "-c", "$(shimcmd)"],
   "mounts": [{"prefix": "/run/pamir/sock", "path": "ns1/server-1", "destination": "/run/pamir-sock"}, $(runpod server-1)]},
  {"name": "watch", $(user) "args": ["sh", "-c", "until [ -d /run/pod/stream ]; do sleep 0.05; done; exec sockcheck watch /run/pod/stream"], "mounts": [$(runpod server-1)]},
  {"name": "client", $(user) "args": ["sleep", "1000000"], "mounts": [$(runpod server-1)]}]}
JSON
  pamir-node run /tmp/server-1.json >/dev/null; }
target45() { # a workspace whose netshim runs in a loop (restarted in place if killed) and an app serving stream.sock
  prep $1; pfile $1
  cat > /tmp/$1.json <<JSON
{"namespace": "ns1", "id": "$1", "image": "$IMG", "runtime": "$RT", $(ann $1)
 "containers": [
  {"name": "net", $(user) "args": ["sh", "-c", "while :; do $(shimcmd --path-socket stream | sed 's/exec //'); sleep 0.2; done"],
   "mounts": [{"prefix": "/run/pamir/sock", "path": "ns1/$1", "destination": "/run/pamir-sock"}, $(runpod $1)]},
  {"name": "app", $(user) "args": ["sh", "-c", "sockcheck bindlisten /run/pod/stream.sock 0 rename $1 > /tmp/bl.log 2>&1; sleep 1000000"], "mounts": [$(runpod $1)]}]}
JSON
  pamir-node run /tmp/$1.json >/dev/null; }
# stand-ins: N pod files sim-NNN and one netshim process playing all of them
sims() { # N
  ls $R | grep -q '^ns1-sim-' && rm -f $R/ns1-sim-*.json
  : > /tmp/simdirs
  for i in $(seq -w 1 $1); do p=sim-$i; podir $p $SCR; rm -f $S/$p/*.sock $S/$p/.ingress.sock.tmp; pfile $p; echo $S/$p >> /tmp/simdirs; done; }
simshim() { # start the stand-in netshim (as the scratch uid, its own netns)
  pkill -f '[s]him-image/shim --no-setup'; sleep 0.2
  setfacl -m u:$SCR:x /run/pamir/sock $S
  (setsid unshare -n setpriv --reuid=$SCR --regid=$SCR --clear-groups env CTRL=$CTRL ${SIM_ENV:-} /spikes/shim-image/shim --no-setup --sim /tmp/simdirs --path-socket stream > /var/log/simshim-r45.log 2>&1 &); }
clean45() {
  pkill -f '[s]him-image/shim --no-setup'; pkill -f '[s]hostshim'
  for p in $(pamir-node ps ns1 | awk '{print $2}' | cut -d/ -f1 | sort -u); do pamir-node rm ns1 $p >/dev/null 2>&1; done
  rm -f $R/*.json $R/.t $ST/* $ST/.??* 2>/dev/null; }
