import importlib.util
import json
from pathlib import Path

from hermes_sdk.testing import FakeServices, TestHost


def test_sdk_profile_modes():
    root = Path(__file__).resolve().parents[1] / "hermes-plugin"
    spec = importlib.util.spec_from_file_location("orbit_sdk_test", root / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert not hasattr(module, "register")
    with TestHost(module.plugin, services=FakeServices()) as host:
        assert host.is_tool_available("orbit_workspace")
        assert not host.is_tool_available("orbit_resources")
        result = json.loads(host.call_tool("orbit_workspace", {"action": "checkpoint"}))
        assert result["ok"] is False
    with TestHost(module.plugin, services=FakeServices(settings={"native_channel_file": "retired"})) as host:
        assert not host.is_tool_available("orbit_workspace")
        assert not host.is_tool_available("orbit_resources")
        result = json.loads(host.call_tool("orbit_workspace", {"action": "read"}))
        assert result["ok"] is False
