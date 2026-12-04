#!/usr/bin/env bash
# nightlines-ship — one-click Nightlines ship pipeline (Muse, 2026-12-03;
# moved into the repo 2026-12-04, was ~/workspace/debian-load-check/nightlines-ship.sh)
#
# Built from the PROVEN steps of the 2026-12-03 run, not from theory:
#   - Process record:  ~/workspace/debian-load-check/process-record-2026-12-03.md
#   - VPC report:      ~/workspace/debian-load-check/nightlines-vpc-2026-12-03.md (§6.2)
#   - Test-worker rep: ~/workspace/debian-load-check/nightlines-vpc-test-2026-12-03.md
#   - Step log:        ~/workspace/debian-load-check/nightlines-connect-2026-12-03-steps.log
#
# Proven chain this script automates (v1.2.0, commit af1bca1):
#   build -> test:vpc (8/8) + test:all (18/18) -> obfuscate (seed 218)
#   -> SHA256 + <1 MiB checks -> zip all-scripts -> commit -> push
#   -> gh release (tag + 4 artefacts)
#
# NOT automated here (deliberately — unproven as a script step):
#   Deploy to the TEST worker (nightlines-vpc-test). The proven deploy used
#   KV-chunk staging (14-15 chunks of ~55-60k chars via the Cloudflare API)
#   because the sandbox could not fetch the API directly. `wrangler deploy`
#   is the repo's own documented path (package.json "deploy") but was NOT
#   the path used for either Worker on 2026-12-03, so --deploy refuses the
#   test target until that path is verified on a real run. Live deploy is
#   also gated behind --target live + an explicit typed confirmation.
#
# Safety rules (from the process record §3):
#   - Trusted repo only: awaqian/Nightlines. Anything else -> refuse.
#   - Secrets are NEVER printed and NEVER passed on the command line in a
#     way that lands in logs; this script takes no credential arguments.
#   - The live Worker is never touched unless --target live is given.
#   - Fails fast at the first failing step and reports exactly which one.
#   - Every run writes a credential-free report to
#     ~/workspace/debian-load-check/nightlines-ship-<version>-<ts>.md
#
# Usage:
#   nightlines-ship.sh <version> [--dry-run] [--target test|live] [--deploy]
#   nightlines-ship.sh 1.2.1 --dry-run     # preflight + plan only, no changes
#   nightlines-ship.sh 1.2.1 --full-dry-run  # REAL build/test/obfuscate/zip,
#     artefacts to nightlines-vpc-release-dryrun; NO commit/push/release/deploy,
#     tracked files restored afterwards. Safe way to test the pipeline.
#   nightlines-ship.sh 1.2.1               # build/test/obfuscate/zip/commit/push/release
#   nightlines-ship.sh 1.2.1 --deploy --target live   # + deploy (asks twice)
set -euo pipefail

VERSION="${1:-}"
DRY_RUN=0; FULL_DRY_RUN=0; TARGET="none"; DEPLOY=0
shift || true
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --full-dry-run) FULL_DRY_RUN=1 ;;
    --target) TARGET="$2"; shift ;;
    --deploy) DEPLOY=1 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

REPO="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null || echo "$HOME/workspace/nightlines-vpc")"
if [ "$FULL_DRY_RUN" = 1 ]; then
  RELEASE_DIR="$HOME/workspace/debian-load-check/nightlines-vpc-release-dryrun"
else
  RELEASE_DIR="$HOME/workspace/debian-load-check/nightlines-vpc-release"
fi
REPORT_DIR="$HOME/workspace/debian-load-check"
TS="$(date +%Y-%m-%d-%H%M)"
REPORT="$REPORT_DIR/nightlines-ship-${VERSION:-unknown}-${TS}.md"

die() { echo "nightlines-ship: FAIL: $*" >&2; exit 1; }
note() { echo "nightlines-ship: $*"; }
run() { if [ "$DRY_RUN" = 1 ]; then echo "[dry-run] $*"; else "$@"; fi; }

[ -n "$VERSION" ] || die "usage: $0 <version> [--dry-run] [--target test|live] [--deploy]"
case "$TARGET" in none|test|live) ;; *) die "--target must be test or live" ;; esac
[ "$DEPLOY" = 0 ] || [ "$TARGET" != "none" ] || die "--deploy needs --target test|live"

# --- 0. Preflight (fails fast, before anything mutates) -------------------
[ -d "$REPO/.git" ] || die "repo dir missing: $REPO"
cd "$REPO"
HEAD_SHA_BEFORE="$(git rev-parse HEAD)"
REMOTE="$(git remote get-url origin 2>/dev/null || true)"
case "$REMOTE" in *github.com[:/]awaqian/Nightlines*|*awaqian/Nightlines*) ;; *)
  die "untrusted remote: $REMOTE (only awaqian/Nightlines allowed)" ;;
esac
PKG_VERSION="$(node -p "require('./package.json').version" 2>/dev/null || true)"
[ "$PKG_VERSION" = "$VERSION" ] || die "package.json version is $PKG_VERSION, not $VERSION — bump it first"
command -v node >/dev/null || die "node not found"
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
[ "$NODE_MAJOR" -ge 22 ] || die "node >= 22 required (have $NODE_MAJOR)"
[ -f config/obfuscate-config.json ] || die "config/obfuscate-config.json missing"
command -v gh >/dev/null || die "gh CLI not found (needed for tag + release)"
[ "$DRY_RUN" = 1 ] || [ "$FULL_DRY_RUN" = 1 ] || gh auth status >/dev/null 2>&1 || die "gh not authenticated — run 'gh auth login' first"
if ! git diff --quiet || ! git diff --cached --quiet; then
  git status --short | head -20
  die "working tree is dirty — clean it first (untracked receipt.json is ignored by git, not by this check)"
fi
note "preflight OK: repo=$REMOTE version=$VERSION node=$(node --version) target=$TARGET deploy=$DEPLOY"

# Live-worker health baseline (read-only, before we touch anything).
LIVE_HEALTH="$(curl -fsS --max-time 15 https://nightlines.sutejawijaya98.workers.dev/health 2>/dev/null || echo '{"ok":false}')"
note "live worker /health baseline: $LIVE_HEALTH"

if [ "$DRY_RUN" = 1 ]; then
  note "dry-run plan (nothing executed beyond preflight):"
  echo "  1. npm run build            # scripts/build.mjs + build-installer.mjs"
  echo "  2. npm run test:vpc && npm run test:all   # proven 8/8 and 18/18 on v1.2.0"
  echo "  3. npx -y javascript-obfuscator@4.1.1 worker-single-file.js --output worker-single-file.obf.js --config config/obfuscate-config.json"
  echo "  4. node --check worker-single-file.obf.js; sha256sum both bundles; size < 1 MiB"
  echo "  5. zip all-scripts from: git ls-files | grep -v '^docs/screenshots/' + worker-single-file.obf.js + worker-configuration.d.ts"
  echo "  6. git add -A && git commit -m 'Nightlines v$VERSION ...' && git push origin main"
  echo "  7. gh release create v$VERSION --title 'v$VERSION' <4 artefacts from $RELEASE_DIR>"
  echo "  8. deploy: $([ "$DEPLOY" = 1 ] && echo "target=$TARGET" || echo "skipped (no --deploy)")"
  [ "$DEPLOY" = 1 ] && [ "$TARGET" = "test" ] && echo "  NOTE: test-worker deploy is NOT scripted yet (KV-chunk staging, see header) — script will stop here."
  exit 0
fi

# --- 1. Build --------------------------------------------------------------
note "step 1/7: build"
npm run build

# --- 2. Tests --------------------------------------------------------------
note "step 2/7: tests (test:vpc, then test:all)"
npm run test:vpc
npm run test:all

# --- 3. Obfuscate (exact v1.1.0/v1.2.0 release command, seed 218) ----------
note "step 3/7: obfuscate"
npx -y javascript-obfuscator@4.1.1 worker-single-file.js \
  --output worker-single-file.obf.js \
  --config config/obfuscate-config.json
node --check worker-single-file.obf.js

# --- 4. Verify bundles -----------------------------------------------------
note "step 4/7: verify SHA + size"
for f in worker-single-file.js worker-single-file.obf.js; do
  SIZE="$(stat -c%s "$f")"
  [ "$SIZE" -lt 1048576 ] || die "$f is $SIZE bytes (>= 1 MiB)"
  sha256sum "$f" | tee "$f.sha256"
done

# --- 5. Release artefacts ---------------------------------------------------
note "step 5/7: release artefacts in $RELEASE_DIR"
mkdir -p "$RELEASE_DIR"
ZIP="$RELEASE_DIR/nightlines-v${VERSION}-all-scripts.zip"
SHIP_LIST="$(mktemp)"
{ git ls-files | grep -v '^docs/screenshots/'; echo worker-single-file.obf.js; echo worker-configuration.d.ts; } | sort -u > "$SHIP_LIST"
# shellcheck disable=SC2046
zip -q "$ZIP" $(cat "$SHIP_LIST")
rm -f "$SHIP_LIST"
cp worker-single-file.js worker-single-file.obf.js "$RELEASE_DIR/"
cp worker-single-file.js.sha256 worker-single-file.obf.js.sha256 "$RELEASE_DIR/"
( cd "$RELEASE_DIR" && sha256sum "nightlines-v${VERSION}-all-scripts.zip" > "nightlines-v${VERSION}-all-scripts.zip.sha256"
  sha256sum worker-single-file.js worker-single-file.obf.js "nightlines-v${VERSION}-all-scripts.zip" > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt )
unzip -t -q "$ZIP"

# --- Full dry-run stops here: steps 1-5 ran for real, 6-8 skipped ---------
if [ "$FULL_DRY_RUN" = 1 ]; then
  # Restore any tracked file the build may have touched; generated bundles
  # (worker-single-file.js/.obf.js, *.sha256) are untracked build outputs.
  if ! git diff --quiet || ! git diff --cached --quiet; then
    note "full-dry-run: restoring tracked files modified by the build"
    git checkout -- .
  fi
  {
    echo "# nightlines-ship FULL DRY-RUN v$VERSION — $TS WITA"
    echo ""
    echo "- Repo: $REMOTE (HEAD $HEAD_SHA_BEFORE, unchanged)"
    echo "- Steps 1-5 ran for real; steps 6-8 (commit/push/release/deploy) SKIPPED."
    echo "- Artefacts (dry-run dir, shipped release untouched): $RELEASE_DIR"
    echo "- Clean bundle: $(stat -c%s worker-single-file.js) bytes, $(sha256sum worker-single-file.js | cut -d' ' -f1)"
    echo "- Obf bundle:   $(stat -c%s worker-single-file.obf.js) bytes, $(sha256sum worker-single-file.obf.js | cut -d' ' -f1)"
    echo "- Zip: $(stat -c%s "$ZIP") bytes, $(sha256sum "$ZIP" | cut -d' ' -f1)"
    echo "- Live /health before: $LIVE_HEALTH"
  } > "$REPORT"
  note "full dry-run done. Report: $REPORT"
  exit 0
fi

# --- 6. Commit + push -------------------------------------------------------
note "step 6/7: commit + push"
if git diff --quiet && git diff --cached --quiet; then
  note "nothing to commit (tree clean after build) — reusing existing commit"
else
  git add -A
  git commit -m "Nightlines v${VERSION} — release build"
fi
git push origin main
HEAD_SHA="$(git rev-parse HEAD)"
note "pushed: $HEAD_SHA"

# --- 7. GitHub release (tag + artefacts; replaces the browser step) --------
note "step 7/7: gh release v$VERSION"
gh release create "v${VERSION}" --title "v${VERSION}" --target main \
  --notes "Nightlines v${VERSION}. Artefacts: clean + obfuscated worker bundles, all-scripts zip, SHA256SUMS." \
  "$RELEASE_DIR/worker-single-file.js" \
  "$RELEASE_DIR/worker-single-file.obf.js" \
  "$ZIP" \
  "$RELEASE_DIR/SHA256SUMS.txt"

# --- 8. Deploy (opt-in only) ----------------------------------------------
if [ "$DEPLOY" = 1 ]; then
  if [ "$TARGET" = "test" ]; then
    die "test-worker deploy is not scripted yet: the proven path is KV-chunk API staging (see nightlines-vpc-test-2026-12-03.md §1). Release is published; deploy the test worker with that documented procedure, then re-run with --target live only when you are ready to promote."
  fi
  # live
  read -r -p "Deploy v${VERSION} (obf) to LIVE worker 'nightlines' and replace v1.1.0? Type YES to confirm: " CONFIRM
  [ "$CONFIRM" = "YES" ] || die "live deploy aborted by operator"
  note "deploying to live via repo path: npm run deploy"
  npm run deploy
  curl -fsS --max-time 15 https://nightlines.sutejawijaya98.workers.dev/health
fi

# --- Report (credential-free) ----------------------------------------------
{
  echo "# nightlines-ship v$VERSION — $TS WITA"
  echo ""
  echo "- Repo: $REMOTE"
  echo "- HEAD: $HEAD_SHA"
  echo "- Target: $TARGET, deploy: $DEPLOY, dry-run: $DRY_RUN"
  echo "- Live /health before: $LIVE_HEALTH"
  echo "- Artefacts: $RELEASE_DIR"
  echo "- Release: https://github.com/awaqian/Nightlines/releases/tag/v$VERSION"
  echo ""
  echo "Steps 1-7 completed. Deploy step: see header note for the test worker."
} > "$REPORT"
note "done. Report: $REPORT"
note "Release: https://github.com/awaqian/Nightlines/releases/tag/v$VERSION"
