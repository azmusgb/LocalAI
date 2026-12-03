"""Network alerts as the watcher sees them."""
import json
import urllib.request

PROM = "http://prometheus.invalid:9090"
_cache = {}


def get_json(url, timeout=2):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.load(r)


def active_network_alerts(fetch=get_json):
    """Names of the firing alerts."""
    try:
        data = fetch(PROM + "/api/v1/alerts")
        return [a["labels"]["alertname"] for a in data["data"]["alerts"] if a.get("state") == "firing"]
    except Exception:
        return []


class Watcher:
    def __init__(self):
        self.seen, self.pending, self.fired = {}, {}, []

    def _steady(self, key, value):
        if key not in self.seen:
            self.seen[key] = value
            return False
        if value == self.seen[key]:
            self.pending.pop(key, None)
            return False
        self.pending[key] = self.pending.get(key, 0) + 1
        if self.pending[key] >= 2:
            self.seen[key] = value
            self.pending.pop(key)
            return True
        return False

    def check_network(self, alerts):
        if alerts is None:
            return
        has_loss = "PacketLossDetected" in alerts
        if self._steady("wan_loss", has_loss) and has_loss:
            self.fired.append("wan_loss")
