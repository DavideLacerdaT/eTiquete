#!/usr/bin/env bash
set -Eeuo pipefail

base_url=${1:?Informe a URL do proxy}
request=(curl --fail --silent --show-error --retry 3 --retry-connrefused --retry-delay 1 --max-time 20)
"${request[@]}" "$base_url/health" | jq -e '.status == "ok"' >/dev/null
"${request[@]}" "$base_url/api/v1/events" | jq -e '
  (.items | type == "array") and (.pagination.totalItems | type == "number")
' >/dev/null
for path in / /eventos; do
  page=$("${request[@]}" "$base_url$path")
  [[ "$page" == *'<div id="root"></div>'* ]]
done
