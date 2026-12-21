#!/bin/sh
# Stands in for nvidia-smi in bbyu's tests: the two streams the sampler reads,
# in the shape a unified-memory GPU prints (memory.used is [N/A]).
case "$1" in
  pmon)
    echo "# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command"
    echo "# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name"
    echo "    0    1880018     C     89      0      -      -      -      -  64681      0    llama-server"
    echo "    0       4250     G      5      0      -      -      -      -    812      0    godot"
    ;;
  --query-gpu=utilization.gpu)
    echo "94"
    exit 0
    ;;
  *)
    echo "94, [N/A], [N/A], 74"
    ;;
esac
exec sleep 30
