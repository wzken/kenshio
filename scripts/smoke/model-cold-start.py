#!/usr/bin/env python3
"""Measure a fresh Kenshio instance against its configured OpenAI-compatible models."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


FETCH_PROBE = r"""
const { setTimeout: delay } = require('node:timers/promises');
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).split('?')[0].endsWith('/embeddings') || typeof init?.body !== 'string') {
    return originalFetch(url, init);
  }
  const started = performance.now();
  const { input, model } = JSON.parse(init.body);
  const label = JSON.stringify(input).includes('coldstartdelay') ? 'delay' : 'upstream';
  const report = (data) => console.log('cold-start-embedding ' + JSON.stringify({
    label, model, elapsedMs: Math.round(performance.now() - started), ...data,
  }));
  try {
    if (label === 'delay') await delay(5000, undefined, { signal: init.signal });
    const response = await originalFetch(url, init);
    const headersMs = Math.round(performance.now() - started);
    const readJson = response.json.bind(response);
    response.json = async () => {
      const result = await readJson();
      report({ headersMs, status: response.status });
      return result;
    };
    if (!response.ok) report({ headersMs, status: response.status });
    return response;
  } catch (error) {
    report({ aborted: init.signal?.aborted === true });
    throw error;
  }
};
"""

WEBCHAT = "/api/ext/ext-webchat"
SCOPE = "webchat:private:web-guest"
TERM = "zirconlantern"


def emit(phase, **fields):
    print(json.dumps({"phase": phase, **fields}), flush=True)


def elapsed(start):
    return round((time.monotonic() - start) * 1000, 1)


def docker(*args, **options):
    return subprocess.run(["docker", *args], text=True, capture_output=True, **options)


class Client:
    def __init__(self, port):
        self.origin = f"http://127.0.0.1:{port}"
        self.token = ""
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def open(self, path, body=None, timeout=15):
        headers = {"Origin": self.origin, "X-Kenshio-Token": self.token}
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode()
        try:
            return self.opener.open(urllib.request.Request(self.origin + path, payload, headers), timeout=timeout)
        except urllib.error.HTTPError as error:
            message = error.read().decode(errors="replace")[:200]
            raise RuntimeError(f"{path} returned HTTP {error.code}: {message}") from None

    def request(self, path, body=None, timeout=15):
        with self.open(path, body, timeout) as response:
            return json.load(response)

    def wait_ready(self):
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            try:
                self.request("/api/auth/status", timeout=2)
                return
            except (OSError, RuntimeError):
                time.sleep(0.2)
        raise RuntimeError("Isolated WebUI did not start")

    def recall(self, phase, query, claim_id=None, report=True):
        start = time.monotonic()
        result = self.request("/api/cognitive/recall-sandbox", {"scopeKey": SCOPE, "text": query})
        fields = {
            "requestMs": elapsed(start),
            "embeddingAvailable": result["embeddingAvailable"],
            "lookupMs": result["debug"]["ms"],
            "claimPaths": next((hit["paths"] for hit in result["hits"] if hit["atomId"] == claim_id), []),
        }
        if report:
            emit(phase, **fields)
        return fields

    def chat(self, phase):
        session = f"private:cold-start-{phase}"
        prompt = f"Reply in a short sentence containing the synthetic word {TERM}. Sample {phase}."
        opened = threading.Event()
        stopping = threading.Event()
        deadline = time.monotonic() + 70

        def stream():
            first_delta = None
            with self.open(f"{WEBCHAT}/stream/{session}", timeout=20) as response:
                event = ""
                for raw in response:
                    if stopping.is_set() or time.monotonic() >= deadline:
                        return first_delta
                    line = raw.decode().strip()
                    if line.startswith("event: "):
                        event = line[7:]
                    elif line.startswith("data: "):
                        data = json.loads(line[6:])
                        if event == "ready":
                            opened.set()
                        elif event == "delta" and data.get("text") and first_delta is None:
                            first_delta = elapsed(start)
                        elif event in ("done", "failed"):
                            return first_delta
            return first_delta

        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(stream)
            try:
                if not opened.wait(5):
                    if pending.done():
                        pending.result()
                    raise RuntimeError("WebChat SSE stream did not become ready")
                start = time.monotonic()
                sent = self.request(f"{WEBCHAT}/send", {"sessionId": session, "text": prompt, "skipMemory": True}, timeout=65)
                turn_ms = elapsed(start)
                first_delta = pending.result(timeout=max(0, deadline - time.monotonic()))
            finally:
                stopping.set()
        traces = self.request("/api/cognitive/traces?" + urllib.parse.urlencode({"q": prompt, "limit": 1}))["items"]
        trace = traces[0] if traces else {}
        params = trace.get("parameters", {})
        emit(phase, firstTextDeltaMs=first_delta, providerTtftMs=params.get("ttftMs"), turnMs=turn_ms,
             workingMemoryMs=params.get("timings", {}).get("compile_working_memory"), outcome=trace.get("outcome"),
             replies=len(sent.get("replies", [])))
        return sent.get("ok") and sent.get("replies") and (first_delta is not None or params.get("ttftMs") is not None)


def exercise(client, password):
    client.wait_ready()
    client.token = client.request("/api/auth/login", {"password": password})["token"]
    client.recall("first_recall_empty_ledger", TERM)
    claim = client.request("/api/cognitive/claims", {
        "scopeKey": SCOPE, "visibility": "public", "content": f"The synthetic {TERM} is purple.",
    })["atom"]["id"]
    deadline = time.monotonic() + 12
    while True:
        ready = client.recall("fixture_readiness", TERM, claim, report=False)
        if {"fts", "hot"} <= set(ready["claimPaths"]):
            break
        if time.monotonic() >= deadline:
            emit("fixture_readiness", **ready)
            raise RuntimeError("Seeded public claim did not appear through both FTS and hot vector lookup")
        time.sleep(0.4)
    warm = client.recall("warm_recall", TERM, claim)
    delayed = client.recall("injected_embedding_timeout", TERM + " coldstartdelay", claim)
    recovery = client.recall("recovered_recall", TERM, claim)
    first_chat = client.chat("first_chat")
    warm_chat = client.chat("warm_chat")
    expected_paths = {"fts", "hot"}
    assert all(result["embeddingAvailable"] and expected_paths <= set(result["claimPaths"])
               for result in (warm, recovery)), "Warm/recovered recall did not include FTS and hot vector paths"
    assert not delayed["embeddingAvailable"] and "fts" in delayed["claimPaths"] and "hot" not in delayed["claimPaths"], (
        "Injected timeout did not leave an FTS hit without an embedding"
    )
    assert first_chat and warm_chat, "Expected replies and measured TTFT for both WebChat turns"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", help="Locally available Kenshio bot image")
    parser.add_argument("model_data", type=Path, help="Source directory for endpoints.json and model-catalog.json")
    parser.add_argument("--port", type=int, default=15346)
    args = parser.parse_args()
    password = secrets.token_hex(20)
    name = "kenshio-model-cold-" + secrets.token_hex(5)

    with tempfile.TemporaryDirectory(prefix="kenshio-model-cold-") as directory:
        root = Path(directory).resolve()
        data = root / "data"
        plugins = root / "plugins"
        data.mkdir(mode=0o700)
        plugins.mkdir(mode=0o700)
        for filename in ("endpoints.json", "model-catalog.json"):
            source = args.model_data / filename
            if filename == "endpoints.json" or source.is_file():
                target = data / filename
                shutil.copyfile(source, target)
                target.chmod(0o600)
                os.chown(target, 1000, 1000)
        for folder in (data, plugins):
            os.chown(folder, 1000, 1000)
        probe = root / "embed-probe.cjs"
        probe.write_text(FETCH_PROBE, encoding="utf-8")
        probe.chmod(0o444)

        # `run` can create the container before failing to publish its port.
        # The random name is unique to this invocation and is cleaned in either case.
        try:
            launched = docker("run", "--detach", "--pull=never", "--name", name, "--user", "1000:1000",
                              "--publish", f"127.0.0.1:{args.port}:5340", "--env", "KENSHIO_WEBUI_PASSWORD",
                              "--env", "KENSHIO_WEBUI_HOST=0.0.0.0", "--env", "KENSHIO_LOCAL_SANDBOX=0",
                              "--env", "KENSHIO_BOOT_STATE_PATH=/app/data/boot-state.json",
                              "--env", "NODE_OPTIONS=--require=/app/data/embed-probe.cjs",
                              "--volume", f"{data}:/app/data", "--volume", f"{plugins}:/app/plugins",
                              "--volume", f"{probe}:/app/data/embed-probe.cjs:ro", args.image,
                              env={**os.environ, "KENSHIO_WEBUI_PASSWORD": password}, timeout=30)
            if launched.returncode:
                raise RuntimeError(launched.stderr.strip())
            exercise(Client(args.port), password)
        finally:
            try:
                logs = docker("logs", name, timeout=10)
                for line in (logs.stdout + logs.stderr).splitlines():
                    if line.startswith("cold-start-embedding "):
                        emit("embedding_http", **json.loads(line.removeprefix("cold-start-embedding ")))
                    if "本轮降级纯 FTS" in line:
                        emit("embedding_fallback_logged", timeout='"timedOut":true' in line.replace(" ", ""))
            finally:
                docker("rm", "--force", "--volumes", name, timeout=15)


if __name__ == "__main__":
    main()
