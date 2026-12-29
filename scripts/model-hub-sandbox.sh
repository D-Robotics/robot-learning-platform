#!/bin/bash
# Linux production adapter for the two model hub probes. Link this script as
# hub-python and hub-ffprobe alongside the release's dist-server directory.
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd -P)"
venv=/opt/sim2real-training/venv
mounts=()
vm_kib=2097152
case "${0##*/}" in
  hub-python)
    [[ $# == 2 ]] || exit 64
    case "$2" in
      inspect|football-v1) ;;
      motion-v1:rdkdino-*|motion-v1:microduck-*)
        venv=/opt/rdkdino-web/venv
        if [[ "$2" == motion-v1:rdkdino-* ]]; then vm_kib=4194304; fi
        dino=/opt/rdkdino_rl
        duck=/opt/sim2real-web/microduck_rl/src/mjlab_microduck/robot/microduck
        mounts=(--ro-bind "$dino/src" "$dino/src" --ro-bind "$dino/scripts" "$dino/scripts")
        if [[ "$2" == motion-v1:microduck-* ]]; then mounts+=(--ro-bind "$duck" "$duck"); fi
        ;;
      motion-v1:originman-dance:*)
        venv=/opt/rdk-originman-workshop/venv
        runtime=/opt/rdk-originman-workshop/python
        refs=services/sim2real-web/public/originman-dance-references
        mounts=(--ro-bind "$runtime" "$runtime"
          --ro-bind "$root/dist-server/engines/originman-dance-ppo" /app/originman-dance-ppo
          --ro-bind "$root/dist-server/$refs" "/$refs"
          --ro-bind /opt/sim2real-web/dance-evaluation-bundles /scenes
          --setenv RDK_ORIGINMAN_DANCE_EVAL_BUNDLE_ROOT /scenes)
        ;;
      *) exit 64 ;;
    esac
    mounts+=(--ro-bind "$root/dist-server/engines/model_hub_motion.py" /app/model_hub_motion.py
      --ro-bind "$venv" "$venv"
      --ro-bind "$root/dist-server/engines/model_hub.py" /app/model_hub.py
      --ro-bind "$root/dist-server/engines/microduck-football/football_env.py" /app/microduck-football/football_env.py)
    set -- "$venv/bin/python" -IB /app/model_hub.py "$2"
    ;;
  hub-ffprobe)
    mounts=(--setenv LD_LIBRARY_PATH /usr/lib/x86_64-linux-gnu/blas:/usr/lib/x86_64-linux-gnu/lapack)
    set -- /usr/bin/ffprobe "$@"
    ;;
  *) exit 64 ;;
esac
ulimit -t 20 -v "$vm_kib" -c 0
# Create an empty network namespace without configuring loopback. The web
# service restricts socket families and does not allow netlink operations.
exec /usr/bin/unshare --net -- /usr/bin/bwrap --unshare-all --share-net --die-with-parent --new-session \
  --uid 65534 --gid 65534 --cap-drop ALL --clearenv \
  --setenv MALLOC_ARENA_MAX 2 --setenv PATH /usr/bin --setenv HOME /tmp --setenv OPENBLAS_NUM_THREADS 1 --setenv OMP_NUM_THREADS 1 \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
  --ro-bind /etc/ld.so.cache /etc/ld.so.cache --dev /dev --proc /proc --tmpfs /tmp \
  "${mounts[@]}" --chdir /tmp -- "$@"
