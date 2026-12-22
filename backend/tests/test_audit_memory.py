from __future__ import annotations

from datetime import timedelta

from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from app.main import create_app
from app.services.audit import MemoryAuditService
from tests.conftest import make_settings
from tests.helpers import register, upload


async def test_memory_audit_service_logs_lists_paginates_and_deletes(tmp_path):
    service = MemoryAuditService(make_settings(tmp_path))
    await service.startup()
    assert await service.ping() is True

    for index in range(3):
        await service.log(
            user_id="user-1",
            action=f"test.event{index}",
            metadata={"n": index},
            ip_address="127.0.0.1",
        )
    await service.log(user_id="user-2", action="other.user")

    items, total = await service.list_events(user_id="user-1", limit=2, offset=0)
    assert total == 3
    assert [item["action"] for item in items] == ["test.event2", "test.event1"]
    assert set(items[0]) == {"id", "action", "resource_type", "resource_id", "metadata", "ip_hash", "created_at"}
    assert items[0]["metadata"] == {"n": 2}
    assert items[0]["ip_hash"] is not None

    rest, total = await service.list_events(user_id="user-1", limit=2, offset=2)
    assert total == 3
    assert [item["action"] for item in rest] == ["test.event0"]

    await service.delete_user("user-1")
    assert await service.list_events(user_id="user-1", limit=10, offset=0) == ([], 0)
    assert (await service.list_events(user_id="user-2", limit=10, offset=0))[1] == 1
    await service.close()


async def test_memory_audit_prunes_expired_events(tmp_path):
    service = MemoryAuditService(make_settings(tmp_path))
    await service.startup()
    await service.log(user_id="user-1", action="old.event")
    service._events[0]["expires_at"] = service._events[0]["created_at"] - timedelta(seconds=1)

    assert await service.list_events(user_id="user-1", limit=10, offset=0) == ([], 0)


async def test_app_runs_with_memory_audit_backend(tmp_path):
    settings = make_settings(tmp_path, audit_backend="memory")
    application = create_app(settings)
    async with LifespanManager(application):
        async with AsyncClient(transport=ASGITransport(app=application), base_url="http://testserver") as client:
            registered = await register(
                client,
                name="Local Tester",
                email="local@example.com",
                password="Correct-Horse-7-Battery!",
            )
            headers = registered["headers"]
            assert (await upload(client, headers)).status_code == 201

            feed = await client.get("/api/v1/activity?limit=10&offset=0", headers=headers)
            assert feed.status_code == 200, feed.text
            actions = [item["action"] for item in feed.json()["items"]]
            assert actions[:2] == ["file.uploaded", "user.registered"]

            ready = await client.get("/health/ready")
            assert ready.status_code == 200
            assert ready.json()["checks"]["audit_store"] == "ok"
