#!/usr/bin/env python3
"""Shell and Python payloads executed on the SSH host."""

from textwrap import dedent

REMOTE_COMMON = (
    dedent(
        r"""
    import os
    import pathlib
    import stat
    import sys

    def fail(message, exit_code=2):
        print(f"error: {message}", file=sys.stderr)
        raise SystemExit(exit_code)

    def kind_from_mode(mode):
        if stat.S_ISREG(mode):
            return "regular file"
        if stat.S_ISDIR(mode):
            return "directory"
        if stat.S_ISLNK(mode):
            return "symlink"
        if stat.S_ISCHR(mode):
            return "character device"
        if stat.S_ISBLK(mode):
            return "block device"
        if stat.S_ISFIFO(mode):
            return "fifo"
        if stat.S_ISSOCK(mode):
            return "socket"
        return "special file"

    def lstat_or_none(path):
        try:
            return path.lstat()
        except FileNotFoundError:
            return None

    def ensure_existing_regular_file(path, *, action, follow_symlinks=False, flag='--follow-symlinks'):
        st = lstat_or_none(path)
        if st is None:
            fail(f"path does not exist: {path}")
        kind = kind_from_mode(st.st_mode)
        if kind == 'symlink':
            if not follow_symlinks:
                fail(f"refusing to {action} symlink path: {path}; pass {flag} to follow symlinks explicitly")
            try:
                target_st = path.stat()
            except FileNotFoundError:
                fail(f"broken symlink: {path}")
            target_kind = kind_from_mode(target_st.st_mode)
            if target_kind != 'regular file':
                fail(f"refusing to {action} symlink whose target is not a regular file: {path} ({target_kind})")
            return stat.S_IMODE(target_st.st_mode)
        if kind != 'regular file':
            fail(f"refusing to {action} non-regular path: {path} ({kind})")
        return stat.S_IMODE(st.st_mode)

    def ensure_mutable_regular_file_target(path, *, action, make_parents=False):
        if make_parents:
            path.parent.mkdir(parents=True, exist_ok=True)
        elif not path.parent.exists():
            fail(f"parent directory does not exist: {path.parent}")
        st = lstat_or_none(path)
        if st is None:
            return None
        kind = kind_from_mode(st.st_mode)
        if kind != 'regular file':
            fail(f"refusing to {action} non-regular target: {path} ({kind})")
        return stat.S_IMODE(st.st_mode)

    def parse_mode_arg(mode_arg):
        if mode_arg == '-':
            return None
        try:
            mode = int(mode_arg, 8)
        except ValueError:
            fail(f"invalid file mode: {mode_arg!r}; expected octal like 0644")
        if not 0 <= mode <= 0o7777:
            fail(f"invalid file mode: {mode_arg!r}; expected octal between 0000 and 7777")
        return mode

    def handle_uncaught(exc_type, exc, _traceback):
        if issubclass(exc_type, (LookupError, ValueError)):
            exit_code = 2
        else:
            exit_code = 3
        print(f"error: {exc}", file=sys.stderr)
        try:
            sys.stderr.flush()
            sys.stdout.flush()
        except OSError:
            pass
        os._exit(exit_code)

    sys.excepthook = handle_uncaught
    """
    ).strip()
    + "\n\n"
)

REMOTE_READ = (
    REMOTE_COMMON
    + dedent(
        r"""
    path = pathlib.Path(sys.argv[1])
    encoding = sys.argv[2]
    start_line = int(sys.argv[3])
    max_lines = int(sys.argv[4])
    follow_symlinks = sys.argv[5] == '1'

    ensure_existing_regular_file(path, action='read', follow_symlinks=follow_symlinks)
    start_index = max(start_line - 1, 0)
    if max_lines == 0:
        pass
    elif max_lines < 0:
        with path.open('r', encoding=encoding, errors='replace', newline='') as fh:
            text = fh.read()
        lines = text.splitlines(keepends=True)
        sys.stdout.write(''.join(lines[start_index:]))
    else:
        stop_index = start_index + max_lines
        line_index = 0
        pending = ''
        eof = False
        with path.open('r', encoding=encoding, errors='replace', newline='') as fh:
            while line_index < stop_index and not eof:
                chunk = fh.read(16384)
                if not chunk:
                    eof = True
                    data = pending
                    pending = ''
                else:
                    data = pending + chunk
                    if data.endswith('\r'):
                        pending = '\r'
                        data = data[:-1]
                    else:
                        pending = ''
                if not data:
                    continue
                for part in data.splitlines(keepends=True):
                    if line_index >= start_index:
                        sys.stdout.write(part)
                    if part[-1] in '\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029':
                        line_index += 1
                        if line_index >= stop_index:
                            break
    """
    ).strip()
    + "\n"
)

REMOTE_WRITE = (
    REMOTE_COMMON
    + dedent(
        r"""
    import tempfile

    path = pathlib.Path(sys.argv[1])
    make_parents = sys.argv[2] == '1'
    mode_arg = sys.argv[3]
    data = sys.stdin.buffer.read()

    target_mode = parse_mode_arg(mode_arg)
    existing_mode = ensure_mutable_regular_file_target(path, action='overwrite', make_parents=make_parents)
    if target_mode is None:
        target_mode = existing_mode

    fd, tmp_name = tempfile.mkstemp(prefix=f'.{path.name}.', suffix='.tmp', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if target_mode is not None:
            os.chmod(tmp_name, target_mode)
        os.replace(tmp_name, path)
        print(f'wrote {len(data)} bytes to {path}', file=sys.stderr)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    """
    ).strip()
    + "\n"
)

REMOTE_REPLACE = (
    REMOTE_COMMON
    + dedent(
        r"""
    import json
    import tempfile

    def find_all(haystack, needle):
        positions = []
        start = 0
        while True:
            idx = haystack.find(needle, start)
            if idx == -1:
                return positions
            positions.append(idx)
            start = idx + len(needle)

    path = pathlib.Path(sys.argv[1])
    try:
        spec = json.loads(sys.stdin.read())
    except json.JSONDecodeError as exc:
        fail(f'replace spec is not valid JSON: {exc}')
    if not isinstance(spec, dict):
        fail('replace spec must be a JSON object')
    encoding = spec.get('encoding', 'utf-8')
    if not isinstance(encoding, str):
        fail('replace spec encoding must be a string')
    edits = spec.get('edits')
    if not isinstance(edits, list) or not edits:
        fail('spec must contain a non-empty edits array')

    target_mode = ensure_existing_regular_file(path, action='edit')
    with path.open('r', encoding=encoding, errors='strict', newline='') as fh:
        original = fh.read()
    planned = []
    for edit_index, edit in enumerate(edits):
        if not isinstance(edit, dict):
            fail(f'edit #{edit_index + 1} must be an object')
        if 'old' not in edit or 'new' not in edit:
            fail(f'edit #{edit_index + 1} must include old and new')
        old = edit['old']
        new = edit['new']
        if not isinstance(old, str) or not isinstance(new, str):
            fail(f'edit #{edit_index + 1} old/new must be strings')
        if old == '':
            fail(f'edit #{edit_index + 1} old must not be empty')
        if 'expected_count' in edit:
            raw_count = edit['expected_count']
            if isinstance(raw_count, bool) or (
                isinstance(raw_count, float) and not raw_count.is_integer()
            ):
                fail(f'edit #{edit_index + 1} expected_count must be an integer')
            try:
                expected_count = int(raw_count)
            except (ValueError, TypeError, OverflowError):
                fail(f'edit #{edit_index + 1} expected_count must be an integer')
            if expected_count < 0:
                fail(f'edit #{edit_index + 1} expected_count must be >= 0')
        else:
            expected_count = 1
        matches = find_all(original, old)
        if len(matches) != expected_count:
            fail(f"edit #{edit_index + 1} expected {expected_count} match(es) for {old!r}, found {len(matches)}")
        for match_index, start in enumerate(matches):
            planned.append(
                {
                    'start': start,
                    'end': start + len(old),
                    'replacement': new,
                    'label': f'edit #{edit_index + 1} match #{match_index + 1}',
                }
            )

    planned.sort(key=lambda item: (item['start'], item['end']))
    for left, right in zip(planned, planned[1:]):
        if right['start'] < left['end']:
            fail(f"overlapping matches: {left['label']} overlaps {right['label']}")

    pieces = []
    cursor = 0
    for item in planned:
        pieces.append(original[cursor:item['start']])
        pieces.append(item['replacement'])
        cursor = item['end']
    pieces.append(original[cursor:])
    updated = ''.join(pieces)

    fd, tmp_name = tempfile.mkstemp(prefix=f'.{path.name}.', suffix='.tmp', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w', encoding=encoding, newline='') as fh:
            fh.write(updated)
            fh.flush()
            os.fsync(fh.fileno())
        if target_mode is not None:
            os.chmod(tmp_name, target_mode)
        os.replace(tmp_name, path)
        print(f'applied {len(edits)} edit(s) / {len(planned)} replacement(s) to {path}', file=sys.stderr)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    """
    ).strip()
    + "\n"
)

REMOTE_SLURP = (
    REMOTE_COMMON
    + dedent(
        r"""
    path = pathlib.Path(sys.argv[1])
    follow_symlinks = sys.argv[2] == '1'

    ensure_existing_regular_file(path, action='read', follow_symlinks=follow_symlinks)
    sys.stdout.buffer.write(path.read_bytes())
    """
    ).strip()
    + "\n"
)

REMOTE_BACKUP = (
    REMOTE_COMMON
    + dedent(
        r"""
    import ctypes
    import errno
    import shutil
    import tempfile

    def atomic_noclobber_rename(src, dst):
        libc = ctypes.CDLL(None, use_errno=True)
        src_bytes = os.fsencode(str(src))
        dst_bytes = os.fsencode(str(dst))
        if sys.platform == 'darwin':
            renamex_np = getattr(libc, 'renamex_np', None)
            if renamex_np is None:
                return False
            renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
            renamex_np.restype = ctypes.c_int
            result = renamex_np(src_bytes, dst_bytes, 4)
        elif sys.platform.startswith('linux'):
            renameat2 = getattr(libc, 'renameat2', None)
            if renameat2 is None:
                return False
            renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
            renameat2.restype = ctypes.c_int
            result = renameat2(-100, src_bytes, -100, dst_bytes, 1)
        else:
            return False
        if result == 0:
            return True
        err = ctypes.get_errno()
        if err == errno.EEXIST:
            fail(f'destination already exists: {dst}')
        if err in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP, getattr(errno, 'ENOTSUP', errno.EOPNOTSUPP)):
            return False
        raise OSError(err, os.strerror(err), str(dst))

    src = pathlib.Path(sys.argv[1])
    dest = pathlib.Path(sys.argv[2])
    follow_symlinks = sys.argv[3] == '1'

    ensure_existing_regular_file(src, action='back up', follow_symlinks=follow_symlinks)
    if dest == src:
        fail(f'destination must differ from source: {dest}')
    if lstat_or_none(dest) is not None:
        fail(f'destination already exists: {dest}')
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix='.ssh-unix-ops-backup.', suffix='.tmp', dir=str(dest.parent))
    try:
        with os.fdopen(fd, 'wb') as tmp_fh:
            with src.open('rb') as src_fh:
                shutil.copyfileobj(src_fh, tmp_fh)
            tmp_fh.flush()
            os.fsync(tmp_fh.fileno())
        shutil.copystat(src, tmp_name, follow_symlinks=follow_symlinks)
        try:
            os.link(tmp_name, dest)
        except FileExistsError:
            fail(f'destination already exists: {dest}')
        except OSError as exc:
            if exc.errno == errno.EEXIST:
                fail(f'destination already exists: {dest}')
            if exc.errno not in (
                errno.EXDEV,
                errno.EPERM,
                errno.EOPNOTSUPP,
                getattr(errno, 'ENOTSUP', errno.EOPNOTSUPP),
                errno.EMLINK,
                errno.ENOSYS,
                errno.EINVAL,
            ):
                raise
            if not atomic_noclobber_rename(tmp_name, dest):
                fail(f'cannot create atomic no-clobber backup at {dest}: filesystem supports neither hard links nor atomic no-clobber rename', exit_code=3)
        else:
            os.unlink(tmp_name)
        print(dest)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    """
    ).strip()
    + "\n"
)

REMOTE_RESTORE = (
    REMOTE_COMMON
    + dedent(
        r"""
    import shutil
    import tempfile

    dest = pathlib.Path(sys.argv[1])
    backup = pathlib.Path(sys.argv[2])
    make_parents = sys.argv[3] == '1'

    ensure_existing_regular_file(backup, action='restore from')
    target_mode = ensure_mutable_regular_file_target(dest, action='restore to', make_parents=make_parents)

    fd, tmp_name = tempfile.mkstemp(prefix=f'.{dest.name}.', suffix='.tmp', dir=str(dest.parent))
    os.close(fd)
    try:
        shutil.copy2(backup, tmp_name)
        if target_mode is not None:
            os.chmod(tmp_name, target_mode)
        os.replace(tmp_name, dest)
        print(dest)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    """
    ).strip()
    + "\n"
)

REMOTE_SHA256 = (
    REMOTE_COMMON
    + dedent(
        r"""
    import hashlib

    path = pathlib.Path(sys.argv[1])
    follow_symlinks = sys.argv[2] == '1'

    ensure_existing_regular_file(path, action='hash', follow_symlinks=follow_symlinks)
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b''):
            h.update(chunk)
    print(h.hexdigest())
    """
    ).strip()
    + "\n"
)

REMOTE_TREE_MANIFEST = (
    REMOTE_COMMON
    + dedent(
        r"""
    import hashlib
    import json

    root = pathlib.Path(sys.argv[1])
    include_sha256 = sys.argv[2] == '1'
    entries = []

    def digest_file(path):
        h = hashlib.sha256()
        with path.open('rb') as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b''):
                h.update(chunk)
        return h.hexdigest()

    def emit(entry):
        entries.append(json.dumps(entry, ensure_ascii=True, sort_keys=True))

    def walk(path, rel):
        st = path.lstat()
        mode = format(stat.S_IMODE(st.st_mode), '04o')
        if stat.S_ISLNK(st.st_mode):
            emit({'mode': mode, 'path': rel, 'target': os.readlink(path), 'type': 'symlink'})
            return
        if stat.S_ISREG(st.st_mode):
            entry = {'mode': mode, 'path': rel, 'size': st.st_size, 'type': 'file'}
            if include_sha256:
                entry['sha256'] = digest_file(path)
            emit(entry)
            return
        if stat.S_ISDIR(st.st_mode):
            if rel != '.':
                emit({'mode': mode, 'path': rel, 'type': 'dir'})
            children = sorted(os.scandir(path), key=lambda item: item.name)
            for child in children:
                child_rel = child.name if rel == '.' else f'{rel}/{child.name}'
                walk(pathlib.Path(child.path), child_rel)
            return
        emit({'mode': mode, 'path': rel, 'type': 'other'})

    if lstat_or_none(root) is None:
        fail(f'path does not exist: {root}')

    walk(root, '.')
    for line in entries:
        print(line)
    """
    ).strip()
    + "\n"
)

DOCTOR_SCRIPT = (
    dedent(
        r"""
    set -u
    printf 'user=%s\n' "${USER:-}"
    printf 'home=%s\n' "${HOME:-}"
    printf 'pwd=%s\n' "$PWD"
    printf 'login_shell=%s\n' "${SHELL:-}"
    printf 'uname=%s\n' "$(uname -srmo 2>/dev/null || uname -a)"
    if command -v bash >/dev/null 2>&1; then
        printf 'bash=%s\n' "$(command -v bash)"
    else
        printf 'bash=missing\n'
    fi
    if command -v python3 >/dev/null 2>&1; then
        printf 'python3=%s\n' "$(command -v python3)"
    else
        printf 'python3=missing\n'
    fi
    if command -v tar >/dev/null 2>&1; then
        printf 'tar=%s\n' "$(command -v tar)"
    else
        printf 'tar=missing\n'
    fi
    if command -v rsync >/dev/null 2>&1; then
        printf 'rsync=%s\n' "$(command -v rsync)"
    else
        printf 'rsync=missing\n'
    fi
    if command -v wslpath >/dev/null 2>&1; then
        printf 'wslpath=%s\n' "$(command -v wslpath)"
    else
        printf 'wslpath=missing\n'
    fi
    if mount | grep -q ' on /mnt/c '; then
        printf 'mnt_c_mount=%s\n' "$(mount | grep ' on /mnt/c ' | head -n 1)"
        printf 'mnt_c_fstype=%s\n' "$(stat -f -c %T /mnt/c 2>/dev/null || echo unknown)"
    fi
    """
    ).strip()
    + "\n"
)
