#!/bin/bash
# Spike 45, part 2 in real pods, finer: the race swept across the zero gap
# (100 trials per runtime and mode), and the relay killed every 1.5 s while
# 40 pods start.
cd /spikes/r45
for m in a b; do
  RT=runsc CTRL=$m TAG=fine DELS="0.22 0.23 0.24 0.25 0.26 0.27 0.28" ./racepod.sh 100
  RT=runc CTRL=$m TAG=fine DELS="0.17 0.18 0.19 0.2 0.21 0.22 0.23" ./racepod.sh 100
done
for RT in runsc runc; do for m in retry a b; do RT=$RT CTRL=$m PODS=40 KILL_EVERY=1.5 ./storm.sh; done; done
