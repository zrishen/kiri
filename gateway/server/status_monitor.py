"""Write gateway and Sakura upstream status, including the live routing mode."""
import json
import logging
from pathlib import Path
import threading
import time
import urllib.request


class StatusMonitor:
    def __init__(self, root, settings):
        self.root = Path(root)
        self.settings = settings
        self.stop = threading.Event()
        self.last_embedded_state = None
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            self.secret = (self.root / 'state/controller-secret.txt').read_text().strip()
        except OSError:
            self.secret = ''

    def controller(self, path):
        headers = {'Authorization': 'Bearer ' + self.secret}
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.settings['ControllerPort']}{path}",
            headers=headers)
        with self.opener.open(request, timeout=2) as response:
            data = response.read()
            return json.loads(data) if data else None

    def upstream_state(self):
        try:
            data = json.loads((self.root / 'state/sakura-outbounds.json').read_text(encoding='utf-8'))
            count = int(data.get('count', 0))
            names = data.get('names') if isinstance(data.get('names'), dict) else {}
            return count > 0 and bool(data.get('outbounds')), count, names
        except (OSError, ValueError, TypeError):
            return False, 0, {}

    def core_embedded_state(self):
        try:
            proxy = self.controller('/proxies/sakura')
            embedded = str(proxy.get('type', '')).lower() in ('urltest', 'selector')
            current = str(proxy.get('now') or '')
            region_group = ''
            if current.startswith('sakura-region-'):
                region_group = current
                inner = self.controller('/proxies/' + current)
                current = str(inner.get('now') or '')
            return embedded, current, region_group
        except Exception as error:
            logging.debug('Core status unavailable: %s', error)
            return False, '', ''

    def core_mode(self):
        try:
            mode = str(self.controller('/configs').get('mode') or 'Rule')
            return mode.capitalize()
        except Exception as error:
            logging.debug('Core mode unavailable: %s', error)
            return 'Rule'

    def region_for_group(self, group):
        try:
            data = json.loads(
                (self.root / 'state/sakura-outbounds.json').read_text(encoding='utf-8'))
            for region, info in (data.get('region_groups') or {}).items():
                if info.get('group') == group:
                    return region
        except (OSError, ValueError, TypeError):
            pass
        return None

    def selection_state(self):
        try:
            return json.loads((self.root / 'state/sakura-selection.json').read_text(encoding='utf-8'))
        except (OSError, ValueError, TypeError):
            return {}

    def node_selection_state(self):
        try:
            value = json.loads(
                (self.root / 'state/node-selection.json').read_text(encoding='utf-8'))
            return value if isinstance(value, dict) else {}
        except (OSError, ValueError, TypeError):
            return {}

    def tick(self):
        file_ready, node_count, names = self.upstream_state()
        core_embedded, selected, region_group = self.core_embedded_state()
        mode = self.core_mode() if core_embedded else 'Rule'
        selection = self.selection_state()
        node_selection = self.node_selection_state()
        if file_ready and core_embedded:
            embedded_state = 'ready'
        elif file_ready:
            embedded_state = 'file-only'
        elif core_embedded:
            embedded_state = 'core-only'
        else:
            embedded_state = 'unavailable'
        if core_embedded:
            region = self.region_for_group(region_group) or selection.get('region')
            node = selected
            node_name = names.get(selected) or selection.get('name')
        else:
            region = selection.get('region')
            node = selection.get('tag')
            node_name = selection.get('name')
        direct_domains = [str(x) for x in (self.settings.get('DirectDomains') or []) if str(x).strip()]
        foreign_domains = [str(x) for x in (self.settings.get('ForeignDomains') or []) if str(x).strip()]
        snapshot = {
            'mode': mode,
            'foreign': 'subscription',
            'embedded_state': embedded_state,
            'nodes': node_count if file_ready else 0,
            'region': region,
            'region_group': region_group or None,
            'node': node,
            'node_name': node_name,
            'selection_mode': node_selection.get('mode') or 'auto',
            'auto_scope': node_selection.get('scope') or 'regions',
            'manual_node': node_selection.get('node') or None,
            'delay': selection.get('delay'),
            'direct_domains': len(direct_domains),
            'foreign_domains': len(foreign_domains),
            'domestic_configured': bool(self.settings.get('DomesticUpstream')),
            'updated_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        }
        target = self.root / 'state/mode.json'
        temporary = target.with_suffix('.tmp')
        temporary.write_text(json.dumps(snapshot, indent=2), encoding='utf-8')
        temporary.replace(target)
        if embedded_state != self.last_embedded_state:
            logging.info('Sakura upstream state: %s (file_ready=%s, core_ready=%s)',
                         embedded_state, file_ready, core_embedded)
            self.last_embedded_state = embedded_state

    def run(self):
        while not self.stop.is_set():
            try:
                self.tick()
            except Exception as error:
                logging.debug('Status check unavailable: %s', error)
            self.stop.wait(1)
