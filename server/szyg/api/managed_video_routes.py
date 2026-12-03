"""Video generation for employee tools through the signed-in Xiaoyu account."""
from __future__ import annotations

import hashlib
import json
from typing import Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid5

import httpx
from fastapi import APIRouter, HTTPException, Path
from pydantic import BaseModel, ConfigDict, Field, field_validator

from szyg import director_jobs
from szyg.api.video_endpoint import (
    ALLOWED_RATIOS,
    MAX_OUTPUTS,
    _configured_video_defaults,
    _validate_video_params,
    _video_profile,
    _video_task_client,
    read_video_output,
)
from szyg.cloud_auth import CloudAuthError, cloud_auth
from szyg.conversation_media import validate_media_source
from szyg.integrations.cloud_inference_client import CloudCreditBudgetError, CloudInferenceError
from szyg.media_storage import resolve_managed_media_path

router = APIRouter(prefix="/api/video/managed", tags=["employee-video"])
CAPABILITY = "video.standard"


class ManagedVideoCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    prompt: str = Field(min_length=1, max_length=8000)
    request_id: UUID
    confirmed: Literal[True]
    duration: int = 6
    size: str = "720p"
    ratio: Literal["9:16", "16:9", "1:1"] = "9:16"
    native_audio: bool = False
    count: int = Field(default=1, ge=1, le=MAX_OUTPUTS)
    final_prompt: str = Field(default="", max_length=8000)
    image_url: str = Field(default="", max_length=4096)

    @field_validator("image_url")
    @classmethod
    def image_source(cls, value: str) -> str:
        if not value:
            return value
        if value.startswith("/"):
            return validate_media_source(value, {"image"})
        url = urlsplit(value)
        if url.scheme != "https" or not url.hostname or url.username or url.password:
            raise ValueError("参考图请使用本机素材链接或 HTTPS 图片地址")
        return value


@router.get("/capabilities")
def capabilities():
    if not cloud_auth.config["enabled"]:
        raise HTTPException(503, "小妤账号的视频服务暂时不可用")
    try:
        catalog = cloud_auth.proxy("GET", "/api/v1/models/capabilities")
    except CloudAuthError as exc:
        code = getattr(exc, "status_code", 401 if "登录" in str(exc) else 503)
        raise HTTPException(code, str(exc)) from exc
    profile = _video_profile(_configured_video_defaults()["model"])
    available = profile.get("available", True) and any(
        row.get("alias") == CAPABILITY and row.get("available") is True
        for row in catalog.get("items", []) if isinstance(row, dict)
    )
    return {
        "capability": CAPABILITY,
        "available": available,
        "status": "available" if available else "unavailable",
        "billing": "使用当前小妤账号的 Credits。提交时预留积分，完成后按实际用量结算。",
        "sizes": sorted(profile["sizes"]),
        "min_duration": profile["min_duration"],
        "max_duration": profile["max_duration"],
        "ratios": sorted(ALLOWED_RATIOS),
        "native_audio": profile["native_audio"],
    }


@router.post("/tasks")
async def create(body: ManagedVideoCreate):
    _validate_video_params(body.duration, body.size, body.ratio, body.count, _configured_video_defaults()["model"], body.native_audio)
    client = _video_task_client(managed_only=True)
    tasks = []
    try:
        inputs = body.model_dump(exclude={"request_id", "confirmed"})
        fingerprint = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()
        director_jobs.bind_video_request(str(body.request_id), fingerprint)
        image = body.image_url
        if image.startswith("/"):
            source = resolve_managed_media_path(image)
            if not source.is_file():
                raise HTTPException(404, "找不到这张本机参考图")
            image = await client.upload_reference(str(source))
        for index in range(body.count):
            # The first clip keeps the caller's ID. A partially admitted batch can be retried as a whole.
            key = body.request_id if index == 0 else uuid5(body.request_id, f"clip:{index}")
            result = await client.generate_video(
                body.final_prompt or body.prompt,
                image_url=image or None,
                duration=body.duration,
                size=body.size,
                ratio=body.ratio,
                native_audio=body.native_audio,
                idempotency_key=str(key),
            )
            tasks.append(result)
    except CloudInferenceError as exc:
        message = "本次视频任务需要更多可用积分，请在账单页查看余额。" if isinstance(exc, CloudCreditBudgetError) else str(exc)
        if tasks:
            return {"ok": False, "status": "partial", "error": message, "tasks": tasks, "request_id": str(body.request_id)}
        raise HTTPException(exc.status_code, message) from exc
    finally:
        await client.close()
    return {**tasks[0], "ok": True, "tasks": tasks, "request_id": str(body.request_id), "capability": CAPABILITY}


@router.get("/tasks/{task_id}")
async def status(task_id: str = Path(pattern=r"^[a-zA-Z0-9_-]{1,96}$")):
    client = _video_task_client(managed_only=True)
    try:
        result = await read_video_output(client, task_id)
        if result.get("status") == "succeeded" and not result.get("video_url"):
            raise HTTPException(502, "任务已完成，成片链接尚未就绪，请稍后查询原任务")
        return {**result, "ok": result.get("status") not in {"failed", "cancelled", "expired"}}
    except CloudInferenceError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc
    except (OSError, httpx.HTTPError) as exc:
        raise HTTPException(502, "成片暂时未能保存，请稍后查询原任务") from exc
    finally:
        await client.close()
