#!/bin/bash
# Spike 31b: try to reproduce the Connect client that stopped dialling: the
# stand-in under systemd killed (SIGABRT) N times, 2.5 s apart, while the
# client re-subscribes every 15 ms. Run on the host.
N=${N:-50}
podman exec pamir-spike /spikes/r31b/point.sh
podman exec pamir-sd sh -c 'systemctl reset-failed r31b-api; systemctl restart r31b-api'; sleep 1
podman exec -e VERBOSE=${VERBOSE:-} -e TO=${TO:-120} -e PING=${PING:-} -e RECOVER=${RECOVER:-} pamir-spike /spikes/r31/c2.sh ${RT:-runc} stress $(( N * 5 / 2 + 10 )) > /home/ben/pamir-spikes/r31b/stress-client.txt 2>&1 &
sleep 3
for i in $(seq $N); do podman exec pamir-sd systemctl kill -s ABRT r31b-api; sleep 2.5; done
wait
grep -E "STUCK|done" /home/ben/pamir-spikes/r31b/stress-client.txt
