#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' \
    'Usage: render_svg.sh [options] INPUT.svg [OUTPUT.png]' \
    '' \
    'Validate an editable SVG source, render its PNG, fully decode every raster, and' \
    'create temporary review images. OUTPUT defaults to INPUT with a .png suffix.' \
    '' \
    'Options:' \
    '  --zoom FACTOR         PNG zoom factor (default: 2)' \
    '  --preview-width PX    Review preview width (default: 980)' \
    '  --crop-size PX        Maximum native crop width/height (default: 1900)' \
    '  --crop-overlap PX     Native crop overlap (default: 200)' \
    '  --review-dir DIR      Review output directory (default: a new temp directory)' \
    '  --no-review-images    Do not create a preview or native crops' \
    '  -h, --help            Show this help' \
    '' \
    'The input SVG remains the canonical editable source. The review directory must' \
    'not already exist or contain the source or final PNG. Remove it after inspection.'
}

fail() {
  printf 'render_svg.sh: %s\n' "$*" >&2
  exit 1
}

fail_usage() {
  printf 'render_svg.sh: %s\n' "$*" >&2
  exit 2
}

missing_tool() {
  local tool=$1
  local mac_package=$2
  local linux_hint=$3
  case "$(uname -s)" in
    Darwin) fail "$tool is required; on macOS run: brew install $mac_package" ;;
    Linux) fail "$tool is required; $linux_hint" ;;
    *) fail "$tool is required; on macOS run: brew install $mac_package; $linux_hint" ;;
  esac
}

positive_integer() {
  [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

nonnegative_integer() {
  [[ "$1" == 0 || "$1" =~ ^[1-9][0-9]*$ ]]
}

positive_number() {
  [[ "$1" =~ ^([0-9]+([.][0-9]*)?|[.][0-9]+)$ ]] \
    && awk -v value="$1" 'BEGIN { exit !(value > 0) }'
}

lexical_absolute_path() {
  local candidate=$1
  local component
  local count
  local result=""
  local -a components=()
  local -a stack=()
  [[ "$candidate" == /* ]] || candidate="$PWD/$candidate"
  IFS='/' read -r -a components <<<"$candidate"
  for component in "${components[@]}"; do
    case "$component" in
      ''|.) ;;
      ..)
        count=${#stack[@]}
        ((count == 0)) || unset "stack[$((count - 1))]"
        ;;
      *) stack[${#stack[@]}]=$component ;;
    esac
  done
  for component in "${stack[@]}"; do result="$result/$component"; done
  printf '%s\n' "${result:-/}"
}

first_missing_directory() {
  local candidate
  local first_missing=""
  local parent
  candidate=$(lexical_absolute_path "$1")
  while [[ ! -e "$candidate" && ! -L "$candidate" ]]; do
    first_missing=$candidate
    parent=$(dirname "$candidate")
    [[ "$parent" != "$candidate" ]] || break
    candidate=$parent
  done
  [[ -n "$first_missing" && -d "$candidate" ]] || return 1
  printf '%s\n' "$first_missing"
}

review_conflicts_with_final() {
  local review=$1
  local final=$2
  [[ "$review" == "$final" || "$review" == "$final/"* || "$final" == "$review/"* ]]
}

zoom=2
preview_width=980
crop_size=1900
crop_overlap=200
review_dir=""
review_images=1
positionals=()

while (($#)); do
  case "$1" in
    --zoom)
      (($# >= 2)) || fail_usage "--zoom requires a value"
      zoom=$2
      shift 2
      ;;
    --preview-width)
      (($# >= 2)) || fail_usage "--preview-width requires a value"
      preview_width=$2
      shift 2
      ;;
    --crop-size)
      (($# >= 2)) || fail_usage "--crop-size requires a value"
      crop_size=$2
      shift 2
      ;;
    --crop-overlap)
      (($# >= 2)) || fail_usage "--crop-overlap requires a value"
      crop_overlap=$2
      shift 2
      ;;
    --review-dir)
      (($# >= 2)) || fail_usage "--review-dir requires a value"
      review_dir=$2
      shift 2
      ;;
    --no-review-images)
      review_images=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while (($#)); do
        positionals+=("$1")
        shift
      done
      ;;
    -*) fail_usage "unknown option: $1" ;;
    *)
      positionals+=("$1")
      shift
      ;;
  esac
done

((${#positionals[@]} >= 1 && ${#positionals[@]} <= 2)) || {
  usage >&2
  exit 2
}

positive_number "$zoom" || fail_usage "--zoom must be a positive number"
positive_integer "$preview_width" || fail_usage "--preview-width must be a positive integer"
positive_integer "$crop_size" || fail_usage "--crop-size must be a positive integer"
nonnegative_integer "$crop_overlap" || fail_usage "--crop-overlap must be a non-negative integer"
((crop_overlap < crop_size)) || fail_usage "--crop-overlap must be smaller than --crop-size"
((review_images == 1)) || [[ -z "$review_dir" ]] || fail_usage "--review-dir cannot be combined with --no-review-images"

input=${positionals[0]}
output=${positionals[1]:-${input%.svg}.png}
[[ "$input" == -* ]] && input="./$input"
[[ "$output" == -* ]] && output="./$output"
[[ "$input" == *.svg ]] || fail_usage "input must have a .svg suffix: $input"
[[ "$output" == *.png ]] || fail_usage "output must have a .png suffix: $output"
[[ -f "$input" && ! -L "$input" ]] || fail "input must be a regular SVG file: $input"

grep -Eiqz '<svg([[:space:]]|>)' "$input" || fail "input does not contain an SVG root element"
svg_flat=$(tr '\r\n' '  ' <"$input")
external_refs=$(printf '%s' "$svg_flat" \
  | grep -Eoi "(xlink:href|href)[[:space:]]*=[[:space:]]*[\"'][^\"']+[\"']" \
  | grep -Eiv "=[[:space:]]*[\"'](#|data:)" || true)
[[ -z "$external_refs" ]] || fail "SVG contains an external resource or link; embed assets as data URIs"
if grep -Eiqz '<foreignObject([[:space:]]|>)' "$input"; then
  fail "foreignObject content is not portable through librsvg; use SVG text elements"
fi
if grep -Eiqz '<script([[:space:]>])|javascript:|[[:space:]]on[a-z]+[[:space:]]*=' "$input"; then
  fail "active SVG content is not allowed"
elif (( $? > 1 )); then
  fail "could not scan SVG active content"
fi
grep -Eiq '@import' "$input" && fail "SVG contains an external CSS resource"
external_css_refs=$(printf '%s' "$svg_flat" \
  | grep -Eoi "url\\([[:space:]]*[\"']?[^)]*" \
  | grep -Eiv "url\\([[:space:]]*[\"']?(#|data:)" || true)
[[ -z "$external_css_refs" ]] || fail "SVG contains an external CSS resource"

command -v rsvg-convert >/dev/null 2>&1 \
  || missing_tool rsvg-convert librsvg "install librsvg with your package manager (Debian/Ubuntu: librsvg2-bin; Fedora: librsvg)"
command -v node >/dev/null 2>&1 || missing_tool node node "install Node.js with your package manager"

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
png_verifier="$script_dir/verify_png.mjs"
file_ops="$script_dir/file_ops.mjs"
[[ -f "$png_verifier" ]] || fail "PNG verifier is missing: $png_verifier"
[[ -f "$file_ops" ]] || fail "file operation helper is missing: $file_ops"

input_abs=$(lexical_absolute_path "$input")
output_abs=$(lexical_absolute_path "$output")
output_dir=$(dirname "$output")
mkdir -p "$output_dir" || fail "cannot create output directory: $output_dir"
if [[ -L "$output" ]] || [[ -e "$output" && ! -f "$output" ]]; then
  fail "output target must be a regular file or absent: $output"
fi

review_leaf_reserved=0
review_ancestors_reserved=0
review_cleanup_root=""
keep_review=0
tmp_dir=""
publish_tmp=""
active_child_pid=""
cleanup_done=0

reap_child() {
  if [[ -n "$active_child_pid" ]]; then
    kill "$active_child_pid" 2>/dev/null || true
    wait "$active_child_pid" 2>/dev/null || true
    active_child_pid=""
  fi
}

run_owned() {
  local status=0
  "$@" &
  active_child_pid=$!
  wait "$active_child_pid" || status=$?
  active_child_pid=""
  return "$status"
}

cleanup() {
  local exit_status=$?
  if ((cleanup_done == 1)); then
    return "$exit_status"
  fi
  cleanup_done=1
  trap - EXIT INT TERM HUP
  reap_child
  [[ -z "$tmp_dir" ]] || rm -r "$tmp_dir" 2>/dev/null || true
  [[ -z "$publish_tmp" ]] || rm -f "$publish_tmp" 2>/dev/null || true
  if ((review_leaf_reserved == 1 && keep_review == 0)); then
    [[ -z "$review_dir" ]] || rm -r "$review_dir" 2>/dev/null || true
  fi
  if ((review_ancestors_reserved == 1 && keep_review == 0)) && [[ -n "$review_cleanup_root" && "$review_cleanup_root" != "$review_dir" ]]; then
    local ancestor
    ancestor=$(dirname "$review_dir")
    while [[ -n "$ancestor" && "$ancestor" != "/" && "$ancestor" != "." ]]; do
      if [[ -e "$ancestor" || -L "$ancestor" ]]; then
        rmdir "$ancestor" 2>/dev/null || break
      fi
      [[ "$ancestor" != "$review_cleanup_root" ]] || break
      ancestor=$(dirname "$ancestor")
    done
  fi
  return "$exit_status"
}

on_signal() {
  local code=$1
  trap - EXIT
  cleanup || true
  exit "$code"
}

install_signal_traps() {
  trap cleanup EXIT
  trap 'on_signal 130' INT
  trap 'on_signal 143' TERM
  trap 'on_signal 129' HUP
}

mask_allocation_signals() {
  trap '' HUP INT TERM
}

restore_allocation_signals() {
  trap - HUP INT TERM
  install_signal_traps
}

reserve_temp_directory() {
  local target_variable=$1
  local template=$2
  local allocated
  local status
  mask_allocation_signals
  if allocated=$(mktemp -d "$template"); then
    printf -v "$target_variable" '%s' "$allocated"
    restore_allocation_signals
    return 0
  else
    status=$?
  fi
  restore_allocation_signals
  return "$status"
}

reserve_temp_file() {
  local target_variable=$1
  local template=$2
  local allocated
  local status
  mask_allocation_signals
  if allocated=$(mktemp "$template"); then
    printf -v "$target_variable" '%s' "$allocated"
    restore_allocation_signals
    return 0
  else
    status=$?
  fi
  restore_allocation_signals
  return "$status"
}

install_signal_traps

if ((review_images == 1)); then
  if [[ -z "$review_dir" ]]; then
    review_leaf_reserved=1
    reserve_temp_directory review_dir "${TMPDIR:-/tmp}/diagram-review.XXXXXX" \
      || fail "cannot reserve a temporary review directory"
    review_cleanup_root=$review_dir
  else
    review_dir=$(lexical_absolute_path "$review_dir")
    if review_conflicts_with_final "$review_dir" "$input_abs" || review_conflicts_with_final "$review_dir" "$output_abs"; then
      fail "review directory must not equal, contain, or sit beneath the SVG source or final PNG: $review_dir"
    fi
    [[ ! -e "$review_dir" && ! -L "$review_dir" ]] || fail "review directory already exists: $review_dir"
    review_cleanup_root=$(first_missing_directory "$review_dir") \
      || fail "cannot identify the review directory allocation root: $review_dir"
    allocation_status=0
    mask_allocation_signals
    if mkdir -m 0700 "$review_cleanup_root"; then
      review_ancestors_reserved=1
      if [[ "$review_cleanup_root" == "$review_dir" ]]; then
        review_leaf_reserved=1
      else
        if mkdir -p "$(dirname "$review_dir")"; then
          if mkdir -m 0700 "$review_dir"; then
            review_leaf_reserved=1
          else
            allocation_status=$?
          fi
        else
          allocation_status=$?
        fi
      fi
    else
      allocation_status=$?
    fi
    restore_allocation_signals
    ((allocation_status == 0)) || fail "cannot create review directory: $review_dir (status $allocation_status)"
  fi
fi

reserve_temp_directory tmp_dir "${TMPDIR:-/tmp}/diagram-svg-render.XXXXXX" \
  || fail "cannot reserve a render directory"
run_owned rsvg-convert --zoom "$zoom" "$input" -o "$tmp_dir/render.png"
run_owned node "$png_verifier" "$tmp_dir/render.png" >"$tmp_dir/png-verify.out" \
  || fail "rendered PNG failed full decode verification"
png_verification=$(cat "$tmp_dir/png-verify.out")
read -r png_width png_height _ <<<"$png_verification"

crop_count=0
if ((review_images == 1)); then
  review_stage="$tmp_dir/review"
  mkdir "$review_stage"
  run_owned rsvg-convert --width "$preview_width" "$input" -o "$review_stage/preview-${preview_width}.png"

  axis_positions() {
    local length=$1
    local position=0
    local next
    local step=$((crop_size - crop_overlap))
    printf '0'
    while ((position + crop_size < length)); do
      next=$((position + step))
      if ((next + crop_size >= length)); then next=$((length - crop_size)); fi
      ((next > position)) || break
      printf ' %s' "$next"
      position=$next
    done
    printf '\n'
  }

  x_positions=$(axis_positions "$png_width")
  y_positions=$(axis_positions "$png_height")
  crop_columns=$(wc -w <<<"$x_positions" | tr -d ' ')
  crop_rows=$(wc -w <<<"$y_positions" | tr -d ' ')
  ((crop_columns * crop_rows <= 100)) || fail "review would create more than 100 crops; increase --crop-size"

  row=0
  for y in $y_positions; do
    row=$((row + 1))
    column=0
    crop_height=$crop_size
    ((y + crop_height <= png_height)) || crop_height=$((png_height - y))
    for x in $x_positions; do
      column=$((column + 1))
      crop_width=$crop_size
      ((x + crop_width <= png_width)) || crop_width=$((png_width - x))
      crop_count=$((crop_count + 1))
      printf -v crop_name 'crop-r%02d-c%02d-x%s-y%s-%sx%s.png' \
        "$row" "$column" "$x" "$y" "$crop_width" "$crop_height"
      run_owned rsvg-convert --zoom "$zoom" --left="-$x" --top="-$y" \
        --page-width "$crop_width" --page-height "$crop_height" \
        "$input" -o "$review_stage/$crop_name"
    done
  done
  run_owned node "$png_verifier" "$review_stage"/*.png >/dev/null \
    || fail "one or more review images failed full decode verification"
fi

reserve_temp_file publish_tmp "$output_dir/.diagram-svg-publish.XXXXXX" \
  || fail "cannot reserve an output staging file"
install -m 0644 "$tmp_dir/render.png" "$publish_tmp"
if ((review_images == 1)); then
  for review_file in "$review_stage"/*; do
    install -m 0644 "$review_file" "$review_dir/$(basename "$review_file")"
  done
fi
if [[ -L "$output" ]] || [[ -e "$output" && ! -f "$output" ]]; then
  fail "output target changed during rendering and is no longer a regular file or absent: $output"
fi
run_owned node "$file_ops" rename "$publish_tmp" "$output"
publish_tmp=""
keep_review=$review_images

aspect_ratio=$(awk -v width="$png_width" -v height="$png_height" 'BEGIN { printf "%.2f", width / height }')
printf 'Render: SVG-native; librsvg; zoom=%s\n' "$zoom"
printf 'Dimensions: PNG %sx%s; width/height=%s\n' "$png_width" "$png_height" "$aspect_ratio"
printf 'SVG source: %s\nPNG: %s\n' "$input" "$output"
if ((review_images == 1)); then
  printf 'Review directory: %s\n' "$review_dir"
  printf 'Preview (%spx): %s/preview-%s.png\n' "$preview_width" "$review_dir" "$preview_width"
  printf 'Native crops: %s file(s), max %sx%s with %spx overlap\n' \
    "$crop_count" "$crop_size" "$crop_size" "$crop_overlap"
fi
