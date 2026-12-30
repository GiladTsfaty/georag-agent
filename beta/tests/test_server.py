"""The beta server's promises, tested without the graph or any network: fake AI clients record which key and model
each call would use.

Run from beta/:  python -m pytest tests -q
"""
import logging
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server  # noqa: E402

KEY_A = "sk-or-v1-aaaaaaaaaaaaaaaaaaaa"
KEY_B = "sk-or-v1-bbbbbbbbbbbbbbbbbbbb"
FREE = "sk-or-v1-freefreefreefreefree"


class FakeClient:
    def __init__(self, key, model, max_tokens=None):
        self.key, self.model, self.max_tokens = key, model, max_tokens

    def model_copy(self, update=None):
        return FakeClient(self.key, self.model, (update or {}).get("max_tokens", self.max_tokens))

    def with_fallbacks(self, rest, exceptions_to_handle=()):
        return FakeChain([self, *rest])


class FakeChain:
    def __init__(self, clients):
        self.clients = clients


def parts(llm):
    clients = llm.clients if isinstance(llm, FakeChain) else [llm]
    return [c.key for c in clients], [c.model for c in clients]


def caps(llm):
    return {c.max_tokens for c in (llm.clients if isinstance(llm, FakeChain) else [llm])}


class FakeResult:
    def __init__(self, question):
        self.question = question

    def model_dump(self, **kw):
        return {"answer": f"answer to {self.question}", "meta": {"model": "fake", "cost_usd": 0.001},
                "geo_locations": [], "status": "answered"}


@pytest.fixture
def calls(monkeypatch):
    """Every pipeline run, with the keys and models its clients got and what the box check received."""
    seen = []

    def fake_run(question, gi, llm, area=None, history=None, map_radius_m=None, deep_llm=None):
        record = {"question": question, "llm": parts(llm), "deep": parts(deep_llm), "history": history, "caps": caps(llm)}
        server.topic_check.check("plan", "ret", gi, llm)   # what pipeline.run does: goes through the beta's wrapper
        record["check_llm"] = check_got[-1]
        if "slow" in question:
            time.sleep(0.2)
        if "stuck" in question:
            time.sleep(0.6)
        if "boom" in question:
            raise RuntimeError(f"failed with {llm.clients[0].key if isinstance(llm, FakeChain) else llm.key}")
        if "agent-error" in question:
            raise server.agent.LLMError(f"upstream said no for {KEY_A}")
        seen.append(record)
        return {"result": FakeResult(question)}

    check_got = []
    monkeypatch.setattr(server, "_agent_check", lambda plan, ret, gi, llm: check_got.append(llm) or ret)
    monkeypatch.setattr(server.agent, "_client", FakeClient)
    monkeypatch.setattr(server.pipeline, "run", fake_run)
    monkeypatch.setattr(server.georag_agent, "get_graph", lambda: "graph")
    monkeypatch.setattr(server, "FREE_KEY", FREE)
    monkeypatch.setattr(server, "counter", server.Counter())
    monkeypatch.setattr(server, "free_requests_left", lambda: 1000)
    monkeypatch.setattr(server, "_load_error", None)
    server._ready.set()
    return seen


@pytest.fixture
def client():
    return TestClient(server.app)   # not as a context manager: the real graph isn't loaded


def ask(client, question="Who attacked the Crimean Bridge?", key=None, **body):
    headers = {"X-OpenRouter-Key": key} if key else {}
    return client.post("/api/ask", json={"question": question, **body}, headers=headers)


def test_own_key_pays_for_every_call_and_digs_deeper_on_haiku(client, calls):
    r = ask(client, key=KEY_A)
    assert r.status_code == 200 and r.json()["mode"] == "own"
    keys, models = calls[0]["llm"]
    assert set(keys) == {KEY_A}
    assert models == [server.agent.MODEL]                           # Haiku only: no slow free fallback
    assert calls[0]["caps"] == {server.MAX_OUTPUT_TOKENS}           # OpenRouter holds back only what a call may cost
    assert calls[0]["deep"] == calls[0]["llm"]                      # dig deeper: the same model
    assert server.agent.DEEP_MODEL not in calls[0]["deep"][1]       # never Sonnet in the beta
    assert calls[0]["check_llm"] is not None                        # the box check may use the model


def test_no_key_runs_free_models_on_the_free_key_without_the_llm_check(client, calls):
    r = ask(client)
    assert r.status_code == 200 and r.json()["mode"] == "free"
    keys, models = calls[0]["llm"]
    assert set(keys) == {FREE} and models == server.FREE_MODELS
    assert calls[0]["caps"] == {server.MAX_OUTPUT_TOKENS}
    assert all(m.endswith(":free") or m == "openrouter/free" for m in models)
    assert calls[0]["check_llm"] is None                            # word rule only: free models allow 20 calls a minute


def test_the_environment_key_is_never_used(client, calls, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-environment-must-not-be-used")
    monkeypatch.setattr(server, "FREE_KEY", "")
    r = ask(client)
    assert r.status_code == 400 and "Free mode is off" in r.json()["error"]
    assert calls == []
    r = ask(client, key=KEY_B)
    assert set(calls[0]["llm"][0]) == {KEY_B}


def test_the_agent_fallback_to_the_environment_key_is_switched_off():
    assert "OPENROUTER_API_KEY" not in server.os.environ or server.os.environ["OPENROUTER_API_KEY"] == ""


def test_two_visitors_at_once_never_mix_keys(client, calls):
    results = {}

    def go(name, key):
        results[name] = ask(client, question=f"slow question from {name}", key=key)

    threads = [threading.Thread(target=go, args=(n, k)) for n, k in (("a", KEY_A), ("b", KEY_B), ("free", None))]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert all(r.status_code == 200 for r in results.values())
    by_question = {c["question"]: c for c in calls}
    assert set(by_question["slow question from a"]["llm"][0]) == {KEY_A}
    assert set(by_question["slow question from b"]["llm"][0]) == {KEY_B}
    assert set(by_question["slow question from free"]["llm"][0]) == {FREE}
    assert by_question["slow question from free"]["check_llm"] is None
    assert by_question["slow question from a"]["check_llm"] is not None


def test_a_key_never_shows_in_errors_or_logs(client, calls, caplog):
    caplog.set_level(logging.DEBUG)
    r = ask(client, question="boom", key=KEY_A)
    assert r.status_code == 500 and KEY_A not in r.text
    r = ask(client, question="agent-error", key=KEY_B)
    assert r.status_code == 502 and KEY_A not in r.text and "[key]" in r.text
    assert KEY_A not in caplog.text and KEY_B not in caplog.text


def test_a_malformed_key_is_refused(client, calls):
    r = ask(client, key="not-a-key")
    assert r.status_code == 400 and calls == []


def test_free_questions_per_visitor_per_day(client, calls, monkeypatch):
    monkeypatch.setattr(server, "FREE_PER_VISITOR_PER_DAY", 2)
    assert [ask(client).status_code for _ in range(3)] == [200, 200, 429]
    assert ask(client, key=KEY_A).status_code == 200                # an own key isn't limited by it
    status = client.get("/api/free-status").json()
    assert status["available"] is False and status["left_for_you_today"] == 0


def test_free_mode_stops_before_the_account_runs_dry(client, calls, monkeypatch):
    monkeypatch.setattr(server, "free_requests_left", lambda: server.FREE_RESERVE)
    r = ask(client)
    assert r.status_code == 429 and "whole site" in r.json()["error"] and calls == []


def test_history_is_cut_to_what_follow_ups_read(client, calls):
    turn = {"query": "q", "response": {"status": "answered", "answer": "x" * 5000, "meta": {"area": {"kind": "point"}, "model": "m"},
                                       "geo_locations": [{"number": 1, "id": "Kyiv", "label": "Kyiv", "shape": {"big": 1}, "sources": ["T"]}]}}
    r = ask(client, key=KEY_A, history=[turn] * 7)
    assert r.status_code == 200
    history = calls[0]["history"]
    assert len(history) == server.MAX_HISTORY_TURNS
    assert history[0]["response"] == {"status": "answered", "meta": {"area": {"kind": "point"}},
                                      "geo_locations": [{"number": 1, "id": "Kyiv", "label": "Kyiv"}]}


def test_feedback_is_capped(client, calls, monkeypatch, tmp_path):
    monkeypatch.setattr(server, "LOCAL_FEEDBACK", tmp_path / "feedback.jsonl")
    monkeypatch.setattr(server, "FEEDBACK_URL", "")
    assert client.post("/api/feedback", json={"rating": "up", "question": "q"}).status_code == 200
    assert client.post("/api/feedback", json={"comment": "a note without a rating"}).status_code == 200
    assert client.post("/api/feedback", json={"comment": "x" * 1001}).status_code == 422
    assert client.post("/api/feedback", json={}).status_code == 400
    monkeypatch.setattr(server, "FEEDBACK_PER_VISITOR_PER_DAY", 1)
    assert client.post("/api/feedback", json={"rating": "down"}).status_code == 429
    saved = (tmp_path / "feedback.jsonl").read_text(encoding="utf-8")
    assert '"rating": "up"' in saved and "None" not in saved          # an unset field is an empty cell, not "None"


def test_feedback_never_stores_a_key(client, calls, monkeypatch, tmp_path):
    monkeypatch.setattr(server, "LOCAL_FEEDBACK", tmp_path / "feedback.jsonl")
    monkeypatch.setattr(server, "FEEDBACK_URL", "")
    client.post("/api/feedback", json={"comment": f"my key is {KEY_A}"})
    assert KEY_A not in (tmp_path / "feedback.jsonl").read_text(encoding="utf-8")


def test_pages_forbid_outside_scripts_and_big_bodies(client, calls):
    r = client.get("/api/health")
    assert "script-src 'self'" in r.headers["content-security-policy"]
    r = client.post("/api/ask", content=b"x" * (server.MAX_BODY_BYTES + 1), headers={"content-type": "application/json"})
    assert r.status_code == 413


def test_the_box_check_sends_fewer_calls_at_once():
    assert server.topic_check.WORKERS == server.CHECK_AT_ONCE < 40


def test_a_stuck_question_is_given_up_and_its_free_slot_freed_when_it_really_ends(client, calls, monkeypatch):
    monkeypatch.setattr(server, "ANSWER_DEADLINE_S", 0.1)
    slots = threading.BoundedSemaphore(server.FREE_AT_ONCE)
    monkeypatch.setattr(server, "_free_slots", slots)
    r = ask(client, question="stuck question")
    assert r.status_code == 504 and "over 2 minutes" in r.json()["error"] and "own key" in r.json()["error"]
    assert slots._value == server.FREE_AT_ONCE - 1                  # still answering in the background
    time.sleep(1.0)
    assert slots._value == server.FREE_AT_ONCE
    assert ask(client, question="stuck again", key=KEY_A).status_code == 504
