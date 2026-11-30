#!/bin/bash
# Spike 45, part 1 with SETTLE=1 (the relay holds importers' lists until the
# netshims dialled at its start have reported, at most 500 ms): 500 pods.
for RT in runsc runc; do for CTRL in a b; do
  RT=$RT CTRL=$CTRL TAGX=settle RELAY_ENV=SETTLE=1 /spikes/r45/rec.sh 495 3 2
done; done
