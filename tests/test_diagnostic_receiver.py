"""The local receiver may only append complete exports under its fixed root."""
from http.client import HTTPConnection
import json
from pathlib import Path
import tempfile
from threading import Thread
import unittest
from urllib.parse import quote

from tools.diagnostic_receiver import Receiver


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'diagnostics'
        self.server = Receiver(self.root, 0)
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.connection = HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        self.addCleanup(self.connection.close)
        self.headers = {'X-ChatGo-Diagnostics': '1', 'Origin': 'chrome-extension://' + 'a' * 32}
        status, data = self.call('POST', '/exports', {'name': 'chatgo-diagnostics-unit-fixture'})
        self.assertEqual(status, 201)
        self.prefix = '/exports/' + data['id']
        self.directory = Path(data['path'])
        self.headers['Authorization'] = 'Bearer ' + data['token']

    def call(self, method, path, body=None, headers=None):
        request_headers = {**self.headers, **(headers or {})}
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            request_headers['Content-Type'] = 'application/json'
        self.connection.request(method, path, body, request_headers)
        response = self.connection.getresponse()
        return response.status, json.loads(response.read())

    def file(self, name, data):
        path = self.prefix + '/files/' + quote(name, safe='')
        status, _ = self.call('PUT', path, data, {'X-Chunk-Index': '0'})
        self.assertEqual(status, 200)
        self.assertEqual(self.call('POST', path + '/complete', {'chunks': 1, 'bytes': len(data)})[0], 200)

    def test_binary_chunks_and_retries_preserve_exact_bytes(self):
        path = self.prefix + '/files/' + quote('network/response.body', safe='')
        first, second = b'\x00\xfforiginal\n', '原始接口内容'.encode()
        self.assertEqual(self.call('PUT', path, first, {'X-Chunk-Index': '0'})[0], 200)
        self.assertTrue(self.call('PUT', path, first, {'X-Chunk-Index': '0'})[1]['duplicate'])
        self.assertEqual(self.call('PUT', path, second, {'X-Chunk-Index': '1'})[0], 200)
        self.assertEqual(self.call('POST', path + '/complete', {'chunks': 2, 'bytes': len(first + second)})[0], 200)
        self.assertEqual((self.directory / 'network/response.body').read_bytes(), first + second)

    def test_changed_or_out_of_order_chunks_are_rejected(self):
        path = self.prefix + '/files/data.bin'
        self.assertEqual(self.call('PUT', path, b'x', {'X-Chunk-Index': '1'})[0], 400)
        self.assertEqual(self.call('PUT', path, b'x', {'X-Chunk-Index': '0'})[0], 200)
        self.assertEqual(self.call('PUT', path, b'y', {'X-Chunk-Index': '0'})[0], 400)
        self.assertEqual(self.call('POST', path + '/complete', {'chunks': 1, 'bytes': 2})[0], 400)
        self.assertFalse((self.directory / 'data.bin').exists())

    def test_only_fixed_root_is_writable_and_symlinks_are_rejected(self):
        for name in ['../outside', '/absolute', 'a/../../outside', 'a\\outside']:
            status, _ = self.call('PUT', self.prefix + '/files/' + quote(name, safe=''), b'x', {'X-Chunk-Index': '0'})
            self.assertEqual(status, 400, name)
        outside = Path(self.temp.name) / 'outside'
        outside.mkdir()
        (self.directory / 'link').symlink_to(outside, target_is_directory=True)
        self.assertEqual(self.call('PUT', self.prefix + '/files/link%2Fescape', b'x', {'X-Chunk-Index': '0'})[0], 400)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual(self.directory.parent, self.root)

    def test_sites_and_other_export_tokens_cannot_write(self):
        self.assertEqual(self.call('GET', '/health', headers={'Origin': 'https://chatgpt.com'})[0], 403)
        self.assertEqual(self.call('PUT', self.prefix + '/files/private', b'x', {'Authorization': 'Bearer incorrect', 'X-Chunk-Index': '0'})[0], 403)
        self.assertEqual(self.call('GET', '/health', headers={'Host': 'unrelated.example'})[0], 403)

    def test_export_commit_requires_manifest_and_complete_files(self):
        self.assertEqual(self.call('POST', self.prefix + '/complete', {})[0], 400)
        self.file('manifest.json', b'{"local":true}')
        self.assertEqual(self.call('POST', self.prefix + '/complete', {})[0], 200)
        self.assertEqual(self.call('POST', self.prefix + '/complete', {})[0], 200)
        self.assertEqual(self.call('PUT', self.prefix + '/files/late', b'x', {'X-Chunk-Index': '0'})[0], 400)

    def test_aborted_file_is_removed_and_can_be_retried(self):
        path = self.prefix + '/files/response.body'
        self.call('PUT', path, b'partial', {'X-Chunk-Index': '0'})
        self.assertEqual(self.call('POST', path + '/abort', {})[0], 200)
        self.assertEqual(list(self.directory.iterdir()), [])
        self.file('response.body', b'complete')
        self.assertEqual((self.directory / 'response.body').read_bytes(), b'complete')


if __name__ == '__main__':
    unittest.main()
