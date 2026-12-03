from alerts import active_network_alerts


def test_unreachable_is_unknown():
    def down(url):
        raise OSError("refused")
    assert active_network_alerts(down) is None


def test_malformed_answer_is_unknown():
    assert active_network_alerts(lambda url: {"status": "error"}) is None


def test_no_alerts_is_all_clear():
    assert active_network_alerts(lambda url: {"data": {"alerts": []}}) == []
