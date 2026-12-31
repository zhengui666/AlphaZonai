#!/usr/bin/env bash
set -euo pipefail

image=${1:?image required}
check=${2:?check required}

case "$check" in
  http)
    container=$(docker run -d -p 127.0.0.1::8787 "$image")
    cleanup() {
      status=$?
      if ((status != 0)); then
        docker inspect --format '{{json .State}}' "$container" || true
        docker logs "$container" || true
      fi
      docker rm -f "$container" >/dev/null || true
    }
    trap cleanup EXIT
    address=$(docker port "$container" 8787/tcp | head -n1)
    for attempt in {1..20}; do
      if result=$(curl --noproxy '*' -fsS --connect-timeout 1 --max-time 2 "http://$address/api/studies") && [[ "$result" == '{"studies":[]}' ]]; then
        printf 'Ready after %d attempt(s): %s\n' "$attempt" "$result"
        curl --noproxy '*' -fsS --max-time 3 "http://$address/api/settings" >/dev/null
        page=$(curl --noproxy '*' -fsS --max-time 3 "http://$address/")
        [[ $page =~ src=\"(/assets/[a-zA-Z0-9_-]+\.js)\" ]]
        curl --noproxy '*' -fsS "http://$address${BASH_REMATCH[1]}" >/dev/null
        status=$(curl --noproxy '*' -sS --max-time 3 -o /dev/null -w '%{http_code}' \
          -H "Origin: http://$address" -H 'Content-Type: application/json' \
          -d '{}' "http://$address/api/studies")
        test "$status" = 401
        docker exec "$container" alphazonai studies list |
          docker exec -i "$container" node -e 'let s="";process.stdin.on("data",b=>s+=b);process.stdin.on("end",()=>{if(JSON.parse(s).ok!==true)process.exitCode=1;});'
        exit 0
      fi
      if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]]; then
        break
      fi
      sleep 1
    done
    printf '%s\n' 'The image never served the expected studies response' >&2
    exit 1
    ;;
  codex)
    docker run --rm --network none --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
      --mount "type=bind,source=$(realpath tests),target=/app/tests,readonly" \
      "$image" node --test tests/codex-isolation.test.ts
    ;;
  isolated)
    docker run --rm --network none "$image" python -c 'from quant.nautilus_ext._alpha_rank import ratio_ranks; assert ratio_ranks([(1,2),(2,4)]) == [3,3]'
    for pattern in test_native_study.py test_native_trade_signal.py test_native_sampled_receiver.py test_native_rank.py; do
      docker run --rm --network none -e ALPHA_TEST_NATIVE=1 \
        --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
        --mount "type=bind,source=$(realpath tests),target=/app/tests,readonly" \
        "$image" python -m unittest discover -v -s tests -p "$pattern"
    done
    ;;
  *) printf 'Unknown image check: %s\n' "$check" >&2; exit 2 ;;
esac
