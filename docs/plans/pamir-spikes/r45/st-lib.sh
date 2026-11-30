#!/bin/bash
# Spike 45's addition, parts 1 and 2: does the relay's status file slow a
# start? Spike 28's fastest order (START=early, netshim's quick setup, the
# user namespace only where a mount needs it), ROUNDS rounds, each starting
# the pod once per arm, the arms' order rotated every round:
#   socket  : the relay's egress.sock, then netshim's ingress.sock, each
#             watched for in the pod's directory (as spike 28)
#   status  : the relay's status file for this start, then ingress.sock
#   status-b: the status file for both (the relay writes "netshim ready"
#             once its watch has seen ingress.sock and its dial is through)
# One relay under CTRL=b serves all three (CTRL changes only the control
# connection, which only status-b waits on). Each start's line: ms from the
# start request to the workload's first instruction, and ACKUS, the time
# from the pod file's rename to the relay's acknowledgement being seen.
# Sourced by st1.sh and st3.sh. Hooks: SPEC_HOOK=<fn> edits the spec file;
# KEEP_SOCKS=1 leaves an earlier start's sockets in place.
. /spikes/r28/lib.sh
. /spikes/r45/lib45.sh
CTRL=b; IMG=localhost/pamir-spike-shim:46; OUT=/spikes/r45/out/st1; mkdir -p $OUT
ROUNDS=${ROUNDS:-100}; RT=${RT:-runsc}
[ -n "${NO_SETUP:-}" ] || { clean45; : > $RLOG; relay45; }
mkdir -p /etc/containerd/runsc; echo "grouping = true" > /etc/containerd/runsc/config.toml
mkdir -p /run/brokers; pkill -x pamir-broker; (setsid pamir-broker /run/brokers/echo.sock echo > /var/log/broker-r45.log 2>&1 &); sleep 0.3; chmod 666 /run/brokers/echo.sock
start45() { # n arm
  local n=$1 arm=$2 id=t45-$1 label="$2-$RT"
  [ -n "${KEEP_SOCKS:-}" ] || rm -f $S/$id/*.sock; pamir-node rm ns1 $id >/dev/null 2>&1; rm -f /var/log/pamir/ns1/$id/*.log
  if [ $RT = runsc ]; then
    podir $id 200000; [ -n "${KEEP_SOCKS:-}" ] || true
    local scr=/data/tier1/$id-scratch; mkdir -p $scr; chown 200000:200000 $scr
    local RP='{"tmpfs": "/run/pamir/podkey/'$id'", "destination": "/run/pod"}'
    cat > /tmp/$id.json <<JSON
{"namespace": "ns1", "id": "$id", "image": "$IMG", "runtime": "runsc", "idmapImage": true, "memory": 268435456, "pids": 128,
 "userns": [{"containerID": 0, "hostID": 200000, "size": 65536}],
 "sockdir": "$S/$id", "relayFile": {"ns": "ns1", "id": "$id", "sockdir": "$S/$id", "broker": "/run/brokers/echo.sock"},
 "annotations": {"dev.gvisor.spec.mount.runpod.source": "/run/pamir/podkey/$id", "dev.gvisor.spec.mount.runpod.type": "tmpfs", "dev.gvisor.spec.mount.runpod.share": "pod", "dev.gvisor.spec.mount.runpod.options": "rw,size=16777216",
   "dev.gvisor.spec.mount.scratch.source": "/run/pamir/mounts/ns1/$id/workspace-1", "dev.gvisor.spec.mount.scratch.type": "tmpfs", "dev.gvisor.spec.mount.scratch.share": "container", "dev.gvisor.spec.mount.scratch.options": "rw,size=67108864"},
 "containers": [
  {"name": "net", "args": ["sh", "-c", "CTRL=b exec pamir-shim --fast-setup --egress /run/pamir-sock/egress.sock --names /run/pamir-sock/names --pod-dir /run/pod"], "caps": ["CAP_NET_ADMIN", "CAP_NET_RAW"], "mounts": [{"prefix": "/run/pamir/sock", "path": "ns1/$id", "destination": "/run/pamir-sock"}, $RP]},
  {"name": "workspace", "args": ["sockcheck", "firstdial", "192.0.2.1:9000"], "mounts": [$RP, {"prefix": "/data/tier1", "path": "$id-scratch", "destination": "/scratch"}]},
  {"name": "tree", "args": ["sleep", "1000000"], "mounts": [$RP]}]}
JSON
  else
    RT=runc prep $id; host_net $id
    cat > /tmp/$id.json <<JSON
{"namespace": "ns1", "id": "$id", "image": "$IMG", "runtime": "runc",
 "sockdir": "$S/$id", "relayFile": {"ns": "ns1", "id": "$id", "sockdir": "$S/$id", "broker": "/run/brokers/echo.sock"},
 "containers": [
  {"name": "net", "user": {"uid": 54411, "gid": 54411}, "args": ["sh", "-c", "CTRL=b exec pamir-shim --no-setup --egress /run/pamir-sock/egress.sock --names /run/pamir-sock/names --pod-dir /tmp"], "mounts": [{"prefix": "/run/pamir/sock", "path": "ns1/$id", "destination": "/run/pamir-sock"}]},
  {"name": "workspace", "args": ["sockcheck", "firstdial", "192.0.2.1:9000"]},
  {"name": "tree", "args": ["sleep", "1000000"]}]}
JSON
  fi
  [ -n "${SPEC_HOOK:-}" ] && $SPEC_HOOK /tmp/$id.json
  ACK=$arm START=early pamir-node run /tmp/$id.json > $OUT/$label-$n.t 2>&1 || { echo "$label n=$n start failed: $(tail -2 $OUT/$label-$n.t | tr '\n' ' ')"; pamir-node rm ns1 $id >/dev/null 2>&1; rm -f $R/ns1-$id.json; return; }
  local L=/var/log/pamir/ns1/$id/workspace.log
  for t in $(seq 100); do grep -q -E "^DIAL" $L 2>/dev/null && break; sleep 0.05; done
  local w0=$(awk '/^T0WALL/ {print $2}' $OUT/$label-$n.t) f=$(awk '/^FIRST/ {print $2}' $L)
  local first=$(awk -v a=$w0 -v b=$f 'BEGIN { if (b == "") print "NA"; else printf "%.1f", (b - a) / 1e6 }')
  grep -q "broker: pod=$id" $L && d=ok || d=FAIL
  echo "$label n=$n first=$first ackus=$(awk '/^ACKUS/ {print $2}' $OUT/$label-$n.t) ready=$(awk '/netshim ready/ {print $2}' $OUT/$label-$n.t) dial=$d"
  pamir-node rm ns1 $id >/dev/null 2>&1; rm -f $R/ns1-$id.json; rm -rf /data/tier1/$id-scratch
}
