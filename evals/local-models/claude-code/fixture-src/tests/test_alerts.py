from alerts import Watcher, active_network_alerts

FIRING = {"data": {"alerts": [{"state": "firing", "labels": {"alertname": "PacketLossDetected"}}]}}


def up(url):
    return FIRING


def down(url):
    raise OSError("connection refused")


def test_one_loss_pages_once_across_an_outage():
    w = Watcher()
    w.seen["wan_loss"] = False
    for fetch in [up] * 3 + [down] * 3 + [up] * 3:
        w.check_network(active_network_alerts(fetch))
    assert w.fired == ["wan_loss"]
