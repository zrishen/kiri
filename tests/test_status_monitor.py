import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gateway.server import status_monitor


SETTINGS = {'ControllerPort': 12540}


def write_json(path, value):
    path.write_text(json.dumps(value), encoding='utf-8')


class StatusMonitorTests(unittest.TestCase):
    def make_monitor(self, root, controller=None):
        (root / 'state').mkdir()
        (root / 'state/controller-secret.txt').write_text('secret', encoding='utf-8')
        write_json(root / 'state/sakura-outbounds.json', {
            'count': 3,
            'outbounds': [{'type': 'selector', 'tag': 'sakura'}],
            'names': {'sakura-001': 'HK 中转 02'},
            'region_groups': {'美国': {'group': 'sakura-region-us'}},
        })
        write_json(root / 'state/sakura-selection.json', {
            'region': '美国', 'tag': 'sakura-060', 'name': 'US 中转 02', 'delay': 120,
        })
        monitor = status_monitor.StatusMonitor(root, SETTINGS)
        monitor.controller = controller or (lambda path: {'type': 'selector', 'now': ''})
        return monitor

    def read_state(self, root):
        return json.loads((root / 'state/mode.json').read_text(encoding='utf-8'))

    def test_reports_rule_and_live_subscription_selection(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            def controller(path):
                if path == '/configs':
                    return {'mode': 'Rule'}
                if path == '/proxies/sakura':
                    return {'type': 'selector', 'now': 'sakura-region-us'}
                if path == '/proxies/sakura-region-us':
                    return {'now': 'sakura-001'}
                raise AssertionError(path)
            monitor = self.make_monitor(root, controller)
            monitor.tick()
            state = self.read_state(root)
            self.assertEqual(state['mode'], 'Rule')
            self.assertEqual(state['foreign'], 'subscription')
            self.assertEqual(state['embedded_state'], 'ready')
            self.assertEqual(state['nodes'], 3)
            self.assertEqual(state['region'], '美国')
            self.assertEqual(state['node'], 'sakura-001')
            self.assertEqual(state['node_name'], 'HK 中转 02')

    def test_reports_direct_mode_from_controller(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            def controller(path):
                if path == '/configs':
                    return {'mode': 'Direct'}
                if path == '/proxies/sakura':
                    return {'type': 'selector', 'now': 'sakura-region-us'}
                if path == '/proxies/sakura-region-us':
                    return {'now': 'sakura-001'}
                raise AssertionError(path)
            monitor = self.make_monitor(root, controller)
            monitor.tick()
            self.assertEqual(self.read_state(root)['mode'], 'Direct')

    def test_controller_failure_keeps_rule_and_reports_file_only(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            def controller(path):
                raise OSError('controller down')
            monitor = self.make_monitor(root, controller)
            monitor.tick()
            state = self.read_state(root)
            self.assertEqual(state['mode'], 'Rule')
            self.assertEqual(state['embedded_state'], 'file-only')
            self.assertEqual(state['node'], 'sakura-060')
            self.assertEqual(state['node_name'], 'US 中转 02')

    def test_missing_subscription_reports_unavailable_without_direct_fallback(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'state').mkdir()
            (root / 'state/controller-secret.txt').write_text('secret', encoding='utf-8')
            monitor = status_monitor.StatusMonitor(root, SETTINGS)
            monitor.controller = lambda path: (_ for _ in ()).throw(OSError('down'))
            monitor.tick()
            state = self.read_state(root)
            self.assertEqual(state['mode'], 'Rule')
            self.assertEqual(state['foreign'], 'subscription')
            self.assertEqual(state['embedded_state'], 'unavailable')
            self.assertEqual(state['nodes'], 0)

    def test_reports_manual_node_selection_state(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            def controller(path):
                if path == '/configs':
                    return {'mode': 'Rule'}
                if path == '/proxies/sakura':
                    return {'type': 'selector', 'now': 'sakura-region-us'}
                if path == '/proxies/sakura-region-us':
                    return {'now': 'sakura-001'}
                raise AssertionError(path)
            monitor = self.make_monitor(root, controller)
            write_json(root / 'state/node-selection.json', {
                'mode': 'manual', 'scope': 'regions', 'node': 'sakura-001'})
            monitor.tick()
            state = self.read_state(root)
            self.assertEqual(state['selection_mode'], 'manual')
            self.assertEqual(state['auto_scope'], 'regions')
            self.assertEqual(state['manual_node'], 'sakura-001')

    def test_region_for_group_reads_subscription_metadata(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            monitor = self.make_monitor(root)
            self.assertEqual(monitor.region_for_group('sakura-region-us'), '美国')
            self.assertIsNone(monitor.region_for_group('sakura-region-hk'))


if __name__ == '__main__':
    unittest.main()
