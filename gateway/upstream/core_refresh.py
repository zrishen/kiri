"""Stage endpoint updates until the live route needs repair."""
import datetime
import json
from pathlib import Path
import time


def reload_decision(health, now=None):
    now = time.time() if now is None else now
    if health.get('pending_switch'):
        return {'reload': False, 'reason': 'Node switch under observation'}
    last = health.get('last_health') or {}
    try:
        age = now - datetime.datetime.fromisoformat(last['checked_at']).timestamp()
    except (KeyError, ValueError, TypeError):
        age = float('inf')
    if not 0 <= age <= 900:
        return {'reload': False, 'reason': 'Waiting for fresh route health'}
    failed = (last.get('health') == 'disconnected'
              or (last.get('health') in ('low', 'blocked')
                  and health.get('consecutive_below_threshold', 0) >= 2))
    if not failed:
        return {'reload': False, 'reason': 'Preserving a working route'}
    return {'reload': True, 'reason': 'Route recovery exhausted'}


def main():
    root = Path(__file__).resolve().parents[2]
    try:
        health = json.loads((root / 'state/sakura-health.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        health = {}
    print(json.dumps(reload_decision(health)))


if __name__ == '__main__':
    main()
