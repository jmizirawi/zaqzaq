"""Check that every strong import of an iOS app binary is exported by the
library dyld will look in, on a given iOS version (from Xcode DeviceSupport).

Catches launch crashes ("Symbol not found") on older iOS versions.

usage: python3 -I scripts/check-ios-symbols.py <app binary> <DeviceSupport .../Symbols dir>
"""
import re
import subprocess
import sys
from functools import lru_cache

binary, root = sys.argv[1], sys.argv[2]


def run(*args):
    return subprocess.run(args, capture_output=True, text=True).stdout


# install name of each linked library, keyed by the short name dyld_info prints
installs = {}
for line in run('otool', '-L', binary).splitlines()[1:]:
    path = line.strip().split(' ')[0]
    name = path.rsplit('/', 1)[-1]
    name = re.sub(r'\.dylib$', '', name)
    name = re.sub(r'\.A$|\.B$|\.1$', '', name)
    installs[name] = path


@lru_cache(None)
def exports(install):
    """Exports of a library on the device, following LC_REEXPORT_DYLIB."""
    path = root + install
    syms = set()
    for l in run('nm', '-g', path).splitlines():
        # "<addr> T _sym", or "         I _sym (indirect for _sym)": 'I' entries
        # are per-symbol re-exports (libc++ → libc++abi, Foundation → CFNetwork)
        m = re.match(r'^\s*(?:[0-9a-fA-F]+\s+)?([A-Za-z])\s+(\S+)', l)
        if m and m.group(1) != 'U':
            syms.add(m.group(2))
    for line in run('otool', '-L', path).splitlines()[1:]:
        dep = line.strip().split(' ')[0]
        # libSystem umbrellas /usr/lib/system/* (memcpy, strlen, …)
        if 'reexport' in line or (install.startswith('/usr/lib/libSystem') and dep.startswith('/usr/lib/system/')):
            syms |= exports(dep)
    return syms


missing = {}
for line in run('dyld_info', '-imports', binary).splitlines():
    m = re.match(r'\s+0x[0-9A-Fa-f]+\s+(\S+)\s+(\[weak-import\]\s+)?\(from (\S+)\)', line)
    if not m or m.group(2) or m.group(3) == "libSystem":
        continue
    sym, lib = m.group(1), m.group(3)
    install = installs.get(lib)
    if not install:
        # e.g. libSystem → /usr/lib/libSystem.B.dylib
        install = next((v for k, v in installs.items() if k.startswith(lib)), None)
    if install and sym not in exports(install):
        missing.setdefault(lib, []).append(sym)

if missing:
    for lib, syms in missing.items():
        print(f'MISSING from {lib}: {len(syms)}')
        for s in syms[:10]:
            print('   ', s)
    sys.exit(1)
print('OK: all strong imports resolve')
