#!/bin/bash
# Spike 45, part 2 in real pods: the race (100 trials per runtime and mode),
# netshim killed alone under runc (100 per mode), the relay killed every
# 2.5 s while 20 pods start (per runtime and mode).
cd /spikes/r45
for m in retry a b; do CTRL=$m ./killone.sh 100; done
for RT in runsc runc; do for m in a b; do RT=$RT CTRL=$m ./racepod.sh 100; done; done
for RT in runsc runc; do for m in retry a b; do RT=$RT CTRL=$m PODS=20 ./storm.sh; done; done
