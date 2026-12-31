"""Tests of recorder.py (pure parts) and run.sh, on any system: python3 -B recorder_test.py. See also linux_check.py."""
import os
import re
import shutil
import struct
import subprocess
import tempfile
import unittest

import recorder
from recorder import Mapping, Place

HERE = os.path.dirname(os.path.abspath(__file__))
MAPS = recorder.parse_maps('''\
00400000-01c00000 r-xp 00000000 08:01 11 /usr/local/bin/node
0aa00000-0ab00000 rw-p 00000000 00:00 0 [heap]
30000000-30100000 r-xp 00000000 00:00 0
40000000-40100000 rw-p 00000000 00:00 0
50000000-50100000 r-xp 00020000 08:01 12 /app/node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node
60000000-60100000 r-xp 00001000 08:01 13 /a folder/a-very-long-library-name.so.1 (deleted)
70000000-70001000 r-xp 00000000 00:00 0 [vdso]
7ffd0000-7fff0000 rw-p 00000000 00:00 0 [stack]
''')
# What the gate (the log sanitiser of the release check) replaces.
MASKED = re.compile(r'[A-Za-z0-9_+=-]{32}|\?|@|://')
VERSIONS = {'node': '22.23.5', 'kernel': '6.8.0-90', 'up': '12d', 'libc': '2.39', 'machine': 'x86_64'}


def crash(**changes):
    registers = dict.fromkeys(recorder.REGISTERS['x86_64'], 0x7FFF12345678)
    return {**recorder.blank_crash(700, 11), 'file': 'test/x.test.ts', 'tid': 701, 'thread': 'node', 'cpu': '3', 'code': 1,
            'address': 0x10, 'target': Place('unmapped', '', 0x10), 'registers': registers,
            'key_registers': recorder.KEY_REGISTERS['x86_64'], 'place': Place('node', '/n', 0x123456),
            'symbol': 'v8::internal::Foo', 'frames': [(0x523456, Place('node', '/n', 0x123456), 'node::Bar'),
                                                      (0x50000010, Place('libquery_engine', '/q', 0x20010), ''),
                                                      (0x60000010, Place('libc', '/c', 0x1010), 'abort')], **changes}


class Decoding(unittest.TestCase):
    def test_x86_64_registers_by_the_kernels_struct_offsets(self):
        offsets = {'r15': 0, 'r14': 8, 'r13': 16, 'r12': 24, 'rbp': 32, 'rbx': 40, 'r11': 48, 'r10': 56, 'r9': 64, 'r8': 72,
                   'rax': 80, 'rcx': 88, 'rdx': 96, 'rsi': 104, 'rdi': 112, 'orig_rax': 120, 'rip': 128, 'cs': 136,
                   'eflags': 144, 'rsp': 152, 'ss': 160, 'fs_base': 168, 'gs_base': 176, 'ds': 184, 'es': 192, 'fs': 200, 'gs': 208}
        raw = bytearray(216)
        for name, offset in offsets.items():
            struct.pack_into('<Q', raw, offset, 0x1000 + offset)
        self.assertEqual(recorder.decode_registers(bytes(raw), 'x86_64'), {name: 0x1000 + at for name, at in offsets.items()})

    def test_aarch64_registers(self):
        registers = recorder.decode_registers(struct.pack('<34Q', *range(34)), 'aarch64')
        self.assertEqual([registers[name] for name in ('x0', 'x30', 'sp', 'pc', 'pstate')], [0, 30, 31, 32, 33])

    def test_every_key_register_exists(self):
        for machine, names in recorder.KEY_REGISTERS.items():
            self.assertLessEqual(set(names), set(recorder.REGISTERS[machine]))

    def test_siginfo(self):
        def raw(code, value):
            return struct.pack('<iiiiQ', 11, 0, code, 0, value).ljust(128, b'\0')
        self.assertEqual(recorder.decode_siginfo(raw(1, 0x10)), (1, 0x10, None))
        self.assertEqual(recorder.decode_siginfo(raw(-6, 4242)), (-6, None, 4242))
        self.assertEqual(recorder.decode_siginfo(raw(128, 0)), (128, None, None))

    def test_mappings(self):
        self.assertEqual(MAPS[5], Mapping(0x60000000, 0x60100000, 'r-xp', 0x1000, '/a folder/a-very-long-library-name.so.1 (deleted)'))
        shown = {address: recorder.place_text(recorder.locate(MAPS, address)) for address in (
            0x400010, 0xAA00020, 0x30000030, 0x40000040, 0x50000010, 0x60000010, 0x70000050, 0x7FFD0060, 0x10)}
        self.assertEqual(list(shown.values()), [
            'node+0x10', 'heap+0x20', 'jit+0x30', 'anonymous+0x40', 'libquery_engine+0x20010', 'a+0x1010', 'vdso+0x50',
            'stack+0x60', 'unmapped:0x10'])

    def test_return_addresses(self):
        def after(text):
            return bytes.fromhex(text.replace(' ', '')).rjust(8, b'\x90')
        for call in ('e8 11 22 33 44', 'ff d0', '41 ff d2', 'ff 50 08', 'ff 54 24 08', 'ff 15 11 22 33 44', 'ff 94 24 11 22 33 44'):
            self.assertTrue(recorder.is_return_address('x86_64', after(call)), call)
        for other in ('90', 'ff e0', '48 89 c7', 'c3'):
            self.assertFalse(recorder.is_return_address('x86_64', after(other)), other)
        for word, expected in ((0x94000010, True), (0xD63F0100, True), (0xD65F03C0, False), (0x14000010, False)):
            self.assertEqual(recorder.is_return_address('aarch64', bytes(4) + struct.pack('<I', word)), expected)

    def test_backtrace_keeps_calls_once_and_stops_at_twelve(self):
        def read(address, _size):
            return b'\x90\x90\x90' + (b'\xe8' if address % 2 == 0 else b'\x90') + bytes(4)
        words = [0x10, 0x400100, 0x400100, 0x40000010, 0x400000, 0x400201, 0x50000010]
        self.assertEqual(recorder.backtrace(words, MAPS, 'x86_64', read), [0x400100, 0x50000010])
        self.assertEqual(len(recorder.backtrace(range(0x400100, 0x400200, 2), MAPS, 'x86_64', read)), 12)


class Symbols(unittest.TestCase):
    def elf(self, content=None):
        """A small ELF file: code at offset 0x1000 is address 0x401000; one table of each kind."""
        names = b'\0_ZN2v88internal3FooEv\0data\0exported\0outside\0'

        def symbol(name, kind, section, value, size):
            return struct.pack('<IBBHQQ', names.index(name) if name else 0, 0x10 | kind, 0, section, value, size)
        symtab = symbol(b'', 0, 0, 0, 0) + symbol(b'_ZN', 2, 1, 0x401100, 0x40) + symbol(b'data', 1, 1, 0x401200, 0x40)
        dynsym = symbol(b'exported', 2, 1, 0x401200, 0x10) + symbol(b'outside', 2, 0, 0x401300, 0x10)
        body = names + symtab + dynsym
        sections = [(0, 0, 0, 0, 0, 0, 0, 0, 0, 0), (0, 3, 0, 0, 0x2000, len(names), 0, 0, 0, 0),
                    (0, 2, 0, 0, 0x2000 + len(names), len(symtab), 1, 0, 0, 24),
                    (0, 11, 0, 0, 0x2000 + len(names) + len(symtab), len(dynsym), 1, 0, 0, 24)]
        head = b'\x7fELF\x02\x01'.ljust(16, b'\0') + struct.pack('<HHIQQQIHHHHHH', 2, 62, 1, 0, 64, 0x3000, 0, 64, 56, 2, 64, 4, 0)
        head += struct.pack('<IIQQQQQQ', 6, 4, 64, 64, 64, 112, 112, 8) + struct.pack('<IIQQQQQQ', 1, 5, 0x1000, 0x401000, 0x401000, 0x500, 0x500, 1)
        data = (head.ljust(0x2000, b'\0') + body).ljust(0x3000, b'\0') + b''.join(struct.pack('<IIQQQQIIQQ', *s) for s in sections)
        file = tempfile.NamedTemporaryFile(delete=False)
        self.addCleanup(os.unlink, file.name)
        with file:
            file.write(data if content is None else content)
        return file.name

    def test_elf_lookup(self):
        found = recorder.elf_symbols(self.elf(), [0x1100, 0x113F, 0x1140, 0x1204, 0x1210, 0x1050, 0x1300, 0x9999])
        self.assertEqual(found, {0x1100: '_ZN2v88internal3FooEv', 0x113F: '_ZN2v88internal3FooEv', 0x1204: 'exported'})
        self.assertEqual(recorder.elf_symbols(self.elf(b'#!/bin/sh\n'), [0x10]), {})

    def test_names_are_added_to_place_and_frames(self):
        path = self.elf()
        found = crash(place=Place('x', path, 0x1100), frames=[(1, Place('x', path, 0x1140), ''), (2, Place('x', path, 0x1100), ''),
                                                              (3, Place('jit', '', 5), '')])
        recorder.add_symbols(found)
        self.assertEqual((found['symbol'], [name for _, _, name in found['frames']]), ('v8::internal::Foo', ['v8::internal::Foo', '', '']))
        gone = crash(place=Place('x', '/no/such/file', 1), frames=[])
        recorder.add_symbols(gone)
        self.assertEqual((gone['symbol'], gone['note']), ('', 'no symbols for file: FileNotFoundError'))

    def test_short_names(self):
        for raw, short in {
                '_ZNK2v88internal12_GLOBAL__N_15VisitINS0_4HeapEEEbPT_i': 'v8::internal::anon::Visit',
                '_ZN2v88internal4HeapptEv': 'v8::internal::Heap::operator-',
                '_ZN12query_engine4core17h0123456789abcdefE': 'query_engine::core',
                'memcpy@@GLIBC_2.17': 'memcpy',
                '_Z': '_Z',
                'Builtins_InterpreterEntryTrampoline': 'Builtins_InterpreterEntryTra mpoline'}.items():
            self.assertEqual(recorder.short_symbol(raw), short)

    def test_without_a_demangler_the_raw_name_stays(self):
        load = recorder.ctypes.CDLL
        self.addCleanup(setattr, recorder.ctypes, 'CDLL', load)

        def missing(_name):
            raise OSError
        recorder.ctypes.CDLL = missing
        self.assertEqual(recorder.demangle('_ZN1a1bEv'), '_ZN1a1bEv')


class Output(unittest.TestCase):
    def test_failure_lines(self):
        self.assertEqual(recorder.failure_lines(9001, crash(), VERSIONS), [
            'not ok 9001 - crash test/x.test.ts SIGSEGV thread=node at node+0x123456 v8::internal::Foo addr=0x10 code=1 '
            'node=22.23.5 kernel=6.8.0-90 up=12d',
            '  ---',
            "  error: 'stack node+0x123456 node::Bar | libquery_engine+0x20010 | libc+0x1010 abort'",
            "  signal: 'SIGSEGV cpu=3 rip=0x7fff12345678 rsp=0x7fff12345678 rbp=0x7fff12345678 rax=0x7fff12345678 "
            "rcx=0x7fff12345678 rdx=0x7fff12345678 rbx=0x7fff12345678 rsi=0x7fff12345678 rdi=0x7fff12345678'",
            '  ...'])

    def test_long_and_odd_values_stay_inside_the_gates_limits(self):
        frame = (1, Place('libquery_engine', '/q', 0x12345678), 'v8::internal::' + 'Long' * 20)
        big = crash(file='test/' + recorder.unmasked('a-file-name-' * 5) + '.test.ts', thread='tokio-runtime-w', address=2 ** 64 - 1,
                    sender='somebody', place=frame[1], symbol=recorder.unmasked('Symbol' * 30), frames=[frame] * 12)
        lines = recorder.failure_lines(9001, big, VERSIONS)
        for line in lines + recorder.record_lines(big, VERSIONS):
            self.assertLessEqual(len(line), 200)
            self.assertNotRegex(line, MASKED)
        self.assertIn(' at libquery_engine+0x12345678 ..', lines[0])
        self.assertIn(' addr=0xffffffffffffffff code=1 from=somebody', lines[0])
        self.assertGreaterEqual(lines[2].count('libquery_engine+0x12345678'), 5)
        wide = (1, Place('l' * 20, '/l', 0x123456789), 'name')
        self.assertEqual(recorder.failure_lines(1, crash(frames=[wide] * 12), VERSIONS)[2].count('l' * 20), 5)

    def test_many_short_frames_and_none(self):
        short = (1, Place('libc', '/c', 0x10), '')
        self.assertEqual(recorder.failure_lines(1, crash(frames=[short] * 12), VERSIONS)[2], f"  error: 'stack {' | '.join(['libc+0x10'] * 12)}'")
        self.assertEqual(recorder.failure_lines(1, crash(frames=[], symbol=''), {})[:3:2], [
            'not ok 1 - crash test/x.test.ts SIGSEGV thread=node at node+0x123456 addr=0x10 code=1', "  error: 'stack none found'"])

    def test_full_record(self):
        lines = recorder.record_lines(crash(note='incomplete: OSError'), VERSIONS)
        self.assertEqual(lines[:2], [
            '# crash: test/x.test.ts SIGSEGV thread=node pid=700 tid=701 cpu=3 addr=0x10 code=1 in unmapped:0x10',
            '# crash: at node+0x123456 v8::internal::Foo'])
        self.assertEqual(' '.join(lines).count('=0x7fff12345678'), 27)
        self.assertEqual(lines[7:], [
            '# crash: stack 0 0x523456 node+0x123456 node::Bar', '# crash: stack 1 0x50000010 libquery_engine+0x20010',
            '# crash: stack 2 0x60000010 libc+0x1010 abort', '# crash: note incomplete: OSError',
            '# crash: node=22.23.5 kernel=6.8.0-90 up=12d libc=2.39 machine=x86_64'])
        self.assertEqual(recorder.record_lines(recorder.blank_crash(7, 11), {})[0],
                         '# crash: unknown SIGSEGV thread=unknown pid=7 tid=7 cpu= addr=none code=0')

    def test_text_in_a_register_is_not_printed(self):
        self.assertEqual(recorder.hexadecimal(int.from_bytes(b'password', 'little')), 'text')
        self.assertEqual(recorder.hexadecimal(0x7FFF12345678), '0x7fff12345678')

    def test_masking_rule(self):
        for length in (31, 32, 59, 60, 100):
            text = recorder.unmasked('x' * length)
            self.assertEqual((text.replace(' ', ''), bool(MASKED.search(text)), ' ' in text), ('x' * length, False, length > 31))
        self.assertEqual(recorder.clean("a b@c?d'e#f"), 'a_b_c_d_e_f')


class Bookkeeping(unittest.TestCase):
    def remembered(self, *crashes):
        run = recorder.Run(['node'])
        for one in crashes:
            run.remember(one)
        return run.last[700]

    def test_the_first_delivery_wins_when_the_handler_raises_the_signal_again(self):
        fault, again = crash(spot=(701, 11, 1, 2)), crash(spot=(701, 11, 1, 2), code=-6, address=None, final=True)
        self.assertIs(self.remembered(fault, again), fault)
        self.assertTrue(fault['final'])
        self.assertIs(self.remembered(fault, crash(spot=(702, 11, 3, 4))), fault)  # the process is already dying

    def test_a_handled_signal_gives_way_to_a_later_one_but_not_to_an_incomplete_one(self):
        handled, later = crash(spot=(701, 11, 1, 2)), crash(spot=(701, 11, 5, 2))
        self.assertIs(self.remembered(handled, later), later)
        self.assertIs(self.remembered(handled, crash(note='incomplete: ProcessLookupError')), handled)

    def test_a_process_that_is_gone_gives_an_incomplete_record(self):
        found = recorder.inspect(2 ** 31 - 1, 11, 1)
        self.assertEqual((found['signal'], found['file'], found['note']), ('SIGSEGV', 'unknown', 'incomplete: IndexError'))

    def test_a_report_without_versions_is_still_a_report(self):
        script = (f'import sys; sys.path.insert(0, {HERE!r}); import recorder; r = recorder.Run(["/no/such/node"]); '
                  'r.crashes = [recorder.blank_crash(7, 11)]; r.report(True)')
        result = subprocess.run(['python3', '-B', '-c', script], capture_output=True, text=True, check=True)
        self.assertIn('not ok 9001 - crash unknown SIGSEGV thread=unknown at unknown+0x0 addr=none code=0\n', result.stdout)

    def test_a_broken_report_leaves_the_outcome_alone(self):
        script = (f'import sys; sys.path.insert(0, {HERE!r}); import recorder; r = recorder.Run; r.start = lambda s: None; '
                  'r.follow = lambda s: int(sys.argv[1]); r.report = lambda s, failed: 1 / 0; recorder.main([])')
        for status, code in ((0, 0), (3 << 8, 3), (15, -15), (9, -9)):
            result = subprocess.run(['python3', '-B', '-c', script, str(status)], capture_output=True, text=True, check=False)
            self.assertEqual((result.returncode, result.stderr), (code, '# crash-recorder: report failed (ZeroDivisionError)\n'))

    def test_a_signal_the_recorder_cannot_die_from_still_ends_in_a_failure(self):
        # Blocked here; the same holds for process 1 of a container, where the default action of a signal is to do nothing.
        script = (f'import signal, sys; sys.path.insert(0, {HERE!r}); import recorder; status = int(sys.argv[1]); '
                  'signal.pthread_sigmask(signal.SIG_BLOCK, [status]); recorder.end_like(status)')
        for status in (6, 11, 15):
            result = subprocess.run(['python3', '-B', '-c', script, str(status)], capture_output=True, text=True, check=False)
            self.assertEqual((result.returncode, result.stderr), (128 + status, ''))


class Launcher(unittest.TestCase):
    def launch(self, system, python):
        """Run run.sh with a stand-in uname and python3; the command and the stand-in python3 report how they were called."""
        folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, folder)
        programs = {'uname': f'echo {system}', 'command': 'echo "command: $*"; exit 7'}
        if python is not None:
            programs['python3'] = f'case "$*" in *"import ctypes"*) exit {python};; esac; echo "python3: $*"; exit 9'
        for name, body in programs.items():
            with open(f'{folder}/{name}', 'w', encoding='ascii') as file:
                file.write(f'#!/bin/sh\n{body}\n')
            os.chmod(f'{folder}/{name}', 0o755)
        os.symlink(shutil.which('dirname'), f'{folder}/dirname')
        result = subprocess.run(['/bin/sh', f'{HERE}/run.sh', 'command', '--test', 'a b.test.ts'], env={'PATH': folder},
                                capture_output=True, text=True, check=False)
        return result.returncode, result.stdout, result.stderr

    def test_linux_with_python_starts_the_recorder(self):
        self.assertEqual(self.launch('Linux', 0), (9, f'python3: -I -B {HERE}/recorder.py command --test a b.test.ts\n', ''))

    def test_anything_else_runs_the_command_once(self):
        plain = 'command: --test a b.test.ts\n'
        self.assertEqual(self.launch('Darwin', 0), (7, plain, ''))
        for python in (None, 1):
            self.assertEqual(self.launch('Linux', python), (7, plain, '# crash-recorder: off, no usable python3\n'))


if __name__ == '__main__':
    unittest.main()
