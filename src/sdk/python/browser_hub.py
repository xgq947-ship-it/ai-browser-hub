from __future__ import annotations

import json
import os
import sys
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


class BrowserHubError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def hub_home() -> Path:
    override = os.environ.get("AI_BROWSER_HUB_HOME", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "SankaiAI" / "AI Browser Hub"
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "SankaiAI" / "AI Browser Hub"
    base = Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local" / "share"))
    return base / "sankaiai" / "ai-browser-hub"


class BrowserHubClient:
    """连接已由桌面宿主启动的本机 Hub；不读取或导出站点凭证。"""

    def __init__(self, home: Path | None = None, timeout: float = 35.0):
        self.home = home or hub_home()
        self.timeout = timeout

    def _state(self) -> dict[str, Any]:
        try:
            state = json.loads((self.home / "runtime" / "hub-state.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise BrowserHubError("HUB_NOT_RUNNING", "共享浏览器服务尚未启动，请重新打开应用。") from exc
        if not isinstance(state, dict) or not state.get("port") or not state.get("token"):
            raise BrowserHubError("HUB_STATE_INVALID", "共享浏览器状态无效，请重新打开应用。")
        return state

    def rpc(self, method: str, params: dict[str, Any] | None = None) -> Any:
        state = self._state()
        body = json.dumps({"method": method, "params": params or {}}, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            f"http://127.0.0.1:{int(state['port'])}/rpc",
            data=body,
            headers={
                "authorization": f"Bearer {state['token']}",
                "content-type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except (OSError, urllib.error.URLError, ValueError) as exc:
            raise BrowserHubError("HUB_UNAVAILABLE", "无法连接共享浏览器服务，请重新打开应用。") from exc
        if payload.get("ok") is not True:
            error = payload.get("error") if isinstance(payload.get("error"), dict) else {}
            raise BrowserHubError(
                str(error.get("code") or "HUB_ERROR"),
                str(error.get("message") or "共享浏览器请求失败。"),
            )
        return payload.get("result")

    def acquire(
        self,
        *,
        app_id: str,
        task_id: str,
        provider: str = "browser",
        page_key: str | None = None,
        url: str = "about:blank",
        ttl_ms: int = 120_000,
    ) -> "BrowserLease":
        result = self.rpc("browser.acquire", {
            "appId": app_id,
            "taskId": task_id,
            "provider": provider,
            "pageKey": page_key,
            "clientPid": os.getpid(),
            "url": url,
            "ttlMs": ttl_ms,
        })
        queued_lease_id = ""
        try:
            while (
                isinstance(result, dict)
                and isinstance(result.get("pageClaim"), dict)
                and result["pageClaim"].get("granted") is False
            ):
                lease = result.get("lease") if isinstance(result.get("lease"), dict) else {}
                queued_lease_id = str(lease.get("leaseId") or "")
                if not queued_lease_id:
                    raise BrowserHubError("HUB_RESPONSE_INVALID", "共享浏览器没有返回有效租约。")
                claimed = self.rpc("page.claim", {"leaseId": queued_lease_id, "waitMs": 20_000})
                if isinstance(claimed, dict) and claimed.get("released"):
                    raise BrowserHubError("LEASE_NOT_FOUND", "浏览器租约在页面排队期间失效，请重新获取。")
                if isinstance(claimed, dict) and claimed.get("granted"):
                    result["page"] = claimed.get("page")
                    result["pageClaim"] = {"granted": True, "position": 0}
                    break
                self.rpc("browser.heartbeat", {"leaseId": queued_lease_id})
        except BrowserHubError:
            if queued_lease_id:
                try:
                    self.rpc("browser.release", {"leaseId": queued_lease_id})
                except BrowserHubError:
                    pass
            raise
        lease = result.get("lease") if isinstance(result, dict) else {}
        browser = result.get("browser") if isinstance(result, dict) else {}
        page = result.get("page") if isinstance(result, dict) else None
        lease_id = str(lease.get("leaseId") or "")
        endpoint = str(browser.get("cdpEndpoint") or "")
        if not lease_id or not endpoint:
            raise BrowserHubError("HUB_RESPONSE_INVALID", "共享浏览器没有返回有效租约。")
        reusable = str(page.get("targetId")) if isinstance(page, dict) and page.get("targetId") else None
        return BrowserLease(
            client=self,
            lease_id=lease_id,
            cdp_endpoint=endpoint,
            browser_pid=int(browser["pid"]) if browser.get("pid") else None,
            reusable_target_id=reusable,
        ).start()

    def status(self) -> dict[str, Any]:
        result = self.rpc("browser.status")
        return result if isinstance(result, dict) else {}

    def open_login(self, url: str) -> dict[str, Any]:
        result = self.rpc("auth.openLogin", {"url": url})
        return result if isinstance(result, dict) else {}


@dataclass
class BrowserLease:
    """`reusable_target_id` 非空时附着到该托管标签，再调用 register_page 确认归属；
    另开新标签会让 Hub 回收保温页，标签数就不再稳定。"""

    client: BrowserHubClient
    lease_id: str
    cdp_endpoint: str
    browser_pid: int | None
    reusable_target_id: str | None = None
    _stop: threading.Event = field(default_factory=threading.Event, init=False, repr=False)
    _thread: threading.Thread | None = field(default=None, init=False, repr=False)
    _released: bool = field(default=False, init=False, repr=False)

    def start(self) -> "BrowserLease":
        self._thread = threading.Thread(target=self._heartbeat, name="ai-browser-hub-heartbeat", daemon=True)
        self._thread.start()
        return self

    def _heartbeat(self) -> None:
        while not self._stop.wait(25.0):
            try:
                self.client.rpc("browser.heartbeat", {"leaseId": self.lease_id})
            except BrowserHubError:
                return

    def register_page(self, target_id: str) -> dict[str, Any]:
        result = self.client.rpc("page.register", {
            "leaseId": self.lease_id,
            "targetId": target_id,
        })
        return result if isinstance(result, dict) else {}

    def release(self) -> None:
        if self._released:
            return
        self._released = True
        self._stop.set()
        try:
            self.client.rpc("browser.release", {"leaseId": self.lease_id})
        except BrowserHubError:
            pass

    def __enter__(self) -> "BrowserLease":
        return self

    def __exit__(self, *_: object) -> None:
        self.release()
