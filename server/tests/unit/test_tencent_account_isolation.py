from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from szyg import channel_accounts
from szyg.api.platform_account_routes import router
from szyg.integrations import desktop_browser_session
from szyg.platforms.tencent_channels_desktop import get_tencent_channels_desktop_assistant


def test_legacy_login_requires_verification_and_ids_are_bound_independently(tmp_path, monkeypatch):
    monkeypatch.setattr(channel_accounts, "ACCOUNTS_FILE", tmp_path / "accounts.json")
    monkeypatch.setattr(channel_accounts, "SESSIONS_DIR", tmp_path / "sessions")
    first = channel_accounts.create_account("tencent", "First")
    second = channel_accounts.create_account("tencent", "Second")
    first_id, second_id = first["id"], second["id"]
    verified = {"status": "connected", "sync_status": "success", "platform_user_id": "finder-one"}
    old = channel_accounts.patch_account(first_id, **verified)
    assert old["status"] == "needs_login"
    assert not old["platform_user_id"]

    launches = []
    def launch(url, **settings):
        launches.append((url, settings))
        return SimpleNamespace(to_dict=lambda: {"ok": True})
    monkeypatch.setattr(desktop_browser_session.get_desktop_browser_session(), "launch_isolated", launch)

    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    for account in (first_id, second_id):
        response = client.post(f"/api/platform-accounts/{account}/login")
        assert response.json()["account"]["status"] == "needs_login"
    assert launches[0][1]["profile_key"] != launches[1][1]["profile_key"]
    assert client.post(f"/api/platform-accounts/{first_id}/open-publish").status_code == 409
    assert channel_accounts.save_tencent_identity(first_id, verified)["status"] == "connected"
    assert channel_accounts.save_tencent_identity(second_id, verified)["sync_status"] == "failed"
    second_verified = {**verified, "platform_user_id": "finder-two"}
    assert channel_accounts.save_tencent_identity(second_id, second_verified)["status"] == "connected"
    assert channel_accounts.save_tencent_identity(first_id, second_verified)["sync_status"] == "failed"
    assert channel_accounts.get_account(first_id)["platform_user_id"] == "finder-one"
    assert channel_accounts.get_account(second_id)["status"] == "connected"


def test_profile_debugger_rejects_another_browser_on_the_old_port(tmp_path, monkeypatch):
    (tmp_path / "DevToolsActivePort").write_text("43301\n/devtools/browser/first\n")

    path = "/devtools/browser/second"

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

        def read(self):
            return '{"webSocketDebuggerUrl":"ws://127.0.0.1:43301' + path + '"}'

    opener = SimpleNamespace(open=lambda *args, **kwargs: Response())
    monkeypatch.setattr(desktop_browser_session.urllib.request, "build_opener", lambda *args: opener)
    assert desktop_browser_session._read_profile_debugger(tmp_path) is None
    path = "/devtools/browser/first"
    assert desktop_browser_session._read_profile_debugger(tmp_path) == (43301, "ws://127.0.0.1:43301" + path)


def test_publish_and_login_use_the_same_account_profile(monkeypatch):
    seen = []
    def launch(url, **settings):
        seen.append(settings)
        return SimpleNamespace(to_dict=lambda: {})
    monkeypatch.setattr(desktop_browser_session.get_desktop_browser_session(), "launch_isolated", launch)
    assistant = get_tencent_channels_desktop_assistant()
    account = {"id": "acct_tencent_first"}
    assistant.open_login(account)
    assistant.launch_account(account, "about:blank", open_window=False)
    assert seen[0]["profile_key"] == seen[1]["profile_key"]
    assert seen[0]["open_window"] and not seen[1]["open_window"]
