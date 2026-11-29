#!/usr/bin/env bash
# Local HTTP smoke checks against `wrangler dev` (no remote resources touched).
set -u
BASE="${BASE:-http://127.0.0.1:8791}"
PORT="${BASE##*:}"
JAR="$(mktemp)"
U="smoke_$RANDOM"
SUB="smoke-site-$RANDOM"
pass=0; fail=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 expected=$2 got=$3"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

check "GET / (landing)" 200 "$(code "$BASE/")"
check "landing content" 1 "$(curl -s "$BASE/" | grep -c 'Instantly Create Websites' | tr -d ' ' | sed 's/[2-9]/1/')"
check "GET /healthz" '{"ok":true,"service":"makemy-blog"}' "$(curl -s "$BASE/healthz")"
check "GET /admin unauthenticated -> redirect" 302 "$(code "$BASE/admin")"
check "GET /api/generate-name unauthenticated" 401 "$(code "$BASE/api/generate-name")"
check "POST /signup without Origin (CSRF)" 403 "$(code -X POST -F username=$U -F email=$U@example.com -F password=Password123 "$BASE/signup")"
check "POST /signup" 303 "$(code -c "$JAR" -H "Origin: $BASE" -X POST -F username=$U -F email=$U@example.com -F password=Password123 -F confirmPassword=Password123 "$BASE/signup")"
check "GET /admin authenticated" 200 "$(code -b "$JAR" "$BASE/admin")"
check "GET /api/generate-name authenticated" 200 "$(code -b "$JAR" "$BASE/api/generate-name")"
check "POST /admin create site" 303 "$(code -b "$JAR" -H "Origin: $BASE" -X POST -F subdomain=$SUB -F prompt='A smoke test site' "$BASE/admin")"
check "GET /admin/edit" 200 "$(code -b "$JAR" "$BASE/admin/edit?subdomain=$SUB")"
check "check-name taken" '{"available":false,"error":null}' "$(curl -s "$BASE/api/check-name?name=$SUB")"
check "upload reference image" 200 "$(printf '\x89PNG\r\n\x1a\nsmoke' > /tmp/smoke.png; code -b "$JAR" -H "Origin: $BASE" -X POST -F "image=@/tmp/smoke.png;type=image/png" -F subdomain=$SUB "$BASE/api/user-images")"
check "GET /admin/prompt-logs" 200 "$(code -b "$JAR" "$BASE/admin/prompt-logs")"
check "site host routing (*.localhost, no LLM key -> 503)" 503 "$(code -H "Host: $SUB.localhost:$PORT" "$BASE/")"
check "site unsupported type" 400 "$(code -H "Host: $SUB.localhost:$PORT" "$BASE/data.json")"
check "unknown site" 404 "$(code -H "Host: nope-$RANDOM.localhost:$PORT" "$BASE/")"
check "wildcard production host routing" 503 "$(code -H "Host: $SUB.itsmy.blog" "$BASE/")"
check "scheduled handler" 200 "$(code "$BASE/cdn-cgi/local/scheduled?cron=0+*+*+*+*")"
check "DELETE site" 204 "$(code -b "$JAR" -H "Origin: $BASE" -X DELETE "$BASE/admin?subdomain=$SUB")"
check "GET /logout" 303 "$(code -b "$JAR" -c "$JAR" "$BASE/logout")"
check "GET /admin after logout" 302 "$(code -b "$JAR" "$BASE/admin")"
rm -f "$JAR" /tmp/smoke.png
echo "smoke: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
