#!/usr/bin/env bash
set -euo pipefail
export UV_LOCK_TIMEOUT="${UV_LOCK_TIMEOUT:-1800}"
# Official runtime setup. Explicit task selection avoids downloading every
# dataset when installing a single adapter.
kind="${1:?usage: setup-official-benchmarks.sh jb|lab [root] [task-id]}"
bench_root="${2:-$HOME/.aether/benchmarks/dependencies}"
selection="${3:-}"
case "$kind" in
  jb) repo=job-bench-eval; remote=https://github.com/Job-Bench/job-bench-eval; revision=fa03a17f9ff662f136798a274e10011c3aa00fd0 ;;
  lab) repo=harvey-labs; remote=https://github.com/harveyai/harvey-labs; revision=b58a28ae9fde5ee4b810e53b4fd0a1915325a35d ;;
  *) echo "unknown benchmark: $kind" >&2; exit 2 ;;
esac
destination="$bench_root/$repo"
mkdir -p "$destination"
if [[ ! -d "$destination/.git" ]]; then
  git -C "$destination" init -q
  git -C "$destination" remote add origin "$remote"
  git -C "$destination" fetch --depth 1 origin "$revision"
  if [[ "$kind" == lab && -n "$selection" ]]; then
    [[ "$selection" != /* && "$selection" != *..* ]] || { echo 'invalid task path' >&2; exit 2; }
    git -C "$destination" sparse-checkout init --cone
    git -C "$destination" sparse-checkout set evaluation utils "tasks/$selection"
  fi
  git -C "$destination" checkout --detach FETCH_HEAD
elif [[ "$(git -C "$destination" rev-parse HEAD)" != "$revision" ]]; then
  echo "existing checkout has another revision; choose another root: $destination" >&2
  exit 2
fi
cd "$destination"
if [[ "$kind" == wb ]]; then
  harbor_runtime="$bench_root/harbor-runtime"
  harbor_revision=527d50deb63a5d279e8c20593c18a2cbc7f61f9e
  if [[ ! -d "$harbor_runtime/.git" ]]; then
    mkdir -p "$harbor_runtime"
    git -C "$harbor_runtime" init -q
    git -C "$harbor_runtime" remote add origin https://github.com/harbor-framework/harbor.git
    git -C "$harbor_runtime" -c http.version=HTTP/1.1 fetch --depth 1 origin "$harbor_revision"
    git -C "$harbor_runtime" checkout --detach FETCH_HEAD
  fi
  [[ "$(git -C "$harbor_runtime" rev-parse HEAD)" == "$harbor_revision" ]] || { echo 'Harbor runtime revision mismatch' >&2; exit 2; }
  uv sync --frozen --no-install-package harbor
  uv pip install --no-deps "$harbor_runtime"
elif [[ -f uv.lock ]]; then
  for attempt in 1 2 3; do
    if UV_HTTP_TIMEOUT=120 uv sync --frozen; then break; fi
    [[ "$attempt" -lt 3 ]] || exit 1
  done
else uv venv --python 3.12; uv pip install -r requirements.txt; fi
case "$kind" in
  jb)
    uv pip install 'python-docx>=1.1,<2'
    if [[ -n "$selection" ]]; then
      uv run --no-sync python - "$selection" <<'PY'
import json, pathlib, shutil, sys, tempfile
from huggingface_hub import HfApi, snapshot_download
task = pathlib.PurePosixPath(sys.argv[1])
if task.is_absolute() or '..' in task.parts or len(task.parts) != 2:
    raise SystemExit('task must be profession/taskN')
revision = HfApi().dataset_info('JobBench/job-bench').sha
stage = tempfile.mkdtemp(prefix='aether-jb-')
try:
    snapshot_download('JobBench/job-bench', repo_type='dataset', revision=revision,
                      allow_patterns=[f'dataset/{task}/**'], local_dir=stage)
    src = pathlib.Path(stage) / 'dataset' / str(task)
    if not (src / 'task_folder/TASK_INSTRUCTIONS.txt').is_file():
        raise SystemExit('requested upstream task not found')
    dst = pathlib.Path('dataset/main') / str(task)
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists(): raise SystemExit(f'task already exists: {dst}')
    shutil.copytree(src, dst)
    (dst / '.aether-source.json').write_text(json.dumps({'repository':'JobBench/job-bench','revision':revision}))
finally:
    shutil.rmtree(stage)
PY
    fi ;;
  lab)
    if ! command -v pandoc >/dev/null && [[ ! -x .venv/bin/pandoc ]]; then
      pandoc_version=3.6.4
      case "$(uname -s)/$(uname -m)" in
        Darwin/x86_64) archive="pandoc-$pandoc_version-x86_64-macOS.zip" ;;
        Darwin/arm64) archive="pandoc-$pandoc_version-arm64-macOS.zip" ;;
        Linux/x86_64) archive="pandoc-$pandoc_version-linux-amd64.tar.gz" ;;
        Linux/aarch64) archive="pandoc-$pandoc_version-linux-arm64.tar.gz" ;;
        *) echo 'install pandoc for this platform first' >&2; exit 2 ;;
      esac
      pandoc_stage="$(mktemp -d)"
      trap 'rm -rf "$pandoc_stage"' EXIT
      curl --fail --location --retry 3 "https://github.com/jgm/pandoc/releases/download/$pandoc_version/$archive" -o "$pandoc_stage/$archive"
      if [[ "$archive" == *.zip ]]; then unzip -q "$pandoc_stage/$archive" -d "$pandoc_stage";
      else tar -xzf "$pandoc_stage/$archive" -C "$pandoc_stage"; fi
      pandoc_binary="$(find "$pandoc_stage" -type f -name pandoc -print -quit)"
      [[ -n "$pandoc_binary" ]] || { echo 'pandoc executable missing in archive' >&2; exit 1; }
      cp "$pandoc_binary" .venv/bin/pandoc
    fi ;;
esac
printf 'Official benchmark runtime ready: %s\n' "$destination"
