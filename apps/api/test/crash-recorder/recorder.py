"""Crash recorder for the API test run. Test runs only: nothing in production loads this file.

    python3 recorder.py node --test ...

Starts the command once as its child, follows it and everything it starts with ptrace, and passes every signal on
unchanged. When a process really dies from a crash signal, it prints where: full records as "# crash: ..." comments and,
if the run failed, one extra "not ok" per crash, packed for the staging gate. That gate shows five failures, 200
characters a line, and masks any run of 32 characters from [A-Za-z0-9_+=-]. The exit status is always the command's own.

An offset such as node+0x1234 is a position in that file (not a virtual address). A stack is a guess: the words on the
stack that point just behind a call instruction. Linux on x86_64 or aarch64, Python standard library only.
"""
import bisect
import ctypes
import os
import re
import signal
import struct
import subprocess
import sys
from collections import namedtuple

LINE_MAX = 200
FRAMES_MAX = 12
STACK_BYTES = 32768
CRASH_SIGNALS = {
    signal.SIGSEGV, signal.SIGBUS, signal.SIGILL, signal.SIGFPE, signal.SIGABRT,
    signal.SIGTRAP,  # V8's own fatal errors end in a trap instruction
}

# struct user_regs_struct (x86_64) and struct user_pt_regs (aarch64) of the kernel, in memory order, eight bytes each.
REGISTERS = {
    'x86_64': ('r15 r14 r13 r12 rbp rbx r11 r10 r9 r8 rax rcx rdx rsi rdi orig_rax rip cs eflags rsp ss '
               'fs_base gs_base ds es fs gs').split(),
    'aarch64': [f'x{n}' for n in range(31)] + ['sp', 'pc', 'pstate'],
}
# Instruction pointer, stack pointer, then the order in which registers are worth the little room in the gate report.
KEY_REGISTERS = {
    'x86_64': 'rip rsp rbp rax rcx rdx rbx rsi rdi r8 r9 r10 r11 r12 r13 r14 r15'.split(),
    'aarch64': 'pc sp x29 x30 x0 x1 x2 x3 x4 x5 x6 x7 x8 x9 x16 x17 x19 x20'.split(),
}

Mapping = namedtuple('Mapping', 'start end perms offset path')
Place = namedtuple('Place', 'label path offset')


# --- pure parts ---------------------------------------------------------------------------------------------------------

def decode_registers(raw, machine):
    names = REGISTERS[machine]
    return dict(zip(names, struct.unpack(f'<{len(names)}Q', raw)))


def decode_siginfo(raw):
    """(si_code, fault address or None, sending pid or None). Code 128 is the kernel saying it does not know the address."""
    code, = struct.unpack_from('<i', raw, 8)
    address, = struct.unpack_from('<Q', raw, 16)
    sender, = struct.unpack_from('<i', raw, 16)
    return code, (address if 0 < code < 128 else None), (sender if code <= 0 else None)


def parse_maps(text):
    maps = []
    for line in text.splitlines():
        fields = line.split(None, 5)
        start, end = (int(part, 16) for part in fields[0].split('-'))
        maps.append(Mapping(start, end, fields[1], int(fields[2], 16), fields[5] if len(fields) > 5 else ''))
    return maps


def find_mapping(maps, address):
    return next((m for m in maps if m.start <= address < m.end), None)


def locate(maps, address):
    mapping = find_mapping(maps, address)
    if mapping is None:
        return Place('unmapped', '', address)
    offset = address - mapping.start
    if mapping.path.startswith('/'):
        # "libquery_engine-debian-openssl-3.0.x.so.node" would be masked by the gate: keep the part that names it.
        name = os.path.basename(mapping.path).split('.')[0]
        return Place(clean(name if len(name) <= 20 else name.split('-')[0][:20]), mapping.path, offset + mapping.offset)
    if 'x' in mapping.perms and mapping.path != '[vdso]':
        return Place('jit', '', offset)
    return Place(clean(mapping.path.strip('[]')) or 'anonymous', '', offset)


def is_return_address(machine, before):
    """Do the eight bytes before an address end in a call instruction?"""
    if machine == 'aarch64':
        word, = struct.unpack('<I', before[4:])
        return word & 0xFC000000 == 0x94000000 or word & 0xFFFFFC1F == 0xD63F0000  # bl, blr
    # call rel32, or call through a register or memory (FF /2) in its possible lengths
    return before[3] == 0xE8 or any(before[-n] == 0xFF and before[1 - n] >> 3 & 7 == 2 for n in (2, 3, 4, 6, 7))


def backtrace(words, maps, machine, read):
    code = [m for m in maps if 'x' in m.perms]
    frames = []
    for word in words:
        if word in frames[-1:] or not find_mapping(code, word - 8):
            continue  # recursion is shown once
        if is_return_address(machine, read(word - 8, 8)):
            frames.append(word)
        if len(frames) == FRAMES_MAX:
            break
    return frames


def elf_symbols(path, offsets):
    """{file offset: raw name of the function there}, from .symtab and .dynsym."""
    found = {}
    with open(path, 'rb') as file:
        def read(at, size):
            file.seek(at)
            return file.read(size)

        head = read(0, 64)
        if head[:6] != b'\x7fELF\x02\x01':  # 64-bit, little-endian
            return found
        phoff, shoff = struct.unpack_from('<QQ', head, 32)
        phentsize, phnum, shentsize, shnum = struct.unpack_from('<4H', head, 54)
        wanted = {}
        for n in range(phnum):
            kind, _, start, address, _, size = struct.unpack('<IIQQQQ', read(phoff + n * phentsize, 40))
            if kind == 1:  # PT_LOAD
                wanted.update({o: o - start + address for o in offsets if start <= o < start + size})
        sections = [struct.unpack('<IIQQQQII', read(shoff + n * shentsize, 48)) for n in range(shnum)]
        for _, kind, _, _, start, size, link, _ in sections:
            if kind not in (2, 11):  # SHT_SYMTAB, SHT_DYNSYM
                continue
            functions = sorted(
                (value, length, name)
                for name, info, _, section, value, length in struct.iter_unpack('<IBBHQQ', read(start, size))
                if info & 15 in (2, 10) and section and length)  # STT_FUNC, STT_GNU_IFUNC, defined here
            strings = read(sections[link][4], sections[link][5])
            for offset, address in wanted.items():
                at = bisect.bisect_right(functions, (address, float('inf'), 0)) - 1
                if at >= 0 and address < functions[at][0] + functions[at][1]:
                    name = functions[at][2]
                    found.setdefault(offset, strings[name:strings.index(b'\0', name)].decode('ascii', 'replace'))
    return found


def demangle(name):
    for library in ('libstdc++.so.6', 'libc++abi.dylib'):
        try:
            convert = getattr(ctypes.CDLL(library), '__cxa_demangle')
        except (OSError, AttributeError):
            continue
        convert.restype = ctypes.c_void_p
        convert.argtypes = [ctypes.c_char_p] + [ctypes.c_void_p] * 3
        result = convert(name.encode(), None, None, None)
        return ctypes.string_at(result).decode('utf-8', 'replace') if result else name
    return name


def short_symbol(name):
    """v8::internal::Heap::Scavenge, without result, parameters, template arguments, Rust hash or library version."""
    name = demangle(name.split('@')[0]).replace('(anonymous namespace)', 'anon')
    kept, depth = '', 0
    for char in name:
        if char in '<(':
            depth += 1
        elif char in '>)':
            depth = max(0, depth - 1)
        elif not depth:
            kept += char
    kept = re.sub(r'( const| \[clone.*|::h[0-9a-f]{16})+$', '', kept)
    return unmasked(clean(kept.split(' ')[-1]))


def clean(text):
    """Only characters that TAP, YAML quotes and the gate's masking leave alone."""
    return re.sub(r'[^A-Za-z0-9_:~.$/+-]', '_', text)


def unmasked(text):
    return re.sub(r'[A-Za-z0-9_+=-]{28}(?=[A-Za-z0-9_+=-]{4})', r'\g<0> ', text)


def shorten(text, room):
    return text if len(text) <= room else '..' + text[len(text) - room + 2:]


def hexadecimal(value):
    """Eight printable characters are text from memory, never an address, and stay out of the log."""
    is_text = all(0x20 <= byte < 0x7F for byte in value.to_bytes(8, 'little'))
    return 'text' if is_text else f'0x{value:x}'


def place_text(place):
    return f'{place.label}+0x{place.offset:x}' if place.label != 'unmapped' else f'unmapped:0x{place.offset:x}'


def cause(crash):
    address = 'none' if crash['address'] is None else hexadecimal(crash['address'])
    return f'addr={address} code={crash["code"]}' + (f' from={crash["sender"]}' if crash['sender'] else '')


def record_lines(crash, versions):
    """The full record, as TAP comments."""
    lines = [f'{crash["file"]} {crash["signal"]} thread={crash["thread"]} pid={crash["pid"]} tid={crash["tid"]} '
             f'cpu={crash["cpu"]} {cause(crash)}' + (f' in {place_text(crash["target"])}' if crash['target'] else ''),
             f'at {place_text(crash["place"])} {crash["symbol"]}']
    registers = [f'{name}={hexadecimal(value)}' for name, value in crash['registers'].items()]
    lines += [' '.join(registers[n:n + 6]) for n in range(0, len(registers), 6)]
    lines += [f'stack {n} {hexadecimal(address)} {place_text(place)} {name}'
              for n, (address, place, name) in enumerate(crash['frames'])]
    lines += [f'note {crash["note"]}'] if crash['note'] else []
    lines.append(' '.join(f'{name}={value}' for name, value in versions.items()))
    return [unmasked(f'# crash: {line}'.rstrip())[:LINE_MAX] for line in lines]


def failure_lines(number, crash, versions):
    """One TAP failure of which the gate shows all: what and where, the stack, the registers."""
    start = (f'not ok {number} - crash {shorten(crash["file"], 50)} {crash["signal"]} thread={crash["thread"]} '
             f'at {place_text(crash["place"])}')
    end = [cause(crash)] + [f'{name}={versions[name]}' for name in ('node', 'kernel', 'up') if name in versions]
    symbol = crash['symbol']

    def room():
        return LINE_MAX - len(' '.join([start, *end])) - 1

    while len(end) > 1 and room() < min(len(symbol), 40):
        end.pop()
    title = ' '.join([start, *([shorten(symbol, room())] if symbol else []), *end])[:LINE_MAX]

    frames = crash['frames']
    cells = [place_text(place) for _, place, _ in frames[:6]]

    def stack():
        return f"  error: 'stack {' | '.join(cells) or 'none found'}'"

    def replace(n, cell):
        before = cells[:]
        cells[n:n + 1] = [cell]
        if len(stack()) > LINE_MAX:
            cells[:] = before
            return False
        return True

    while len(stack()) > LINE_MAX:
        cells.pop()
    for n in range(len(cells)):  # first the places, then as many names as fit, then more places
        if frames[n][2]:
            replace(n, f'{cells[n]} {shorten(frames[n][2].replace("v8::internal::", "i::"), 36)}')
    for _, place, _ in frames[len(cells):]:
        if not replace(len(cells), place_text(place)):
            break

    registers = f"  signal: '{crash['signal']} cpu={crash['cpu']}"
    for name in crash['key_registers']:
        cell = f' {name}={hexadecimal(crash["registers"][name])}'
        registers += cell if len(registers) + len(cell) < LINE_MAX else ''
    return [title, '  ---', stack(), registers + "'", '  ...']


# --- reading a stopped process (Linux) -----------------------------------------------------------------------------------

def read_proc(*parts):
    try:
        with open('/'.join(['/proc', *map(str, parts)]), encoding='utf-8', errors='replace') as file:
            return file.read()
    except OSError:
        return ''


def status_field(pid, name):
    match = re.search(rf'^{name}:\s*(\S+)', read_proc(pid, 'status'), re.M)
    return match.group(1) if match else '0'


def process_of(tid):
    return int(status_field(tid, 'Tgid')) or tid


def test_file(pid, main):
    """The test file that this process, or its nearest parent below the test runner, was started for."""
    while pid > 1 and pid != main:
        for argument in reversed(read_proc(pid, 'cmdline').split('\0')):
            if re.search(r'\.test\.[cm]?[jt]sx?$', argument):
                return unmasked(clean(os.path.relpath(argument)))
        pid = int(status_field(pid, 'PPid'))
    return 'test-runner' if pid == main else 'unknown'


PTRACE_CONT, PTRACE_GETSIGINFO, PTRACE_GETREGSET, PTRACE_SEIZE, PTRACE_LISTEN = 7, 0x4202, 0x4204, 0x4206, 0x4208
PTRACE_EVENT_STOP = 128
FOLLOW = 0x2 | 0x4 | 0x8 | 0x10 | 0x100000  # fork, vfork, clone, exec; EXITKILL: nothing outlives this process
WAIT_ALL = 0x40000000  # __WALL: threads too
GROUP_STOPS = {signal.SIGSTOP, signal.SIGTSTP, signal.SIGTTIN, signal.SIGTTOU}
STOPPING = {signal.SIGTERM, signal.SIGINT, signal.SIGHUP}
GRACE_SECONDS = 10


class IoVec(ctypes.Structure):
    _fields_ = [('base', ctypes.c_void_p), ('size', ctypes.c_size_t)]


libc_ptrace = ctypes.CDLL(None, use_errno=True).ptrace
libc_ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
libc_ptrace.restype = ctypes.c_long


def ptrace(request, pid, address, data):
    """0, or the error number. A process killed while it was stopped (ESRCH) is nothing to act on."""
    return ctypes.get_errno() if libc_ptrace(request, pid, address, data) == -1 else 0


def blank_crash(pid, number):
    return {'file': 'unknown', 'signal': signal.Signals(number).name, 'pid': pid, 'tid': pid, 'thread': 'unknown', 'cpu': '',
            'code': 0, 'address': None, 'sender': '', 'registers': {}, 'key_registers': [], 'place': Place('unknown', '', 0),
            'target': None, 'frames': [], 'symbol': '', 'note': '', 'spot': None, 'final': False}


def inspect(tid, number, main):
    """Everything that is gone once the process is dead. The thread is stopped, about to receive the signal."""
    pid = process_of(tid)
    crash = blank_crash(pid, number)
    try:
        thread = clean(read_proc(tid, 'comm').strip())
        if tid != pid and thread == clean(read_proc(pid, 'comm').strip()):
            thread += '/not-main'  # a JavaScript worker or an unnamed pool thread
        crash.update(tid=tid, file=test_file(pid, main), thread=thread,
                     cpu=read_proc(tid, 'stat').rpartition(')')[2].split()[36],
                     # Nobody catches the signal, so this very delivery kills the process.
                     final=not int(status_field(tid, 'SigCgt'), 16) >> number - 1 & 1)
        machine = os.uname().machine
        maps = parse_maps(read_proc(tid, 'maps'))

        raw = ctypes.create_string_buffer(128)
        if ptrace(PTRACE_GETSIGINFO, tid, 0, raw):
            raise ProcessLookupError  # another thread's crash is ending the process
        code, address, sender = decode_siginfo(raw.raw)
        crash.update(code=code, address=address, target=None if address is None else locate(maps, address))
        if sender is not None:
            crash['sender'] = 'self' if sender == pid else clean(read_proc(sender, 'comm').strip()) or 'unknown'

        area = ctypes.create_string_buffer(8 * len(REGISTERS[machine]))
        vector = IoVec(ctypes.addressof(area), len(area))
        ptrace(PTRACE_GETREGSET, tid, 1, ctypes.byref(vector))
        registers = decode_registers(area.raw[:vector.size], machine)
        pc, sp = (registers[name] for name in KEY_REGISTERS[machine][:2])
        crash.update(registers=registers, key_registers=KEY_REGISTERS[machine], place=locate(maps, pc), spot=(tid, number, pc, sp))

        with open(f'/proc/{tid}/mem', 'rb', buffering=0) as memory:
            def read(at, size):
                memory.seek(at)
                return memory.read(size)

            # After a stack overflow the pointer is in the guard area below the stack: start where the stack does.
            stack = next(m for m in maps if m.end > sp and 'w' in m.perms)
            start = max(sp, stack.start) & ~7
            data = read(start, min(STACK_BYTES, stack.end - start))
            words = [word for word, in struct.iter_unpack('<Q', data[:len(data) & ~7])]
            words = [registers['x30']] + words if machine == 'aarch64' else words  # the return address of a leaf function
            crash['frames'] = [(word, locate(maps, word), '') for word in backtrace(words, maps, machine, read)]
    except Exception as error:  # a lost detail must never cost the test run
        crash['note'] = f'incomplete: {type(error).__name__}'
    return crash


def add_symbols(crash):
    """Function names. A return address belongs to the call before it, hence the one byte back."""
    spots = [(crash['place'], 0)] + [(place, 1) for _, place, _ in crash['frames']]
    names = {}
    for path in {place.path for place, _ in spots if place.path}:
        try:
            symbols = elf_symbols(path, {place.offset - back for place, back in spots if place.path == path})
            names.update({(path, offset): short_symbol(name) for offset, name in symbols.items()})
        except Exception as error:
            crash['note'] = f'no symbols for {clean(os.path.basename(path))}: {type(error).__name__}'
    crash['symbol'], *frame_names = [names.get((place.path, place.offset - back), '') for place, back in spots]
    crash['frames'] = [(address, place, name) for (address, place, _), name in zip(crash['frames'], frame_names)]


def read_versions(command):
    versions = {}
    if os.path.basename(command[0]) == 'node':
        shown = subprocess.run([command[0], '--version'], capture_output=True, text=True, timeout=10, check=False)
        versions['node'] = clean(shown.stdout.strip().lstrip('v'))
    versions['kernel'] = clean(os.uname().release.replace('-generic', ''))
    versions['up'] = f'{int(float(read_proc("uptime").split()[0]) // 86400)}d'
    versions['libc'] = clean(os.confstr('CS_GNU_LIBC_VERSION').split()[-1])
    versions['machine'] = os.uname().machine
    return versions


# --- the run -------------------------------------------------------------------------------------------------------------

class Run:
    def __init__(self, command):
        self.command = command
        self.pid = 0
        self.threads = set()  # each thread's death is reported too; the process's own comes last
        self.last = {}  # pid -> newest crash signal seen; V8 handles some of them, so only a death makes it a crash
        self.crashes = []

    def start(self):
        """Start the command, once. It waits until the tracer holds it, and runs without one if ptrace is refused."""
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, STOPPING)
        wait_end, go_end = os.pipe()
        self.pid = os.fork()
        if self.pid == 0:
            try:
                os.close(go_end)
                os.read(wait_end, 1)
                signal.signal(signal.SIGPIPE, signal.SIG_DFL)  # Python ignores these two, and exec would keep that
                signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
                signal.pthread_sigmask(signal.SIG_SETMASK, mask)
                os.execvp(self.command[0], self.command)
            except OSError as error:
                os.write(2, f'{self.command[0]}: {error.strerror}\n'.encode())
            finally:
                os._exit(127)
        os.close(wait_end)
        refused = ptrace(PTRACE_SEIZE, self.pid, 0, FOLLOW)
        if refused:
            os.write(2, f'# crash-recorder: off, ptrace refused ({os.strerror(refused)})\n'.encode())
        for number in STOPPING:
            signal.signal(number, self.stop)
        signal.signal(signal.SIGALRM, lambda *_: os.kill(self.pid, signal.SIGKILL))
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        os.close(go_end)

    def stop(self, number, _frame):
        """Asked to stop: tell the command, give it a moment. Whatever is left dies with this process (EXITKILL)."""
        os.kill(self.pid, number)
        signal.alarm(GRACE_SECONDS)

    def follow(self):
        """Handle every stop and every death until the command itself is gone. Returns its wait status."""
        while True:
            pid, status = os.waitpid(-1, WAIT_ALL)
            if os.WIFSTOPPED(status):
                number, event = os.WSTOPSIG(status), status >> 16
                if event == PTRACE_EVENT_STOP and number in GROUP_STOPS:
                    ptrace(PTRACE_LISTEN, pid, 0, 0)  # really stopped, until SIGCONT
                    continue
                if event == PTRACE_EVENT_STOP:  # also the first sign of a new process or thread
                    (self.threads.discard if process_of(pid) == pid else self.threads.add)(pid)
                if not event and number in CRASH_SIGNALS:
                    self.remember(inspect(pid, number, self.pid))
                ptrace(PTRACE_CONT, pid, 0, 0 if event else number)
                continue
            if pid in self.threads:
                self.threads.remove(pid)
                continue
            last = self.last.pop(pid, None)
            if os.WIFSIGNALED(status) and os.WTERMSIG(status) in CRASH_SIGNALS:
                name = signal.Signals(os.WTERMSIG(status)).name
                self.crashes.append(last if last and last['signal'] == name else blank_crash(pid, os.WTERMSIG(status)))
            if pid == self.pid:
                signal.alarm(0)
                for number in STOPPING:
                    signal.signal(number, signal.SIG_DFL)
                return status

    def remember(self, crash):
        last = self.last.get(crash['pid'])
        if last and (last['final'] or crash['note']):
            return
        if last and last['spot'] and last['spot'] == crash['spot']:
            # Node's handler puts the default action back and raises the signal again from the same spot. The first
            # delivery is the one that knows the address.
            last['final'] = crash['final']
            return
        self.last[crash['pid']] = crash

    def report(self, failed):
        if not self.crashes:
            return
        try:
            versions = read_versions(self.command)
        except Exception:  # better a report without them than none
            versions = {}
        lines = []
        for crash in self.crashes:
            add_symbols(crash)
            lines += record_lines(crash, versions)
        for number, crash in enumerate(self.crashes if failed else [], 9001):
            lines += failure_lines(number, crash, versions)
        os.set_blocking(1, True)  # node may have left the shared pipe non-blocking
        print('\n'.join(lines), flush=True)


def end_like(status):
    """Exit with the command's own status, or die from the same signal (128 + its number where that is not possible)."""
    if os.WIFSIGNALED(status):
        import resource
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        if os.WTERMSIG(status) != signal.SIGKILL:
            signal.signal(os.WTERMSIG(status), signal.SIG_DFL)
        os.kill(os.getpid(), os.WTERMSIG(status))
        os._exit(128 + os.WTERMSIG(status))  # still alive: the signal is blocked, or has no effect on process 1
    os._exit(os.WEXITSTATUS(status))


def main(command):
    run = Run(command)
    run.start()
    status = run.follow()
    try:
        run.report(failed=status != 0)
    except Exception as error:  # the report never changes the outcome
        os.write(2, f'# crash-recorder: report failed ({type(error).__name__})\n'.encode())
    end_like(status)


if __name__ == '__main__':
    main(sys.argv[1:])
