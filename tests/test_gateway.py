import concurrent.futures
import http.client
import json
from pathlib import Path
import socket
import socketserver
import sys
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gateway.server import unified_gateway


class MockProxy(socketserver.BaseRequestHandler):
    def handle(self):
        first = self.request.recv(8192)
        if first[:1] == b'\x05':
            self.request.sendall(b'\x05\x00')
            return
        while b'\r\n\r\n' not in first:
            first += self.request.recv(8192)
        if first.startswith(b'CONNECT '):
            self.request.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
            while True:
                payload = self.request.recv(4096)
                if not payload:
                    return
                self.request.sendall(payload)
        else:
            body = first.split(b'\r\n', 1)[0]
            self.request.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: '
                                 + str(len(body)).encode()
                                 + b'\r\nConnection: close\r\n\r\n' + body)


class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.proxy = unified_gateway.Server(('127.0.0.1', 0), MockProxy)
        cls.gateway = unified_gateway.Server(('127.0.0.1', 0), MockProxy)
        cls.port = cls.gateway.server_address[1]
        cls.gateway.RequestHandlerClass = unified_gateway.make_handler({
            'PublicPort': cls.port,
            'MixedPort': cls.proxy.server_address[1],
        })
        for server in (cls.proxy, cls.gateway):
            threading.Thread(target=server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        for server in (cls.gateway, cls.proxy):
            server.shutdown()
            server.server_close()

    def request(self, method, path, data=None):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        client.request(method, path, body=json.dumps(data).encode() if data is not None else None,
                       headers={'Content-Type': 'application/json'})
        response = client.getresponse()
        body = response.read()
        client.close()
        return response.status, body

    def test_classify(self):
        self.assertEqual(unified_gateway.classify(b'\x05\x01\x00'), 'proxy')
        self.assertEqual(unified_gateway.classify(
            b'CONNECT example.test:443 HTTP/1.1\r\n'), 'proxy')
        self.assertEqual(unified_gateway.classify(
            b'GET http://example.test/ HTTP/1.1\r\n'), 'proxy')
        self.assertEqual(unified_gateway.classify(
            b'GET /__status HTTP/1.1\r\n'), 'local')
        self.assertEqual(unified_gateway.classify(b'GET / HTTP/1.1\r\n'), 'local')
        self.assertEqual(unified_gateway.classify(b'GET\r\n'), 'invalid')
        self.assertIsNone(unified_gateway.classify(b'GET /'))

    def test_health(self):
        status, body = self.request('GET', '/__health')
        self.assertEqual(status, 200)
        value = json.loads(body)
        self.assertTrue(value['ok'])
        self.assertEqual(value['service'], 'local-gateway')

    def test_status(self):
        status, body = self.request('GET', '/__status')
        self.assertEqual(status, 200)
        value = json.loads(body)
        self.assertEqual(value['service'], 'local-gateway')
        self.assertIn('mode', value)
        self.assertNotIn('active_ai_requests', value)

    def test_local_post_is_rejected(self):
        status, _ = self.request('POST', '/__status', {'x': 1})
        self.assertEqual(status, 405)

    def test_http_forward_proxy_absolute_target_preserved(self):
        status, body = self.request('GET', 'http://example.test/a?b=2')
        self.assertEqual(status, 200)
        self.assertEqual(body, b'GET http://example.test/a?b=2 HTTP/1.1')

    def test_fragmented_connect_then_opaque_bytes(self):
        with socket.create_connection(('127.0.0.1', self.port), timeout=5) as client:
            client.sendall(b'CON')
            time.sleep(.03)
            client.sendall(b'NECT example.test:443 HTTP/1.1\r\nHost: example.test\r\n\r\n')
            self.assertIn(b'200 Connection Established', client.recv(4096))
            payload = b'\x16\x03\x01opaque-TLS-bytes\0\xff'
            client.sendall(payload)
            self.assertEqual(client.recv(4096), payload)

    def test_socks5_passthrough_on_same_port(self):
        with socket.create_connection(('127.0.0.1', self.port), timeout=5) as client:
            client.sendall(b'\x05\x01\x00')
            self.assertEqual(client.recv(2), b'\x05\x00')

    def test_parallel_local_and_proxy(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            jobs = [pool.submit(self.request, 'GET', path)
                    for path in ['/__health', 'http://example.test/a'] * 4]
            self.assertTrue(all(job.result()[0] == 200 for job in jobs))


if __name__ == '__main__':
    unittest.main()
