#!/bin/sh
# Run the test command given as arguments, once. On Linux with python3 the crash recorder (recorder.py) watches it; anywhere
# else, macOS included, it runs exactly as given.
if [ "$(uname -s)" = Linux ]; then
	if python3 -I -c 'import ctypes' 2>/dev/null; then
		exec python3 -I -B "$(dirname "$0")/recorder.py" "$@"
	fi
	echo '# crash-recorder: off, no usable python3' >&2
fi
exec "$@"
