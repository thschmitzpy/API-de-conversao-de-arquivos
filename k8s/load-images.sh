#!/usr/bin/env bash

set -euo pipefail

node="desktop-control-plane"
images=("conversorarquivos-api:latest" "conversorarquivos-worker:latest" "conversorarquivos-frontend:latest")
tmp="$(mktemp --suffix=.tar)"
trap 'rm -f "$tmp"' EXIT

docker compose build api worker frontend

docker save -o "$tmp" "${images[@]}"

docker cp "$tmp" "${node}:/conversor-images.tar"
docker exec "$node" ctr -n k8s.io images import /conversor-images.tar
docker exec "$node" rm -f /conversor-images.tar

echo "Imagens carregadas. Se os pods ja existem: kubectl -n conversor rollout restart deploy/api deploy/worker deploy/frontend"
