import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gateway.upstream.core_refresh import reload_decision


class CoreRefreshTests(unittest.TestCase):
    def health(self, state, failures=0):
        return {'last_health': {'health': state, 'checked_at': datetime.datetime.fromtimestamp(
            1000, datetime.timezone.utc).isoformat()},
            'consecutive_below_threshold': failures}

    def test_healthy_route_defers_refresh(self):
        self.assertFalse(reload_decision(self.health('healthy'), now=1001)['reload'])

    def test_failed_route_reloads_after_fresh_health(self):
        self.assertFalse(reload_decision(self.health('low', 1), now=1001)['reload'])
        self.assertTrue(reload_decision(self.health('low', 2), now=1001)['reload'])
        self.assertTrue(reload_decision(self.health('disconnected'), now=1001)['reload'])
        self.assertFalse(reload_decision(self.health('disconnected'), now=3000)['reload'])

    def test_pending_switch_defers_refresh(self):
        pending = {**self.health('low', 2), 'pending_switch': {'samples': []}}
        self.assertFalse(reload_decision(pending, now=1001)['reload'])

    def test_missing_health_defers_refresh(self):
        self.assertFalse(reload_decision({}, now=1001)['reload'])
        self.assertFalse(reload_decision({'last_health': {}}, now=1001)['reload'])


if __name__ == '__main__':
    unittest.main()
