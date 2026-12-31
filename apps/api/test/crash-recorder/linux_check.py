"""The recorder against a real kernel: python3 -B linux_check.py [-v], on Linux with node on the PATH, not under a debugger.

Not part of `pnpm check`: it needs Linux, and in the staging gate the tests already run under the recorder (one tracer per
process). recorder_test.py covers the pure parts everywhere. Run this after a change to recorder.py or run.sh.
"""
import ctypes
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

import recorder

HERE = os.path.dirname(os.path.abspath(__file__))
PLAIN = ['node', '--test', '--test-concurrency=1']
WATCHED = ['sh', f'{HERE}/run.sh', *PLAIN]

# getppid in libc, rewritten in memory to read from address 0x10.
BAD_READ = {'aarch64': '01 02 80 d2 20 00 40 f9', 'x86_64': '48 8b 04 25 10 00 00 00'}[os.uname().machine].split()
GETPPID = recorder.locate(recorder.parse_maps(recorder.read_proc('self', 'maps')),
                          ctypes.cast(ctypes.CDLL(None).getppid, ctypes.c_void_p).value).offset
BREAK_GETPPID = f'''
import fs from 'node:fs';
const [start, , offset] = fs.readFileSync('/proc/self/maps', 'utf8').split('\\n').find((l) => /r-xp.*libc\\.so/.test(l)).split(/[- ]/);
const at = parseInt(start, 16) - parseInt(fs.readFileSync('/proc/self/maps', 'utf8').split('\\n').find((l) => /r-xp.*libc\\.so/.test(l)).split(' ')[2], 16) + {GETPPID};
const memory = fs.openSync('/proc/self/mem', 'r+');
fs.writeSync(memory, Buffer.from({[int(b, 16) for b in BAD_READ]}), 0, 8, at);
'''
# (module (memory 1) (func (export "f") (result i32) (i32.load (i32.const 0x7ffffff0))))
TRAP = '''
const bytes = Buffer.from('0061736d010000000105016000017f030201000503010001070501016600000a0d010b0041f0ffffff072802000b', 'hex');
const { f } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
let trapped = 0;
for (let i = 0; i < 50; i++) try { f(); } catch (e) { if (e instanceof WebAssembly.RuntimeError) trapped++; }
if (trapped !== 50) throw new Error('no trap');
'''
FILES = {
    'pass': "test('adds', () => {}); test('waits', () => new Promise((r) => setTimeout(r, 20)));",
    'wrong': "test('is wrong', () => { throw new Error('expected'); });",
    'read': f"{BREAK_GETPPID} test('reads 0x10', () => process.ppid);",
    'worker': f'''{BREAK_GETPPID}
import {{ Worker }} from 'node:worker_threads';
test('a worker reads 0x10', () => new Promise(() => new Worker('process.ppid', {{ eval: true }})));''',
    'self': "test('kills itself', () => { process.kill(process.pid, 'SIGSEGV'); return new Promise((r) => setTimeout(r, 5000)); });",
    'abort': "test('aborts', () => process.abort());",
    'trap': f"{TRAP} test('caught', () => {{}});",
    'trapthenread': f"{BREAK_GETPPID} {TRAP} test('reads 0x10 after traps', () => process.ppid);",
    'python': '''
import { spawnSync } from 'node:child_process';
test('a child crashes', () => {
  const r = spawnSync('python3', ['-c', 'import ctypes; ctypes.string_at(0x1234)', 'postgresql://u:hunter2@h/db'], { env: { ...process.env, SECRET: 'hunter2' } });
  if (r.signal) throw new Error(r.signal);
});''',
    'expected': '''
import { spawnSync } from 'node:child_process';
test('a child is meant to crash', () => { if (spawnSync('sh', ['-c', 'kill -ABRT $$']).signal !== 'SIGABRT') throw new Error('no crash'); });''',
    'overflow': '''
import { spawnSync } from 'node:child_process';
test('the stack runs out', () => {
  const r = spawnSync(process.execPath, ['--stack-size=60000', '-e', 'function f() { f(); } f();']);
  if (r.signal) throw new Error(r.signal);
});''',
    'busy': '''
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
test('workers', () => Promise.all(Array.from({ length: 20 }, () => new Promise((r) => new Worker('1', { eval: true }).on('exit', r)))));
test('many children', () => { for (let i = 0; i < 300; i++) if (spawnSync('true').status !== 0) throw new Error('child'); });
test('stop and continue', async () => {
  let ticks = 0;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const child = spawn('sh', ['-c', 'while :; do echo x; sleep 0.02; done']);
  child.stdout.on('data', () => ticks++);
  await wait(300);
  child.kill('SIGSTOP');
  await wait(200);
  const stopped = ticks;
  await wait(400);
  if (stopped === 0 || ticks !== stopped) throw new Error(`stopped at ${stopped}, then ${ticks}`);
  child.kill('SIGCONT');
  await wait(300);
  if (ticks === stopped) throw new Error('did not go on');
  child.kill();
  await new Promise((r) => child.on('close', r));
});''',
    'hang': '''
import { spawn } from 'node:child_process';
process.on('SIGTERM', () => {});
spawn('sh', ['-c', 'trap "" TERM HUP INT; while :; do sleep 0.1; done', process.env.MARK], { detached: true, stdio: 'ignore' }).unref();
test('hangs', () => new Promise(() => setInterval(() => {}, 1000)));''',
}


def without_times(text):
    return re.sub(r'(duration_ms:?) [\d.]+', r'\1 N', text)


@unittest.skipUnless(recorder.status_field('self', 'TracerPid') == '0', 'already traced')
class LinuxCheck(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        self.folder = tempfile.mkdtemp(prefix='crash-recorder-')
        self.addCleanup(shutil.rmtree, self.folder)
        os.mkdir(f'{self.folder}/test')
        for name, body in FILES.items():
            with open(f'{self.folder}/test/{name}.test.mjs', 'w', encoding='ascii') as file:
                file.write("import test from 'node:test';\n" + body)

    def run_tests(self, command, *names, **options):
        files = [f'test/{name}.test.mjs' for name in names]
        return subprocess.run([*command, *files], cwd=self.folder, capture_output=True, text=True, timeout=120, check=False, **options)

    def crash(self, name):
        result = self.run_tests(WATCHED, name)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        print('\n' + result.stdout[result.stdout.index('# duration_ms'):], file=sys.stderr)
        self.assertEqual(len(re.findall('^not ok 9', result.stdout, re.M)), 1)
        self.assertNotIn('hunter2', result.stdout)
        for line in result.stdout.splitlines():
            if line.startswith('# crash:'):
                self.assertLessEqual(len(line), 200)
        return result.stdout

    def test_a_clean_run_is_the_same(self):
        plain, watched = (self.run_tests(command, 'pass', 'trap') for command in (PLAIN, WATCHED))
        self.assertEqual((plain.returncode, without_times(plain.stdout), plain.stderr),
                         (watched.returncode, without_times(watched.stdout), watched.stderr))
        self.assertEqual(watched.returncode, 0)

    def test_a_a_passing_run_stays_a_pass_when_a_child_crashed(self):
        result = self.run_tests(WATCHED, 'expected')
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        self.assertIn('# crash: test/expected.test.mjs SIGABRT thread=sh ', result.stdout)
        self.assertNotIn('not ok', result.stdout)

    def test_b_failure_keeps_its_exit_code_and_output(self):
        plain, watched = (self.run_tests(command, 'wrong', 'pass') for command in (PLAIN, WATCHED))
        self.assertEqual((1, without_times(plain.stdout)), (watched.returncode, without_times(watched.stdout)))
        for script in ('exit 7', 'kill -TERM $$', 'kill -SEGV $$'):
            codes = [subprocess.run([*start, 'sh', '-c', script], capture_output=True, check=False).returncode
                     for start in ([], ['sh', f'{HERE}/run.sh'])]
            self.assertEqual(codes[0], codes[1], script)
        self.assertEqual(subprocess.run(['sh', f'{HERE}/run.sh', 'no-such-command'], capture_output=True, check=False).returncode, 127)

    def test_c_invalid_read(self):
        self.assertRegex(self.crash('read'), r'not ok 9001 - crash test/read\.test\.mjs SIGSEGV thread=node at libc\+0x\w+ getppid addr=0x10 code=1 ')

    def test_c_invalid_read_in_a_worker(self):
        self.assertRegex(self.crash('worker'), r'not ok 9001 - crash test/worker\.test\.mjs SIGSEGV thread=node/not-main at libc\+0x\w+ getppid addr=0x10 code=1 ')

    def test_c_invalid_read_after_handled_traps(self):
        self.assertRegex(self.crash('trapthenread'), r'not ok 9001 - crash test/trapthenread\.test\.mjs SIGSEGV thread=node at libc\+0x\w+ getppid addr=0x10 code=1 ')

    def test_c_invalid_read_in_a_child_of_the_test(self):
        self.assertRegex(self.crash('python'), r'not ok 9001 - crash test/python\.test\.mjs SIGSEGV thread=python3 at libc\+0x\w+ .*addr=0x1234 code=1 ')

    def test_c_stack_overflow(self):
        self.assertRegex(self.crash('overflow'), r"crash test/overflow\.test\.mjs SIGSEGV thread=node at \S+\+0x.* addr=0x\w+ code=[12] .*\n  ---\n  error: 'stack \w+\+0x")

    def test_c_signal_sent_by_itself(self):
        self.assertRegex(self.crash('self'), r'not ok 9001 - crash test/self\.test\.mjs SIGSEGV thread=node at libc\+0x\w+ kill addr=none code=0 from=self ')

    def test_c_abort(self):
        self.assertRegex(self.crash('abort'), r'not ok 9001 - crash test/abort\.test\.mjs SIGABRT thread=node at libc\+0x\w+ .*code=-6 from=self ')

    def test_d_handled_traps_are_seen_but_not_reported(self):
        seen = 'import recorder, sys; r = recorder.Run(sys.argv[1:]); r.start(); r.remember = lambda c: print("seen", c["signal"]); r.follow(); print(r.crashes)'
        result = self.run_tests([sys.executable, '-B', '-c', seen, 'node'], 'trap', env={**os.environ, 'PYTHONPATH': HERE})
        self.assertEqual(result.stdout.count('seen SIGSEGV'), 50, result.stderr)
        self.assertIn('[]', result.stdout)
        self.assertNotIn('crash', self.run_tests(WATCHED, 'trap').stdout)

    def test_e_threads_children_and_stops(self):
        result = self.run_tests(WATCHED, 'busy')
        self.assertEqual((result.returncode, result.stderr), (0, ''), result.stdout)

    def test_f_nothing_is_left_behind(self):
        for number, start in ((signal.SIGTERM, []), (signal.SIGKILL, []), (None, ['timeout', '3']), (None, ['timeout', '-s', 'KILL', '3'])):
            mark = f'mark-{os.getpid()}-{time.time()}'
            process = subprocess.Popen([*start, *WATCHED, 'test/hang.test.mjs'], cwd=self.folder, env={**os.environ, 'MARK': mark},
                                       stdout=subprocess.PIPE, text=True)
            time.sleep(2)
            self.assertEqual(self.alive(mark), {'node', 'sh'} | ({'python3'} | set(start[:1])), 'before')
            if number:
                process.send_signal(number)
            process.communicate(timeout=30)
            time.sleep(0.2)
            self.assertEqual(self.alive(mark), set(), 'after')
            self.assertNotEqual(process.returncode, 0)

    @staticmethod
    def alive(mark):
        found = set()
        for pid in filter(str.isdigit, os.listdir('/proc')):
            if f'MARK={mark}' in recorder.read_proc(pid, 'environ') and recorder.status_field(pid, 'State') != 'Z':
                found.add(recorder.read_proc(pid, 'comm').strip())
        return found - {'sleep'}

    def test_g_without_python_or_ptrace_the_tests_run_once(self):
        plain = self.run_tests(PLAIN, 'pass', 'self')
        folder = f'{self.folder}/bin'
        os.mkdir(folder)
        for name in ('node', 'sh', 'uname', 'dirname'):
            os.symlink(shutil.which(name), f'{folder}/{name}')
        refuse = f'''
import ctypes, os, struct, sys
# seccomp: ptrace returns EPERM, everything else is allowed
rules = [(0x20, 0, 0, 0), (0x15, 0, 1, {117 if os.uname().machine == 'aarch64' else 101}), (6, 0, 0, 0x50001), (6, 0, 0, 0x7fff0000)]
code = ctypes.create_string_buffer(b''.join(struct.pack('<HBBI', *rule) for rule in rules))
program = ctypes.create_string_buffer(struct.pack('<HxxxxxxQ', len(rules), ctypes.addressof(code)))
libc = ctypes.CDLL(None)
assert libc.prctl(38, 1, 0, 0, 0) == 0 and libc.prctl(22, 2, program, 0, 0) == 0
os.execvp(sys.argv[1], sys.argv[1:])'''
        for command, environment, note in (
                (WATCHED, {**os.environ, 'PATH': folder}, '# crash-recorder: off, no usable python3\n'),
                ([sys.executable, '-c', refuse, *WATCHED], None, '# crash-recorder: off, ptrace refused (Operation not permitted)\n'),
                (['sh', f'{HERE}/run.sh', *WATCHED], None, '# crash-recorder: off, ptrace refused (Operation not permitted)\n')):
            result = self.run_tests(command, 'pass', 'self', env=environment)
            self.assertEqual((result.returncode, result.stderr), (plain.returncode, note))
            own, _, extra = without_times(result.stdout).partition('# crash:')
            self.assertEqual(own, without_times(plain.stdout))
            self.assertEqual(bool(extra), command[0] == 'sh' and command.count('sh') == 2)  # only the outer recorder saw it


if __name__ == '__main__':
    unittest.main()
