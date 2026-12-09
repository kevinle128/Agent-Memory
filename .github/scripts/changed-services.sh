#!/usr/bin/env bash
# Print the services whose image must be rebuilt, as a JSON array (for example ["proxy"]).
#
# A service is rebuilt when a file it is built from changed since the commit that built the image
# it runs now. That commit is the newTag in the kustomization. Comparing with the running tag
# (not with the previous push) keeps a change from being lost after a failed run or a push that
# holds several commits. An unknown tag, or FORCE_ALL=true, rebuilds the service.
#
# usage: changed-services.sh [target-ref] [kustomization-file]
# OUTPUT=matrix prints a build matrix, {"include":[{service,context,dockerfile}]}, with only those services.
set -euo pipefail

target="${1:-HEAD}"
kustomization="${2:-deploy/k8s/kustomization.yaml}"

# The paths a service's Docker build reads (COPY sources, the Dockerfile and its .dockerignore).
inputs() {
  case "$1" in
    core) echo "MemoryCore shared" ;;
    hub) echo "MemoryPanel MemoryKnowledge deploy/compose/Hub.Dockerfile deploy/compose/Hub.Dockerfile.dockerignore deploy/panel-knowledge-combined/start-combined.sh deploy/panel-knowledge-combined/README.md" ;;
    proxy) echo "MemoryProxy shared deploy/compose/Proxy.Dockerfile deploy/compose/Proxy.Dockerfile.dockerignore" ;;
  esac
}

# Docker build context and Dockerfile of a service.
build_spec() {
  case "$1" in
    core) echo "./MemoryCore ./MemoryCore/Dockerfile" ;;
    hub) echo ". ./deploy/compose/Hub.Dockerfile" ;;
    proxy) echo "./MemoryProxy ./deploy/compose/Proxy.Dockerfile" ;;
  esac
}

current_tag() {
  # The newTag line follows the "name:" line of the image.
  awk -v svc="agent-memory-$1" '$0 ~ "name: .*" svc "$" {getline; gsub(/.*newTag: *"?|"? *$/, ""); print; exit}' "$kustomization"
}

services=()
for svc in core hub proxy; do
  if [ "${FORCE_ALL:-false}" = "true" ]; then services+=("$svc"); continue; fi
  tag="$(current_tag "$svc")"
  # shellcheck disable=SC2046
  if [ -z "$tag" ] || ! git cat-file -e "${tag}^{commit}" 2>/dev/null; then
    services+=("$svc")
  elif ! git diff --quiet "$tag" "$target" -- $(inputs "$svc"); then
    services+=("$svc")
  fi
done

if [ "${OUTPUT:-services}" = "matrix" ]; then
  for svc in ${services[@]+"${services[@]}"}; do
    read -r context dockerfile <<<"$(build_spec "$svc")"
    jq -nc --arg s "$svc" --arg c "$context" --arg d "$dockerfile" '{service: $s, context: $c, dockerfile: $d}'
  done | jq -sc '{include: .}'
elif [ "${#services[@]}" -eq 0 ]; then
  echo "[]"
else
  printf '%s\n' "${services[@]}" | jq -R . | jq -sc .
fi
