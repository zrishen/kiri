import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PublicDefaultsTests(unittest.TestCase):
    def test_tracked_settings_contain_no_machine_identity(self):
        settings = json.loads((ROOT/'config/settings.json').read_text(encoding='utf-8-sig'))
        self.assertEqual(settings['DirectDomains'], [])
        self.assertEqual(settings['DomesticUpstream'], {})
        self.assertEqual(settings['PhysicalInterface'], '')
        self.assertEqual(settings['PythonPath'], '')
        self.assertEqual(settings['SubscriptionUrl'], '')
        for removed in ('CompanyDomains', 'CompanyDns', 'CustomUpstreams',
                        'AiUpstream', 'CodexOfficialEnabled', 'DirectDns'):
            self.assertNotIn(removed, settings)

    def test_foreign_list_is_populated(self):
        settings = json.loads((ROOT/'config/settings.json').read_text(encoding='utf-8-sig'))
        self.assertIn('chatgpt.com', settings['ForeignDomains'])
        self.assertIn('google.com', settings['ForeignDomains'])

    def test_selection_and_recovery_defaults(self):
        settings = json.loads((ROOT/'config/settings.json').read_text(encoding='utf-8-sig'))
        self.assertEqual(settings['SakuraSelectionRegions'], ['美国', '新加坡', '日本'])
        self.assertEqual(settings['SakuraNodeSelectionMode'], 'auto')
        self.assertEqual(settings['SakuraAutoScope'], 'regions')
        self.assertEqual(settings['SakuraManualNode'], '')
        self.assertTrue(settings['SakuraFailoverOnly'])
        self.assertEqual(settings['SakuraRejectionSeconds'], 300)
        self.assertEqual(settings['SakuraEndpointReloadRecoveryFailures'], 2)
        self.assertEqual(settings['SakuraCandidateProbeLimit'], 20)
        self.assertEqual(settings['SakuraScanBudgetSeconds'], 180)
        self.assertEqual(settings['SakuraRestoreVerifySeconds'], 15)


if __name__ == '__main__':
    unittest.main()
