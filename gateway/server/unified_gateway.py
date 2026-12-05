"""Loopback HTTP/SOCKS proxy handoff with local health and status endpoints."""
import argparse
import http.server
import json
import logging
from pathlib import Path
import select
import socket
import socketserver
import threading
import time

ROOT = Path(__file__).resolve().parents[2]


def _status_summary(name):
    try:
        value = json.loads((ROOT / 'state' / name).read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return {}
    if not isinstance(value, dict):
        return {}
    keys = ('ready', 'degraded', 'active_tag', 'tag', 'candidate_tag',
            'region', 'score', 'health', 'next_scan_epoch', 'applied',
            'last_probe_at', 'observed_epoch')
    return {key: value.get(key) for key in keys if key in value}


def classify(prefix):
    if prefix[:1] == b'\x05':
        return 'proxy'
    if b'\n' not in prefix:
        return None
    parts = prefix.split(b'\n', 1)[0].rstrip(b'\r').split(b' ')
    if len(parts) != 3:
        return 'invalid'
    method, raw_target, _ = parts
    if method == b'CONNECT':
        return 'proxy'
    if raw_target.lower().startswith((b'http://', b'https://')):
        return 'proxy'
    return 'local' if raw_target.startswith(b'/') else 'invalid'


def relay(client, mixed_port):
    with socket.create_connection(('127.0.0.1', mixed_port), timeout=5) as upstream:
        client.settimeout(30)
        upstream.settimeout(30)
        sources = {client: upstream, upstream: client}
        while sources:
            readable, _, _ = select.select(list(sources), [], [], 600)
            if not readable:
                return
            for source in readable:
                chunk = source.recv(65536)
                if chunk:
                    sources[source].sendall(chunk)
                else:
                    destination = sources.pop(source)
                    try:
                        destination.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass


class LocalHandler(http.server.BaseHTTPRequestHandler):
    server_version = 'local-gateway/1'

    def log_message(self, *args):
        pass

    def _reply(self, status, body):
        payload = body if isinstance(body, bytes) else json.dumps(
            body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Connection', 'close')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(payload)

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/__health':
            return self._reply(200, {
                'ok': True,
                'service': 'local-gateway',
                'port': self.server.server_address[1],
            })
        if path == '/__status':
            try:
                state = json.loads((ROOT / 'state/mode.json').read_text(encoding='utf-8'))
            except (OSError, ValueError, TypeError):
                state = {'mode': 'starting'}
            return self._reply(200, {
                'service': 'local-gateway',
                **state,
                'sakura_route': _status_summary('sakura-selection.json'),
            })
        return self._reply(404, {'error': 'not found'})

    do_HEAD = do_GET

    def do_POST(self):
        self._reply(405, {'error': 'method not allowed'})


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def make_handler(settings):
    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            client = self.request
            client.settimeout(10)
            deadline = time.monotonic() + 10
            try:
                kind = None
                while kind is None:
                    prefix = client.recv(8192, socket.MSG_PEEK)
                    if not prefix:
                        return
                    kind = classify(prefix)
                    if kind is None:
                        if len(prefix) >= 8192 or time.monotonic() >= deadline:
                            return
                        time.sleep(.01)
                if kind == 'proxy':
                    relay(client, settings['MixedPort'])
                elif kind == 'local':
                    LocalHandler(client, self.client_address, self.server)
                else:
                    client.sendall(b'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
            except (OSError, ValueError) as error:
                logging.debug('Connection closed: %s', error)

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int)
    parser.add_argument('--mixed-port', type=int)
    args = parser.parse_args()
    from gateway.core.settings_config import load_settings
    settings = load_settings(ROOT)
    if args.port:
        settings['ListenPort'] = args.port
    else:
        settings['ListenPort'] = settings['PublicPort']
    if args.mixed_port:
        settings['MixedPort'] = args.mixed_port
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    from gateway.server.status_monitor import StatusMonitor
    monitor = StatusMonitor(ROOT, settings)
    threading.Thread(target=monitor.run, daemon=True, name='gateway-status-monitor').start()
    from gateway.upstream.latency_selector import LatencySelector
    try:
        selector = LatencySelector(ROOT, settings)
        threading.Thread(target=selector.run, daemon=True, name='sakura-latency-selector').start()
    except OSError as error:
        logging.warning('Sakura latency selector not started: %s', error)
    with Server(('127.0.0.1', settings['ListenPort']), make_handler(settings)) as server:
        logging.info('Local HTTP/SOCKS gateway listening on 127.0.0.1:%d',
                     settings['ListenPort'])
        server.serve_forever(poll_interval=.5)


if __name__ == '__main__':
    main()
