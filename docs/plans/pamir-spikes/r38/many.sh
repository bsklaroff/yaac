#!/bin/bash
# Spike 38: the .1 regression's case on the installed runsc, grouping = true:
# a pod whose first container runs and whose later containers use a 70-layer
# image (containerd mounts their rootfs on a thread it then ends). Then each
# many-layer container killed and started again (mounted again) 5 times.
# Does the first container's `runsc wait`, and so the sandbox, survive?
. /spikes/r9/lib.sh
echo "grouping = true" > /etc/containerd/runsc/config.toml
id=m38; pamir-node rm ns1 $id >/dev/null 2>&1
cat > /tmp/$id.json <<JSON
{"namespace": "ns1", "id": "$id", "image": "localhost/pamir-many:38", "runtime": "runsc",
 "containers": [{"name": "net", "image": "localhost/pamir-spike-shim:22", "args": ["sleep", "1000000"]},
  {"name": "a", "args": ["sleep", "1000000"]}, {"name": "b", "args": ["sleep", "1000000"]}, {"name": "c", "args": ["sleep", "1000000"]}]}
JSON
echo "== $(runsc --version | head -1)"
pamir-node run /tmp/$id.json 2>&1 | grep -E 'up in|message' | cut -c1-200
st() { for c in net a b c; do printf '%s:%s ' $c "$(ctr -n ns1 t ls | awk -v k=$(cid $id/$c) '$1==k {print $3}')"; done; }
echo "  after start: $(st); layers in a's rootfs: $(timeout 5 ctr -n ns1 t exec --exec-id l$RANDOM $(cid $id/a) sh -c 'ls / | grep -c layer')"
for r in $(seq ${ROUNDS:-5}); do for c in a b c; do ctr -n ns1 t kill -s 9 $(cid $id/$c) >/dev/null 2>&1; sleep 0.3; pamir-node restart ns1 $id $c >/dev/null 2>&1; done; echo "  round $r: $(st)"; done
pamir-node rm ns1 $id >/dev/null 2>&1
echo "  exits seen: $(ctr -n ns1 events 2>/dev/null & sleep 0.1; kill %1 2>/dev/null)"
for c in net a b c; do echo "  $c: $(ctr -n ns1 t ls | awk -v k=$(cid $id/$c) '$1==k {print $3}') $(grep -c . /var/log/pamir/ns1/$id/$c.log 2>/dev/null) log lines"; done
pamir-node rm ns1 $id >/dev/null 2>&1
