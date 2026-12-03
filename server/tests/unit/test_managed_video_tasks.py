import asyncio
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from szyg import director_jobs, media_storage
from szyg.api import managed_video_routes as managed, video_endpoint
from szyg.api.business_mcp_routes import _dispatch, _tool_catalog
from szyg.integrations.cloud_inference_client import CloudCreditBudgetError, CloudInferenceClient


@pytest.fixture
def http(tmp_path, monkeypatch):
    monkeypatch.setenv("SZYG_PRODUCT_ID", "xiaoyu_public")
    monkeypatch.setenv("SZYG_CLOUD_ENABLED", "true")
    monkeypatch.setenv("SZYG_CONTROL_URL", "https://control.invalid")
    monkeypatch.setattr(director_jobs, "get_data_dir", lambda: tmp_path)
    for module in (media_storage, video_endpoint):
        monkeypatch.setattr(module, "get_media_output_dir", lambda kind: tmp_path)
    monkeypatch.setattr(video_endpoint, "MATERIALS_FILE", tmp_path / "materials.json")
    app = FastAPI()
    app.include_router(managed.router)
    app.include_router(video_endpoint.router)
    with TestClient(app) as client:
        yield client


def test_director_checks_current_account_without_submitting_generation(http, monkeypatch):
    alias = {"alias": "video.standard", "available": True}
    def account_call(method, path):
        assert (method, path) == ("GET", "/api/v1/models/capabilities")
        return {"items": [alias]}
    monkeypatch.setattr(managed.cloud_auth, "proxy", account_call)
    assert http.get("/api/video/managed/capabilities").json()["available"] is True
    alias["available"] = False
    assert http.get("/api/video/managed/capabilities").json()["available"] is False
    tools = {row["name"]: row for row in _tool_catalog()}
    schema = tools["content.video.create"]["inputSchema"]
    assert schema["additionalProperties"] is False and set(schema["required"]) == {"confirmed", "prompt", "request_id"}
    assert tools["content.video.capabilities"]["annotations"]["readOnlyHint"]
    response = asyncio.run(_dispatch({"id": 1, "method": "tools/call", "params": {
        "name": "content.video.create", "arguments": {"prompt": "试拍"},
    }}))
    assert response["result"]["structuredContent"]["status"] == "confirmation_required"


def test_public_video_never_falls_back_to_provider_keys(http, monkeypatch):
    monkeypatch.setenv("SZYG_CLOUD_ENABLED", "false")
    monkeypatch.setenv("VOLCENGINE_API_KEY", "unused-test-key")
    req = {"prompt": "旧街清晨", "request_id": str(uuid4()), "confirmed": True}
    assert http.post("/api/video/managed/tasks", json=req).status_code == 503
    assert http.post("/api/video/create", json={"prompt": "旧街清晨"}).status_code == 503
    assert http.get("/api/video/task/vid_one").status_code == 503
    monkeypatch.setenv("SZYG_CLOUD_ENABLED", "true")
    for extra in ({"model": "alternate"}, {"provider": "direct"}, {"api_key": "test"}, {"image_url": "/tmp/photo.png"}):
        assert http.post("/api/video/managed/tasks", json={**req, **extra}).status_code == 422


def test_credit_hold_and_partial_batch_retry_use_original_ids(http, monkeypatch, tmp_path):
    image = tmp_path / "frame.png"
    image.write_bytes(b"fixture")
    async def upload(self, filename):
        assert Path(filename) == image
        return "https://control.invalid/reference/frame"
    monkeypatch.setattr(CloudInferenceClient, "upload_reference", upload)
    issued = {}
    budget = 0
    async def gateway(self, method, path, body):
        assert (method, path) == ("POST", "/api/v1/inference/video/tasks")
        assert body["capability"] == "video.standard" and "model" not in body["payload"]
        assert body["payload"]["content"][1]["image_url"]["url"].startswith("https://control.invalid/")
        key = body["idempotency_key"]
        if key not in issued:
            if len(issued) == budget:
                raise CloudCreditBudgetError("wallet", status_code=429)
            issued[key] = "vid_" + str(len(issued))
        return {"task_id": issued[key], "status": "queued"}
    monkeypatch.setattr(CloudInferenceClient, "_request", gateway)
    body = {"prompt": "旧街清晨", "request_id": str(uuid4()), "count": 2, "confirmed": True,
            "image_url": "/api/media/files/image/frame.png"}
    def send():
        return http.post("/api/video/managed/tasks", json=body)
    denied = send()
    assert denied.status_code == 429 and "积分" in denied.json()["detail"] and not issued
    budget = 1
    assert send().json()["tasks"][0]["task_id"] == "vid_0"
    budget = 2
    result = send().json()
    assert [t["task_id"] for t in result["tasks"]] == ["vid_0", "vid_1"]
    assert send().json() == result and len(issued) == 2
    assert http.post("/api/video/managed/tasks", json={**body, "count": 3}).status_code == 409


def test_status_saves_playable_media_without_starting_another_job(http, tmp_path, monkeypatch):
    active_polls = 0
    async def gateway(self, method, path, payload=None):
        nonlocal active_polls
        assert (method, path) == ("GET", "/api/v1/inference/video/tasks/vid_one")
        active_polls += 1
        await asyncio.sleep(0)
        assert active_polls == 1
        active_polls -= 1
        return {"status": "succeeded", "content": {"video_url": "https://media.invalid/a.mp4"}}
    downloads = []
    async def download(self, url, output_name):
        downloads.append(url)
        path = tmp_path / output_name
        path.write_bytes(b"offline mp4 fixture")
        return str(path)
    monkeypatch.setattr(CloudInferenceClient, "_request", gateway)
    monkeypatch.setattr(CloudInferenceClient, "download_video", download)
    async def simultaneous_polls():
        return await asyncio.gather(managed.status("vid_one"), managed.status("vid_one"))

    receipts = asyncio.run(simultaneous_polls())
    for receipt in [*receipts, http.get("/api/video/managed/tasks/vid_one").json()]:
        assert receipt["ok"] and receipt["video_url"] == "/api/media/files/video/ai_video_vid_one.mp4"
        assert receipt["material"]["url"] == receipt["download_url"] == receipt["video_url"]
    assert downloads == ["https://media.invalid/a.mp4"]


@pytest.mark.parametrize(("upstream_status", "detail", "local_status"), [
    (404, "任务不存在", 404),
    (404, "Not Found", 503),
    (410, "Gone", 503),
])
def test_status_distinguishes_missing_task_from_gateway_failure(http, monkeypatch, upstream_status, detail, local_status):
    monkeypatch.setattr(managed.cloud_auth, "access_token", lambda: "fixture")
    with respx.mock:
        respx.get("https://control.invalid/api/v1/inference/video/tasks/vid_one").mock(
            return_value=httpx.Response(upstream_status, json={"detail": detail})
        )
        response = http.get("/api/video/managed/tasks/vid_one")
    assert response.status_code == local_status
    assert ("找不到这个视频任务" in response.json()["detail"]) == (local_status == 404)
