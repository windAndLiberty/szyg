import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from szyg import media_storage
from szyg import openmontage_engine as director
from szyg.resources.openmontage import worker


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(director.runtime, "STORE", tmp_path / "director")
    monkeypatch.setenv("SZYG_USER_HOME", str(tmp_path / "user"))
    monkeypatch.setattr(media_storage, "_CONFIG_PATH", tmp_path / "media-config.json")
    monkeypatch.setattr(
        director,
        "_guides",
        lambda: {"pipeline:documentary-montage": tmp_path / "pipeline.yaml"},
    )
    (tmp_path / "pipeline.yaml").write_text(
        "stages:\n  - name: edit\n    produces: [edit_decisions]\n", encoding="utf-8"
    )
    return director.create_project("测试片", "为新品创作一个短片。")["id"]


def test_versions_protect_director_storyboard_and_export(project):
    row = director.edit_project(
        project, [{"duration": 2, "caption": "春季上新"}], expected_revision=1
    )
    assert row["revision"] == 2
    assert director.list_projects()[0]["id"] == project
    with pytest.raises(ValueError, match="版本已变更"):
        director.edit_project(
            project, [{"duration": 3, "caption": "旧版"}], expected_revision=1
        )
    with pytest.raises(ValueError, match="已被修改"):
        director.render_project(project, expected_revision=1)
    assert director.get_project(project)["scenes"][0]["caption"] == "春季上新"


def test_library_urls_round_trip_and_stay_in_media_root(project, tmp_path):
    fixture = media_storage.get_media_output_dir("video") / "素材.mp4"
    fixture.write_bytes(b"fixture")
    src = media_storage.media_url_for_path(fixture)
    assert media_storage.resolve_managed_media_path(src) == fixture
    assert (
        director.edit_project(project, [{"source": src, "duration": 1}])["scenes"][0][
            "source"
        ]
        == src
    )
    for value in [
        str(fixture),
        "https://example.com/foo.mp4",
        src + "/trailing",
        "/api/media/files/video/../secret.mp4",
        str(tmp_path / "arbitrary"),
    ]:
        with pytest.raises(ValueError):
            director.edit_project(project, [{"source": value, "duration": 1}])


def test_provider_retry_uses_receipt_and_does_not_replace_input(project, monkeypatch):
    source = media_storage.get_media_output_dir("audio") / "sample.wav"
    source.write_bytes(b"audio fixture")
    media = media_storage.media_url_for_path(source)
    calls = []
    monkeypatch.setattr(
        director,
        "tool_info",
        lambda _: {
            "available": True,
            "executable": True,
            "input_schema": {"properties": {"input_path": {}}},
        },
    )

    def worker(request, cwd, **kwargs):
        calls.append(request["key"])
        staged = Path(request["settings"]["input_path"])
        assert staged.is_relative_to(cwd) and staged.read_bytes() == source.read_bytes()
        (cwd / "new.wav").write_bytes(staged.read_bytes())
        return {
            "data": {"path": str(cwd / "new.wav"), "token": "private"},
            "cost_usd": 0,
        }

    monkeypatch.setattr(director.runtime, "invoke", worker)
    request_id = str(uuid4())
    args = (project, "audio_enhance", {"input_path": media}, request_id)
    first = director.run_tool(*args)
    assert first == director.run_tool(*args)
    assert calls == ["audio_enhance"]
    assert first["data"] == {"path": first["artifacts"][0]["url"]}
    assert media_storage.resolve_managed_media_path(
        first["artifacts"][0]["url"]
    ).is_file()
    with pytest.raises(ValueError, match="不同操作"):
        director.run_tool(project, "another_tool", {"input_path": media}, request_id)


def test_provider_failure_is_not_silently_retried(project, monkeypatch):
    monkeypatch.setattr(
        director,
        "tool_info",
        lambda _: {
            "available": True,
            "executable": True,
            "input_schema": {"properties": {}},
        },
    )
    calls = []

    def uncertain(*args, **kwargs):
        calls.append(1)
        raise ValueError("provider timeout")

    monkeypatch.setattr(director.runtime, "invoke", uncertain)
    args = (project, "test", {}, str(uuid4()))
    with pytest.raises(ValueError, match="provider timeout"):
        director.run_tool(*args)
    with pytest.raises(ValueError, match="已记录"):
        director.run_tool(*args)
    assert len(calls) == 1



def test_director_reports_account_video_route_without_openmontage(monkeypatch):
    monkeypatch.setattr(director.runtime, "runtime", lambda: None)
    status = director.capabilities()
    assert not status["installed"]
    assert status["video_generation"] == {
        "capabilities_tool": "content.video.capabilities",
        "create_tool": "content.video.create",
        "status_tool": "content.video.status",
        "billing": "account_credits",
    }
    assert "密钥" not in status["installation_hint"]
    catalog = director.catalog(kind="tool")
    assert catalog["video_generation"] == status["video_generation"]
    assert catalog["items"] == []
    with pytest.raises(ValueError, match="content.video.create"):
        director.tool_info("seedance_ark")


def test_upstream_video_models_never_probe_or_run_even_if_configured(monkeypatch, tmp_path):
    def configure_tool(name, capability):
        return SimpleNamespace(
            name=name, capability=capability, provider=name,
            input_schema={}, dependencies=[], install_instructions="",
            get_status=lambda: SimpleNamespace(value="available"),
        )

    tools = {tool.name: tool for tool in [
        configure_tool("seedance_ark", "video_generation"),
        configure_tool("heygen_avatar", "avatar"),
        configure_tool("new_video_adapter", "video_generation"),
        configure_tool("pexels_video", "video_generation"),
        configure_tool("video_compose", "video_post"),
    ]}
    registry = SimpleNamespace(discover=lambda: None, list_all=tools.keys, get=tools.get)
    monkeypatch.setitem(sys.modules, "tools.tool_registry", SimpleNamespace(registry=registry))
    monkeypatch.setattr(sys, "argv", ["worker.py", str(tmp_path)])
    monkeypatch.setattr(sys, "path", sys.path.copy())
    for name in ("seedance_ark", "heygen_avatar", "new_video_adapter"):
        tools[name].get_status = lambda: pytest.fail("disallowed provider was probed")
        tools[name].execute = lambda _: pytest.fail("disallowed provider was called")
        for op in ("run", "info"):
            with pytest.raises(ValueError, match="content.video.create"):
                worker.run({"op": op, "key": name, "settings": {"model": "other"}})
    rows = {row["key"]: row for row in worker.run({"op": "catalog"})}
    assert set(rows) == {"pexels_video", "video_compose"}
    assert rows["pexels_video"]["capability"] == "clip_retrieval"
    assert rows["video_compose"]["executable"]


def test_project_video_stage_resolves_account_tool_for_new_and_existing_projects(project):
    project_file = director.runtime.STORE / "projects" / project / "project.json"
    original = director.get_project(project)
    original["stages"][0]["tools"] = ["video_selector", "video_compose", "heygen_avatar"]
    director._save(project_file, original)
    assert director.get_project(project)["stages"][0]["tools"] == [
        "content.video.create", "video_compose",
    ]
    pipeline_file = director._guides()["pipeline:documentary-montage"]
    pipeline_file.write_text("stages:\n  - name: video\n    tools_available: [seedance_video, pexels_video]\n")
    new = director.create_project("新项目", "剪辑")
    assert new["stages"][0]["tools"] == ["content.video.create", "pexels_video"]
