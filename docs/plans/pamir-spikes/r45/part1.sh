#!/bin/bash
# Spike 45, part 1: every runtime, mode and pod count; 3 trials of each outage.
for RT in runsc runc; do for CTRL in retry a b; do for SIMS in 0 495; do
  RT=$RT CTRL=$CTRL /spikes/r45/rec.sh $SIMS 3 2 6.5 9
done; done; done
