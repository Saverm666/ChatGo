"""Local-only diagnostic writer for this workspace. Never accepts a target root over HTTP."""
import argparse
from dataclasses import dataclass, field
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
from threading import RLock
import time
from urllib.parse import unquote, urlsplit
import urllib.request
import urllib.error

ROOT = Path(__file__).resolve().parents[1]
PORT = 18765
CHUNK_LIMIT = 1024 * 1024
ORIGIN = re.compile(r'^chrome-extension://[a-p]{32}$')


@dataclass
class FileState:
    temporary: Path
    destination: Path
    hashes: list = field(default_factory=list)
    size: int = 0
    closed: bool = False


@dataclass
class ExportState:
    id: str
    token: str
    origin: str
    directory: Path
    touched: float = field(default_factory=time.monotonic)
    files: dict = field(default_factory=dict)
    closed: bool = False


class Receiver(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, root, port=PORT):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.exports = {}
        self.lock = RLock()
        super().__init__(('127.0.0.1', port), Handler)


def valid_path(directory, name):
    parts = name.split('/')
    if any(not part or part in ('.', '..') or '\\' in part or ':' in part or '\x00' in part for part in parts):
        raise ValueError('Invalid diagnostic file path')
    path = directory.joinpath(*parts)
    for candidate in [path, *path.parents]:
        if candidate == directory:
            break
        if candidate.is_symlink():
            raise ValueError('Symlink targets are not allowed')
    if not path.resolve().is_relative_to(directory.resolve()):
        raise ValueError('Path is outside the diagnostic export')
    return path


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def setup(self):
        super().setup()
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def log_message(self, *_args):
        # Request/response bodies and credentials must not enter service logs.
        pass

    def response(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        origin = self.headers.get('Origin')
        if origin and ORIGIN.fullmatch(origin):
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-ChatGo-Diagnostics, X-Chunk-Index')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        if status >= 400:
            self.send_header('Connection', 'close')
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def allowed(self, preflight=False):
        host = self.headers.get('Host', '')
        origin = self.headers.get('Origin', '')
        if host not in (f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'):
            self.response(403, {'error': 'Invalid receiver host'})
            return False
        if origin and not ORIGIN.fullmatch(origin):
            self.response(403, {'error': 'Only extension origins may use this receiver'})
            return False
        if not preflight and self.headers.get('X-ChatGo-Diagnostics') != '1':
            self.response(403, {'error': 'Missing diagnostic protocol header'})
            return False
        return True

    def body(self, limit=CHUNK_LIMIT):
        length = int(self.headers.get('Content-Length', '-1'))
        if length < 0 or length > limit:
            raise ValueError('Invalid diagnostic chunk size')
        self.connection.settimeout(15)
        data = self.rfile.read(length)
        if len(data) != length:
            raise ValueError('Incomplete diagnostic chunk')
        return data

    def export(self, export_id):
        state = self.server.exports.get(export_id)
        if not state or time.monotonic() - state.touched > 1800:
            raise PermissionError('Export has expired; save again to create a new export')
        if not secrets.compare_digest(self.headers.get('Authorization', ''), f'Bearer {state.token}') or self.headers.get('Origin', '') != state.origin:
            raise PermissionError('Invalid local export token')
        state.touched = time.monotonic()
        return state

    def do_OPTIONS(self):
        if self.allowed(preflight=True):
            self.response(200, {'ok': True})

    def do_GET(self):
        if not self.allowed():
            return
        if self.path == '/health':
            self.response(200, {'service': 'chatgo-diagnostic-receiver', 'protocol': 1, 'root': str(self.server.root)})
        else:
            self.response(404, {'error': 'Unknown endpoint'})

    def do_POST(self):
        self.mutate('POST')

    def do_PUT(self):
        self.mutate('PUT')

    def mutate(self, method):
        if not self.allowed():
            return
        try:
            body = self.body()
            path = urlsplit(self.path).path
            with self.server.lock:
                if method == 'POST' and path == '/exports':
                    name = json.loads(body)['name']
                    if not re.fullmatch(r'chatgo-diagnostics-[A-Za-z0-9-]{1,160}', name):
                        raise ValueError('Invalid export directory name')
                    origin = self.headers.get('Origin', '')
                    now = time.monotonic()
                    self.server.exports = {key: value for key, value in self.server.exports.items() if now - value.touched <= 1800}
                    existing = next((value for value in self.server.exports.values() if value.directory.name == name and value.origin == origin), None)
                    if existing:
                        self.response(200, {'id': existing.id, 'token': existing.token, 'path': str(existing.directory)})
                        return
                    directory = self.server.root / name
                    directory.mkdir(mode=0o700)
                    state = ExportState(secrets.token_hex(16), secrets.token_urlsafe(32), origin, directory)
                    self.server.exports[state.id] = state
                    self.response(201, {'id': state.id, 'token': state.token, 'path': str(directory)})
                    return
                match = re.fullmatch(r'/exports/([a-f0-9]{32})/(.+)', path)
                if not match:
                    self.response(404, {'error': 'Unknown export endpoint'})
                    return
                state = self.export(match[1])
                tail = match[2]
                if method == 'POST' and tail == 'complete':
                    if any(not file.closed for file in state.files.values()):
                        raise ValueError('Some diagnostic files are incomplete')
                    if not (state.directory / 'manifest.json').is_file():
                        raise ValueError('Diagnostic manifest is missing')
                    state.closed = True
                    self.response(200, {'ok': True, 'path': str(state.directory)})
                    return
                if not tail.startswith('files/'):
                    raise ValueError('Unknown file operation')
                encoded = tail[6:]
                operation = 'chunk'
                if method == 'POST':
                    if encoded.endswith('/complete'):
                        encoded, operation = encoded[:-9], 'complete'
                    elif encoded.endswith('/abort'):
                        encoded, operation = encoded[:-6], 'abort'
                    else:
                        raise ValueError('Unknown file operation')
                name = unquote(encoded)
                destination = valid_path(state.directory, name)
                file = state.files.get(name)
                if operation == 'abort':
                    if file and not file.closed:
                        file.temporary.unlink(missing_ok=True)
                        del state.files[name]
                    self.response(200, {'ok': True})
                    return
                if operation == 'complete':
                    expected = json.loads(body)
                    if not file or len(file.hashes) != expected['chunks'] or file.size != expected['bytes']:
                        raise ValueError('Diagnostic file chunk/byte count mismatch')
                    if not file.closed:
                        file.temporary.replace(file.destination)
                        file.closed = True
                    self.response(200, {'ok': True, 'bytes': file.size})
                    return
                index = int(self.headers.get('X-Chunk-Index', '-1'))
                digest = hashlib.sha256(body).hexdigest()
                if file and 0 <= index < len(file.hashes):
                    if not secrets.compare_digest(file.hashes[index], digest):
                        raise ValueError('Retried chunk differs from the original')
                    self.response(200, {'ok': True, 'duplicate': True})
                    return
                if state.closed or (file and file.closed) or index != (len(file.hashes) if file else 0):
                    raise ValueError('Diagnostic chunks are out of order')
                if not file:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    temporary = destination.with_name(f'.{destination.name}-{secrets.token_hex(8)}.part')
                    file = FileState(temporary, destination)
                    state.files[name] = file
                with file.temporary.open('ab') as output:
                    output.write(body)
                file.hashes.append(digest)
                file.size += len(body)
                self.response(200, {'ok': True, 'chunks': len(file.hashes), 'bytes': file.size})
        except PermissionError as error:
            self.response(403, {'error': str(error)})
        except (ValueError, KeyError, TypeError, FileExistsError) as error:
            self.response(400, {'error': str(error)})
        except OSError as error:
            self.response(500, {'error': str(error)})


def install():
    executable = shutil.which('python3') or sys.executable
    service = Path.home() / '.config/systemd/user/chatgo-diagnostic-receiver.service'
    service.parent.mkdir(parents=True, exist_ok=True)
    service.write_text('[Unit]\nDescription=ChatGo workspace diagnostic receiver\n\n[Service]\n'
                       f'ExecStart="{executable}" "{Path(__file__).resolve()}"\n'
                       f'WorkingDirectory={ROOT}\nRestart=on-failure\nRestartSec=2\nUMask=0077\n'
                       '\n[Install]\nWantedBy=default.target\n')
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', '--user', 'enable', '--now', service.name], check=True)
    subprocess.run(['systemctl', '--user', 'restart', service.name], check=True)
    request = urllib.request.Request(f'http://127.0.0.1:{PORT}/health', headers={'X-ChatGo-Diagnostics': '1'})
    for _ in range(30):
        try:
            with urllib.request.urlopen(request, timeout=1) as response:
                health = json.load(response)
            if health['service'] != 'chatgo-diagnostic-receiver' or Path(health['root']) != ROOT / 'artifacts/diagnostics':
                raise RuntimeError('Local port is occupied by another workspace receiver')
            print('ChatGo diagnostics now save directly to ' + health['root'])
            return
        except (OSError, urllib.error.URLError):
            time.sleep(.1)
    raise RuntimeError('The local diagnostic receiver did not start')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--install', action='store_true', help='Enable the workspace receiver as a user service')
    parser.add_argument('--root', type=Path, default=ROOT / 'artifacts/diagnostics')
    parser.add_argument('--port', type=int, default=PORT)
    args = parser.parse_args()
    if args.install:
        install()
    else:
        with Receiver(args.root, args.port) as server:
            server.serve_forever()
