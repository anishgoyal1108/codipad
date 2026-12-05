import importlib.util
from pathlib import Path
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "remote/codipad-remote.py"
spec = importlib.util.spec_from_file_location("codipad_remote", SCRIPT)
codipad_remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(codipad_remote)

HOST = "desktop.tailnet.ts.net"


def serve(tcp, web, **extra):
    return {"TCP": tcp, "Web": {f"{HOST}:{port}": {"Handlers": handlers} for port, handlers in web.items()}, **extra}


class ServePortTests(unittest.TestCase):
    def test_finds_the_https_port_that_proxies_to_the_server(self):
        status = serve({"443": {"HTTPS": True}, "8443": {"HTTPS": True}},
                       {443: {"/": {"Proxy": "http://127.0.0.1:3000"}}, 8443: {"/": {"Proxy": "http://127.0.0.1:8000"}}})
        self.assertEqual(codipad_remote.serve_https_ports(status, 8000), ([8443], []))

    def test_prefers_443_when_several_ports_proxy_to_the_server(self):
        status = serve({"443": {"HTTPS": True}, "8443": {"HTTPS": True}},
                       {8443: {"/": {"Proxy": "http://127.0.0.1:8000/"}}, 443: {"/": {"Proxy": "http://localhost:8000"}}})
        self.assertEqual(codipad_remote.serve_https_ports(status, 8000), ([443, 8443], []))

    def test_ignores_plain_http_and_path_mounts(self):
        status = serve({"80": {"HTTP": True}, "10000": {"HTTPS": True}},
                       {80: {"/": {"Proxy": "http://127.0.0.1:8000"}}, 10000: {"/code": {"Proxy": "http://127.0.0.1:8000"}}})
        self.assertEqual(codipad_remote.serve_https_ports(status, 8000), ([], []))

    def test_reports_funnel_in_foreground_sessions(self):
        session = serve({"8443": {"HTTPS": True}}, {8443: {"/": {"Proxy": "127.0.0.1:8000"}}},
                        AllowFunnel={f"{HOST}:8443": True})
        self.assertEqual(codipad_remote.serve_https_ports({"Foreground": {"id": session}}, 8000), ([8443], [8443]))


if __name__ == "__main__":
    unittest.main()
