"""Chrome DevTools Protocol bridge for the betPawa Aviator dashboard.

Run: python bridge.py
Starts (or attaches to) Chrome with remote debugging on port 9222 using a
persistent profile in ./chrome-profile, and exposes a local JSON API on 8074
so the dashboard at http://localhost:8074 can inspect and control the game.

No credentials are read or stored by this script — you log in directly in the
Chrome window it opens.
"""

import asyncio
import base64
import json
import struct
import subprocess
import threading
import time
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import websockets

ROOT = Path(__file__).resolve().parent
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
PROFILE = ROOT / "chrome-profile"
DEBUG_PORT = 9222
API_PORT = 8074
BETPAWA_URL = "https://www.betpawa.ug/casino/game/3187?redirectBack=%2Fcasino"
SELECTORS_FILE = ROOT / "selectors.json"
INSPECT_FILE = ROOT / "inspect.json"
STATE_FILE = ROOT / "state.json"

def decode_game_frame(payload):
    """Decode Spribe Aviator binary WS frames: multiplier ticks and crashX."""
    try:
        raw = base64.b64decode(payload)
    except Exception:
        return None
    # Crash message: 00 06 "crashX" 07 <big-endian double>
    key = b"\x00\x06crashX\x07"
    if key in raw:
        i = raw.index(key) + len(key)
        if i + 8 <= len(raw):
            val = struct.unpack_from(">d", raw, i)[0]
            if 1.0 <= val < 100000:
                return {"type": "crash", "crash": round(val, 4)}
    # Tick message: 00 01 78 07 <big-endian double>
    key = b"\x00\x01x\x07"
    if key in raw:
        i = raw.index(key) + len(key)
        if i + 8 <= len(raw):
            val = struct.unpack_from(">d", raw, i)[0]
            if 0.0 <= val < 100000:
                return {"type": "tick", "multiplier": round(val, 4)}
    return None


DISCOVERY_JS = r"""
(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  };
  const desc = (el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || '',
    name: el.getAttribute('name') || '',
    type: el.getAttribute('type') || '',
    placeholder: el.getAttribute('placeholder') || '',
    aria: el.getAttribute('aria-label') || '',
    cls: (el.className && typeof el.className === 'string') ? el.className.slice(0, 120) : '',
    text: (el.innerText || el.value || '').trim().slice(0, 80),
    value: el.value !== undefined ? String(el.value).slice(0, 60) : '',
    checked: el.checked === undefined ? null : el.checked,
    disabled: !!el.disabled,
    rect: (() => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })()
  });
  const inputs = [...document.querySelectorAll('input, select')].filter(vis).map(desc);
  const buttons = [...document.querySelectorAll('button, [role=button], a.btn')].filter(vis).map(desc);
  const frames = [...document.querySelectorAll('iframe')].map(f => ({ src: f.src, id: f.id, name: f.name }));
  return {
    url: location.href,
    title: document.title,
    text: (document.body && document.body.innerText || '').slice(0, 4000),
    inputs, buttons, frames
  };
})()
"""


class CDP:
    """Minimal async CDP client connected to the browser-level websocket."""

    def __init__(self, ws_url):
        self.ws_url = ws_url
        self.ws = None
        self.id = 0
        self.pending = {}
        self.events = []
        self.reader = None
        self.lock = asyncio.Lock()

    async def connect(self):
        self.ws = await websockets.connect(self.ws_url, max_size=20 * 1024 * 1024)
        self.reader = asyncio.create_task(self._read())

    async def _read(self):
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                if "id" in msg:
                    fut = self.pending.pop(msg["id"], None)
                    if fut and not fut.done():
                        fut.set_result(msg)
                else:
                    self.events.append(msg)
                    if len(self.events) > 400:
                        del self.events[:200]
        except Exception as exc:
            for fut in self.pending.values():
                if not fut.done():
                    fut.set_exception(exc)
            self.pending.clear()

    async def call(self, method, params=None, session_id=None):
        async with self.lock:
            self.id += 1
            mid = self.id
            payload = {"id": mid, "method": method, "params": params or {}}
            if session_id:
                payload["sessionId"] = session_id
            fut = asyncio.get_running_loop().create_future()
            self.pending[mid] = fut
            await self.ws.send(json.dumps(payload))
            res = await asyncio.wait_for(fut, timeout=12)
            if "error" in res:
                raise RuntimeError(f"{method}: {res['error']}")
            return res.get("result", {})

    async def close(self):
        if self.reader:
            self.reader.cancel()
        if self.ws:
            await self.ws.close()


class BridgeState:
    def __init__(self):
        self.loop = asyncio.new_event_loop()
        self.cdp = None
        self.sessions = {}       # targetId -> sessionId
        self.targets = {}        # targetId -> target info
        self.last_inspect = None
        self.ws_frames = []
        self.game_events = []
        self.live = {"multiplier": 0, "crash": None, "lastCrash": None, "phase": "waiting", "updatedAt": 0, "crashSeq": 0}
        self.last_error = None
        self.op_lock = threading.Lock()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()

    def run(self, coro):
        with self.op_lock:
            return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout=20)

    async def _connect(self):
        if self.cdp:
            try:
                await self.cdp.call("Browser.getVersion")
                return
            except Exception:
                await self.cdp.close()
                self.cdp = None
        version = json.loads(
            urllib.request.urlopen(f"http://127.0.0.1:{DEBUG_PORT}/json/version", timeout=3).read()
        )
        self.cdp = CDP(version["webSocketDebuggerUrl"])
        await self.cdp.connect()
        await self.cdp.call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True})
        self.sessions.clear()
        self.targets.clear()

    async def _attach_one(self, tid):
        """(Re)attach a page/iframe target and enable WebSocket frame tracking."""
        res = await self.cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True})
        sid = res.get("sessionId")
        if sid:
            self.sessions[tid] = sid
            try:
                await self.cdp.call("Network.enable", {}, sid)
            except Exception:
                pass
        return sid

    async def _attach_targets(self):
        await self._connect()
        raw = json.loads(
            urllib.request.urlopen(f"http://127.0.0.1:{DEBUG_PORT}/json/list", timeout=3).read()
        )
        live_ids = {t["id"] for t in raw}
        # Chrome drops old sessions when the game iframe reloads; forget them.
        for tid in list(self.sessions):
            if tid not in live_ids:
                self.sessions.pop(tid, None)
        self.targets = {t["id"]: t for t in raw}
        for t in raw:
            tid = t["id"]
            if t.get("type") in ("page", "iframe") and tid not in self.sessions:
                try:
                    await self._attach_one(tid)
                except Exception:
                    pass
        self._drain_events()

    def _drain_events(self):
        """Process queued CDP websocket frames into exact live multiplier/crash state."""
        for ev in self.cdp.events:
            if ev.get("method") == "Network.webSocketFrameReceived":
                params = ev.get("params", {})
                data = params.get("response", {}).get("payloadData", "")
                if data and len(self.ws_frames) < 200:
                    self.ws_frames.append({
                        "sessionId": ev.get("sessionId"),
                        "ts": round(time.time(), 2),
                        "data": data[:3000],
                    })
                parsed = decode_game_frame(data)
                if parsed:
                    parsed["ts"] = round(time.time(), 3)
                    self.game_events.append(parsed)
                    if parsed["type"] == "tick":
                        m = parsed["multiplier"]
                        if self.live["phase"] == "crashed" or m < self.live["multiplier"] - 0.05:
                            self.live["multiplier"] = m
                            self.live["crash"] = None
                        else:
                            self.live["multiplier"] = max(self.live["multiplier"], m)
                        self.live["phase"] = "flying" if m > 1.0 else "waiting"
                        self.live["updatedAt"] = parsed["ts"]
                    elif parsed["type"] == "crash":
                        c = parsed["crash"]
                        self.live["crash"] = c
                        self.live["lastCrash"] = c
                        self.live["multiplier"] = c
                        self.live["phase"] = "crashed"
                        self.live["crashSeq"] += 1
                        self.live["updatedAt"] = parsed["ts"]
        self.cdp.events.clear()
        if len(self.ws_frames) > 120:
            self.ws_frames = self.ws_frames[-120:]
        if len(self.game_events) > 300:
            self.game_events = self.game_events[-150:]

    async def _drain(self):
        if not self.cdp:
            await self._attach_targets()
            return
        try:
            await self.cdp.call("Browser.getVersion")
        except Exception:
            await self._attach_targets()
            return
        self._drain_events()

    async def _eval_target(self, tid, expression, retry=True):
        """Evaluate JS on a target; recover automatically from stale CDP sessions."""
        await self._attach_targets()
        sid = self.sessions.get(tid)
        if not sid:
            sid = await self._attach_one(tid)
        try:
            res = await self.cdp.call(
                "Runtime.evaluate",
                {"expression": expression, "returnByValue": True, "awaitPromise": True},
                sid,
            )
        except Exception as exc:
            self.last_error = str(exc)
            if retry and ("-32001" in str(exc) or "Session with given id not found" in str(exc)):
                self.sessions.pop(tid, None)
                return await self._eval_target(tid, expression, retry=False)
            raise
        if "exceptionDetails" in res:
            raise RuntimeError(json.dumps(res["exceptionDetails"])[:500])
        self.last_error = None
        return res.get("result", {}).get("value")

    async def _inspect(self):
        await self._attach_targets()
        results = []
        for tid, info in list(self.targets.items()):
            url = info.get("url", "")
            if info.get("type") not in ("page", "iframe"):
                continue
            if not any(k in url.lower() for k in ("betpawa", "spribe", "aviator", "game")):
                continue
            try:
                val = await self._eval_target(tid, DISCOVERY_JS)
                if val:
                    val["targetId"] = tid
                    val["cdpSessionId"] = self.sessions.get(tid)
                    results.append(val)
            except Exception as exc:
                self.last_error = str(exc)
        payload = {"inspectedAt": time.time(), "targets": results}
        INSPECT_FILE.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        self.last_inspect = payload
        return payload

    async def _eval(self, sid, expression):
        await self._attach_targets()
        # Resolve the session id to a live target; re-attach if Chrome replaced it.
        tid = next((k for k, v in self.sessions.items() if v == sid), None)
        if not tid:
            # Cached inspect.json session ids expire on iframe reload. Match by targetId
            # first, then fall back to the live Aviator iframe / game page.
            cached_tid = None
            try:
                cached = json.loads(INSPECT_FILE.read_text(encoding="utf-8"))
                for t in cached.get("targets", []):
                    if t.get("cdpSessionId") == sid:
                        cached_tid = t.get("targetId")
                        break
            except (ValueError, OSError):
                pass
            if cached_tid and cached_tid in self.targets:
                tid = cached_tid
            else:
                tid = next((k for k, t in self.targets.items() if "spribegaming" in t.get("url", "")), None)
                if not tid:
                    tid = next((k for k, t in self.targets.items() if "betpawa" in t.get("url", "")), None)
        if tid:
            return await self._eval_target(tid, expression)
        raise RuntimeError("No live Aviator target found; reload the game page")

    def status(self):
        try:
            self.run(self._attach_targets())
            return {
                "connected": True,
                "debugPort": DEBUG_PORT,
                "chrome": CHROME if Path(CHROME).exists() else None,
                "targets": [
                    {"id": t["id"], "type": t.get("type"), "url": t.get("url"), "title": t.get("title")}
                    for t in self.targets.values()
                    if t.get("type") in ("page", "iframe")
                ],
                "attached": len(self.sessions),
                "wsFrames": len(self.ws_frames),
                "inspected": self.last_inspect is not None,
                "error": self.last_error,
            }
        except Exception as exc:
            self.last_error = str(exc)
            return {"connected": False, "debugPort": DEBUG_PORT, "error": str(exc)}

    def inspect(self):
        return self.run(self._inspect())

    def evaluate(self, sid, expression):
        return self.run(self._eval(sid, expression))


STATE = BridgeState()


def launch_chrome():
    if not Path(CHROME).exists():
        return {"ok": False, "error": f"Chrome not found at {CHROME}"}
    PROFILE.mkdir(parents=True, exist_ok=True)
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{DEBUG_PORT}/json/version", timeout=1)
        already = True
    except Exception:
        already = False
    if not already:
        subprocess.Popen([
            CHROME,
            f"--remote-debugging-port={DEBUG_PORT}",
            f"--user-data-dir={PROFILE}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-features=Translate",
            BETPAWA_URL,
        ])
        for _ in range(30):
            time.sleep(0.4)
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{DEBUG_PORT}/json/version", timeout=1)
                break
            except Exception:
                pass
    return {"ok": True, "alreadyRunning": already, "url": BETPAWA_URL, "status": STATE.status()}


class BridgeServer(ThreadingHTTPServer):
    # Avoid two bridge instances silently sharing port 8074 on Windows.
    allow_reuse_address = False


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        print(f"[bridge] {fmt % args}")

    def _send(self, code, data):
        body = json.dumps(data).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length", "0"))
        return json.loads(self.rfile.read(n).decode("utf-8")) if n else {}

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        route = self.path.split("?")[0]
        if route == "/api/status":
            self._send(200, STATE.status())
        elif route == "/api/inspect":
            self._send(200, STATE.last_inspect or {"inspected": False, "hint": "POST /api/inspect first"})
        elif route == "/api/frames":
            self._send(200, {"frames": STATE.ws_frames[-60:]})
        elif route == "/api/live":
            STATE.run(STATE._drain())
            self._send(200, STATE.live)
        elif route == "/api/selectors":
            data = json.loads(SELECTORS_FILE.read_text(encoding="utf-8")) if SELECTORS_FILE.exists() else {}
            self._send(200, data)
        elif route == "/api/state":
            if STATE_FILE.exists():
                try:
                    self._send(200, json.loads(STATE_FILE.read_text(encoding="utf-8")))
                    return
                except (ValueError, OSError):
                    pass
            self._send(200, {})
        elif route == "/":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write((ROOT / "index.html").read_bytes())
        else:
            super().do_GET()

    def do_POST(self):
        route = self.path.split("?")[0]
        try:
            body = self._body()
            if route == "/api/launch":
                self._send(200, launch_chrome())
            elif route == "/api/inspect":
                self._send(200, {"ok": True, "result": STATE.inspect()})
            elif route == "/api/eval":
                self._send(200, {"ok": True, "value": STATE.evaluate(body["sessionId"], body["expression"])})
            elif route == "/api/selectors":
                SELECTORS_FILE.write_text(json.dumps(body, indent=2), encoding="utf-8")
                self._send(200, {"ok": True})
            elif route == "/api/state":
                STATE_FILE.write_text(json.dumps(body, separators=(",", ":")), encoding="utf-8")
                self._send(200, {"ok": True})
            else:
                self._send(404, {"error": "not found"})
        except Exception as exc:
            STATE.last_error = str(exc)
            self._send(500, {"ok": False, "error": str(exc)})


if __name__ == "__main__":
    print(f"Dashboard + Chrome bridge running at http://localhost:{API_PORT}  (Chrome debug port {DEBUG_PORT})")
    # Launch the persistent betPawa Chrome window immediately so live data appears on open
    launch = launch_chrome()
    if not launch.get("ok"):
        print("Chrome launch failed:", launch.get("error"))
    srv = BridgeServer(("127.0.0.1", API_PORT), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping bridge...")
        srv.server_close()
