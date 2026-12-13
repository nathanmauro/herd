#!/usr/bin/env python3
"""Print process exact argv as JSON, read from the kernel (KERN_PROCARGS2).

Rex returns only argv0 for a terminal's process ("Rex never returns the other arguments,
because they can hold secrets"), and `ps -o args=` joins the arguments with spaces, which
can't be split back. herd needs the exact argv to keep an agent's launch flags on a resume.
Only works for processes of the same user.

  procargs.py <pid>                    # JSON array; exit 1 when unreadable
  procargs.py --batch [<pid> ...]      # JSON object { "<pid>": [...] | null }; exit 0
"""

import ctypes
import json
import struct
import sys

CTL_KERN = 1
KERN_ARGMAX = 8
KERN_PROCARGS2 = 49

_LIBC = ctypes.CDLL(None, use_errno=True)


def sysctl(mib, size):
    arr = (ctypes.c_int * len(mib))(*mib)
    buf = ctypes.create_string_buffer(size)
    length = ctypes.c_size_t(size)

    if _LIBC.sysctl(arr, len(mib), buf, ctypes.byref(length), None, 0) != 0:
        raise OSError(ctypes.get_errno(), "sysctl failed")

    return buf.raw[: length.value]


def argmax_size():
    return struct.unpack("i", sysctl([CTL_KERN, KERN_ARGMAX], 4))[0]


def argv_of(pid, argmax=None):
    size = argmax_size() if argmax is None else argmax
    raw = sysctl([CTL_KERN, KERN_PROCARGS2, pid], size)
    argc = struct.unpack("i", raw[:4])[0]

    # After argc: the executable path, NUL padding, then argc NUL-terminated arguments.
    rest = raw[4:]
    path_end = rest.index(b"\0")
    at = path_end

    while at < len(rest) and rest[at] == 0:
        at += 1

    args = []

    while len(args) < argc:
        end = rest.index(b"\0", at)
        args.append(rest[at:end].decode("utf-8", "surrogateescape"))
        at = end + 1

    return args


def run_batch(raw_pids):
    if not raw_pids:
        print("{}")
        return 0

    try:
        argmax = argmax_size()
    except Exception:  # noqa: BLE001 - unreadable argmax makes every pid unreadable
        print(json.dumps({str(p): None for p in raw_pids}))
        return 0

    out = {}

    for raw in raw_pids:
        key = str(raw)

        try:
            out[key] = argv_of(int(raw), argmax)
        except Exception:  # noqa: BLE001 - unreadable pid maps to null
            out[key] = None

    print(json.dumps(out))
    return 0


def main():
    args = sys.argv[1:]

    if args and args[0] == "--batch":
        return run_batch(args[1:])

    try:
        print(json.dumps(argv_of(int(args[0]))))
    except Exception:  # noqa: BLE001 - any failure means "can't read", reported by exit code
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
