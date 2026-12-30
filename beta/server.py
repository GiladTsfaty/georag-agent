"""ARGUS beta: the web server around the GeoRAG agent.

The agent is used as it is, from the team repo's AgentRag/ folder (AGENT_DIR). This file adds what a site
shared with strangers needs:

- Whose key pays. A visitor's own OpenRouter key comes in the X-OpenRouter-Key header with each question. It is
  used for that question's AI calls and then dropped: never stored, never logged. A question without a key runs
  on free models with the site's own key (ARGUS_FREE_KEY), which has a $0 credit limit, so it can't cost money.
  The agent's fallback to OPENROUTER_API_KEY is switched off: no other key is ever used.
- The beta's models. With the visitor's key: Claude Haiku (agent.MODEL) only, and "dig deeper" uses Haiku too (the
  team app uses Sonnet for it, and falls back to free models). Free: FREE_MODELS, tested on the agent's structured
  calls, then OpenRouter's free router.
- Every call is capped at MAX_OUTPUT_TOKENS. Without a cap OpenRouter holds back a call's largest possible cost
  (Haiku: 128k tokens, 6.4 cents) while it runs, and refuses calls (402) once a key's credit can't cover all the
  calls in flight: the box check's parallel calls failed on a key with $1.5 left.
- Each question has ANSWER_DEADLINE_S: a slow free model can keep a call open for minutes, and Modal ends a web
  request at 150 s.
- Free mode skips the box-question check step (topic_check): it makes 10-40 calls and free models allow 20 a
  minute. The check's word rule runs instead.
- Limits that keep one shared free server usable: free questions per visitor per day, questions per visitor per
  hour, two free questions at a time.

Run locally (from this folder):  python -m uvicorn server:app --port 8000
Build the graph cache once:       python server.py --build-cache
"""
import contextvars
import hashlib
import json
import logging
import os
import pickle
import re
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

import httpx
from fastapi import FastAPI, Header, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError

HERE = Path(__file__).resolve().parent
AGENT_DIR = Path(os.environ.get("AGENT_DIR") or HERE.parent.parent / "Corpus2GeoRAG" / "AgentRag")
WEB_DIR = Path(os.environ.get("WEB_DIR") or HERE / "web")
GRAPH_CACHE = Path(os.environ.get("GRAPH_CACHE") or HERE / ".cache" / "graph.pkl")
sys.path.insert(0, str(AGENT_DIR))

import georag_agent  # noqa: E402  (loads AgentRag/.env if there is one: on a developer's PC only, never shipped)
import agent  # noqa: E402
import pipeline  # noqa: E402
import topic_check  # noqa: E402
from graph_index import GraphIndex  # noqa: E402
from planner import Area  # noqa: E402
from schema import QueryInput  # noqa: E402

# The agent uses OPENROUTER_API_KEY when it is given no key. Here it is always given one, and this makes sure
# that a forgotten call can't fall back to a key nobody sent.
os.environ.pop("OPENROUTER_API_KEY", None)
FREE_KEY = os.environ.get("ARGUS_FREE_KEY", "").strip()
FEEDBACK_URL = os.environ.get("FEEDBACK_URL", "").strip()   # a Google Apps Script that appends a row, capped
LOCAL_FEEDBACK = HERE / ".cache" / "feedback.jsonl"           # used only when FEEDBACK_URL isn't set (on a PC)

# --- Models ------------------------------------------------------------------------------------------------

CHECK_AT_ONCE = 12             # the box check's parallel calls (the agent sends 40): fewer 429s, less CPU at once
MAX_OUTPUT_TOKENS = 8000       # per call; the agent's longest answer so far is about 1,000 tokens

# Haiku only. The agent's fallback, the free router, took up to minutes a call when Haiku refused calls; now a
# failed check call leaves its places to the check's word rule, and a failed answer is an error the visitor sees.
PAID_MODELS = [agent.MODEL]
# Free models that answered all of the agent's structured calls in our test (2026-12-30, 11 free models with tools,
# 3 questions each), fastest first: 3-34 s, 10-50 s, 20-118 s a question. Gemma 4, GLM 5.3 and Intellect-4 failed
# every structured call. The free router picks a random free model (72-739 s): only when the three refuse calls.
FREE_MODELS = ["nvidia/nemotron-3-ultra-550b-a55b:free", "particle-ai/particle-1:free",
               "nvidia/nemotron-3.5-super-vl:free", "openrouter/free"]


def _chain(key: str, models: list):
    """One client per model on this key; a failed call goes to the next model (as agent.get_llm does)."""
    import openai
    first, *rest = [agent._client(key, m).model_copy(update={"max_tokens": MAX_OUTPUT_TOKENS}) for m in models]
    return first.with_fallbacks(rest, exceptions_to_handle=(openai.APIError,)) if rest else first


# --- Free mode: the box check runs on its word rule (no LLM) ------------------------------------------------

FREE_MODE = contextvars.ContextVar("argus_free_mode", default=False)
_agent_check = topic_check.check


def _check(plan, ret, gi, llm):
    return _agent_check(plan, ret, gi, None if FREE_MODE.get() else llm)


topic_check.check = _check   # pipeline.run calls topic_check.check at call time, so it gets this one
topic_check.WORKERS = CHECK_AT_ONCE


# --- Keys never reach a log ---------------------------------------------------------------------------------

KEY_PATTERN = re.compile(r"sk-or-[A-Za-z0-9_\-]{4,}")


def redact(text) -> str:
    return KEY_PATTERN.sub("[key]", str(text))


_make_record = logging.getLogRecordFactory()


def _redacted_record(*args, **kwargs):
    record = _make_record(*args, **kwargs)
    try:
        message = record.getMessage()
        if KEY_PATTERN.search(message):   # only then: some formatters (uvicorn's access log) read record.args
            record.msg, record.args = redact(message), ()
        if record.exc_info:
            record.exc_text = redact("".join(traceback.format_exception(*record.exc_info)))
    except Exception:   # a log line must never break a request
        pass
    return record


logging.setLogRecordFactory(_redacted_record)
logger = logging.getLogger("argus")


# --- The graph: loaded once per server start, from the prepared copy ----------------------------------------

_ready = threading.Event()
_load_error: Optional[str] = None


def build_cache() -> Path:
    """Load the graph from its JSON (about 13 s, 3 GB at the peak) and save the prepared copy (2.5 s to load)."""
    gi = GraphIndex.load()
    GRAPH_CACHE.parent.mkdir(parents=True, exist_ok=True)
    with open(GRAPH_CACHE, "wb") as f:
        pickle.dump(gi, f, protocol=pickle.HIGHEST_PROTOCOL)
    return GRAPH_CACHE


def load_graph() -> None:
    global _load_error
    try:
        start = time.time()
        if not GRAPH_CACHE.is_file():
            build_cache()
        with open(GRAPH_CACHE, "rb") as f:
            georag_agent._graph = pickle.load(f)
        logger.warning("graph ready in %.1f s", time.time() - start)
    except Exception as e:
        _load_error = f"{type(e).__name__}: {e}"
        logger.exception("graph failed to load")
    finally:
        _ready.set()
    try:   # the AI client library loads on first use, which takes seconds on half a core: load it now, not on a question
        start = time.time()
        _chain("sk-or-warm-up-only", PAID_MODELS)
        logger.warning("AI client ready in %.1f s", time.time() - start)
    except Exception:
        pass


# --- Limits -------------------------------------------------------------------------------------------------

FREE_PER_VISITOR_PER_DAY = 15
PER_VISITOR_PER_HOUR = 40
FEEDBACK_PER_VISITOR_PER_DAY = 20
FREE_RESERVE = 100             # leave this many of the account's free requests a day for its other uses
FREE_AT_ONCE = 2               # free models allow 20 requests a minute; a question makes 2-10
ANSWER_DEADLINE_S = 120        # then the visitor gets a message; Modal cuts a request at 150 s
MAX_HISTORY_TURNS = 4          # the agent reads the last 3 turns
MAX_BODY_BYTES = 256_000


class Counter:
    """Counts per visitor per period, in memory: they reset when the server sleeps, which is fine for a beta."""

    def __init__(self):
        self._counts: dict = {}
        self._lock = threading.Lock()

    def take(self, visitor: str, period: str, limit: int) -> Optional[int]:
        """Count one more; the number left after it, or None if the limit was already reached."""
        with self._lock:
            if len(self._counts) > 50_000:   # old periods
                self._counts = {k: v for k, v in self._counts.items() if k[1] == period}
            used = self._counts.get((visitor, period), 0)
            if used >= limit:
                return None
            self._counts[(visitor, period)] = used + 1
            return limit - used - 1

    def left(self, visitor: str, period: str, limit: int) -> int:
        with self._lock:
            return max(0, limit - self._counts.get((visitor, period), 0))

    def give_back(self, visitor: str, period: str) -> None:
        with self._lock:
            if self._counts.get((visitor, period), 0) > 0:
                self._counts[(visitor, period)] -= 1


counter = Counter()
_free_slots = threading.BoundedSemaphore(FREE_AT_ONCE)
_free_status = {"checked": 0.0, "remaining": None}


def today() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime())   # OpenRouter's free counter resets at midnight UTC


def this_hour() -> str:
    return time.strftime("%Y-%m-%d %H", time.gmtime())


def visitor_of(request: Request) -> str:
    """A hash of the visitor's address: enough to count questions, not stored anywhere."""
    forwarded = request.headers.get("x-forwarded-for", "")
    ip = forwarded.split(",")[-1].strip() if forwarded else (request.client.host if request.client else "?")
    return hashlib.sha256(f"argus:{ip}".encode()).hexdigest()[:16]


def free_requests_left() -> Optional[int]:
    """The free-model requests the site's account has left today (asked at most once a minute)."""
    if not FREE_KEY:
        return None
    if time.time() - _free_status["checked"] > 60:
        try:
            r = httpx.get("https://openrouter.ai/api/v1/key", headers={"Authorization": f"Bearer {FREE_KEY}"},
                          timeout=10)
            daily = (r.json().get("data") or {}).get("free_model_daily_requests") or {}
            _free_status["remaining"] = daily.get("remaining")
        except Exception as e:
            logger.warning("free status check failed: %s", type(e).__name__)
        _free_status["checked"] = time.time()
    return _free_status["remaining"]


# --- Answering ----------------------------------------------------------------------------------------------

def slim_turn(turn: dict) -> dict:
    """Of an earlier answer, only what follow-ups read: its places' number, id and name, and a few meta fields."""
    turn = turn if isinstance(turn, dict) else {}
    response = turn.get("response") if isinstance(turn.get("response"), dict) else {}
    meta = response.get("meta") if isinstance(response.get("meta"), dict) else {}
    places = response.get("geo_locations") if isinstance(response.get("geo_locations"), list) else []
    return {"query": str(turn.get("query") or "")[:500],
            "response": {"status": response.get("status"),
                         "meta": {k: meta[k] for k in ("area", "understood_as", "search") if k in meta},
                         "geo_locations": [{k: g.get(k) for k in ("number", "id", "label")}
                                           for g in places[:400] if isinstance(g, dict)]}}


def answer(question: str, geo_location: Optional[dict], history: list, key: str, free: bool) -> dict:
    """georag_agent.query() with the beta's models: the same steps, on this key only."""
    if not key:
        raise agent.LLMNotConfiguredError("No key for this question.")
    try:
        req = QueryInput(text_prompt=question, geo_location=geo_location,
                         chat_history=[slim_turn(t) for t in history[-MAX_HISTORY_TURNS:]])
    except ValidationError as e:
        raise agent.InvalidRequestError(f"Invalid request ({e.error_count()} problem(s)): "
                                        f"{e.errors()[0].get('msg', '')}") from None
    geo = req.geo_location
    area = Area(kind=geo.type.lower(), coordinates=geo.coordinates) if geo else None
    llm = _chain(key, FREE_MODELS if free else PAID_MODELS)
    token = FREE_MODE.set(free)
    try:
        out = pipeline.run(req.text_prompt, georag_agent.get_graph(), llm, area=area,
                           history=[t.model_dump() for t in req.chat_history],
                           map_radius_m=geo.radius_m if geo else None,
                           deep_llm=llm)   # the beta digs deeper on the same model
    finally:
        FREE_MODE.reset(token)
    return out["result"].model_dump(mode="json", exclude_none=True)


# --- The web app --------------------------------------------------------------------------------------------

@asynccontextmanager
async def lifespan(app):
    threading.Thread(target=load_graph, daemon=True).start()
    yield


app = FastAPI(title="ARGUS beta", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(GZipMiddleware, minimum_size=1000)

CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data: https://server.arcgisonline.com; "
       "connect-src 'self' https://openrouter.ai; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")


@app.middleware("http")
async def guard(request: Request, call_next):
    size = request.headers.get("content-length")
    if size and size.isdigit() and int(size) > MAX_BODY_BYTES:
        return JSONResponse({"error": "The request is too large."}, status_code=413)
    response = await call_next(request)
    response.headers["Content-Security-Policy"] = CSP   # no outside scripts: nothing on the page can read a key
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


def error(message: str, status: int, **extra) -> JSONResponse:
    return JSONResponse({"error": redact(message), **extra}, status_code=status)


class AskBody(BaseModel):
    question: str = Field(min_length=1, max_length=500)
    geo_location: Optional[dict] = None
    history: list = Field(default_factory=list, max_length=20)


@app.get("/api/health")
def health():
    return {"ready": _ready.is_set() and _load_error is None, "loading": not _ready.is_set(),
            "error": "The map data failed to load." if _load_error else None, "free_mode": bool(FREE_KEY)}


@app.get("/api/free-status")
def free_status(request: Request):
    you = counter.left(visitor_of(request), today(), FREE_PER_VISITOR_PER_DAY)
    left = free_requests_left()
    available = bool(FREE_KEY) and you > 0 and (left is None or left > FREE_RESERVE)
    return {"available": available, "left_for_you_today": you, "limit_per_day": FREE_PER_VISITOR_PER_DAY,
            "reason": None if available else
            "Free mode is off on this site." if not FREE_KEY else
            "You've used today's free questions." if you <= 0 else
            "Today's free questions for the whole site are used up."}


@app.post("/api/ask")
def ask(body: AskBody, request: Request, x_openrouter_key: Optional[str] = Header(default=None)):
    if not _ready.wait(timeout=90):
        return error("The server is still starting. Try again in a few seconds.", 503)
    if _load_error:
        return error("The map data failed to load. Please report this.", 503)
    visitor = visitor_of(request)
    if counter.take(visitor, this_hour(), PER_VISITOR_PER_HOUR) is None:
        return error(f"That's {PER_VISITOR_PER_HOUR} questions this hour, the limit for one visitor. "
                     "Please try again later.", 429)
    key = (x_openrouter_key or "").strip()
    if key:
        if not re.fullmatch(r"sk-or-[A-Za-z0-9_\-]{10,200}", key):
            return error("That doesn't look like an OpenRouter key (they start with sk-or-).", 400)
        return _run(body, key, free=False)
    if not FREE_KEY:
        return error("Free mode is off on this site. Add your OpenRouter key to ask questions.", 400)
    left_today = free_requests_left()
    if left_today is not None and left_today <= FREE_RESERVE:
        return error("Today's free questions for the whole site are used up. Add your own OpenRouter key, "
                     "or come back tomorrow.", 429, free_left_today=0)
    you = counter.take(visitor, today(), FREE_PER_VISITOR_PER_DAY)
    if you is None:
        return error(f"You've used today's {FREE_PER_VISITOR_PER_DAY} free questions. Add your own OpenRouter "
                     "key to go on, or come back tomorrow.", 429, free_left_today=0)
    if not _free_slots.acquire(timeout=30):
        counter.give_back(visitor, today())
        return error("Free mode is busy right now. Try again in a minute.", 429)
    return _run(body, FREE_KEY, free=True, release=_free_slots.release, free_left_today=you)


# Answers run here, so a question can be given up at ANSWER_DEADLINE_S. A given-up answer still finishes in the
# background (its free slot is freed only then), but nobody waits for it.
_answers = ThreadPoolExecutor(max_workers=12, thread_name_prefix="answer")


def _run(body: AskBody, key: str, free: bool, release=None, **extra):
    try:
        job = _answers.submit(answer, body.question, body.geo_location, body.history, key, free)
    except Exception:
        if release:
            release()
        raise
    if release:
        job.add_done_callback(lambda _: release())
    try:
        result = job.result(timeout=ANSWER_DEADLINE_S)
    except TimeoutError:
        logger.warning("question given up after %s s (%s)", ANSWER_DEADLINE_S, "free" if free else "own key")
        return error("This question took over 2 minutes, so we stopped waiting. "
                     + ("Free models are sometimes this slow: try again, or add your own key."
                        if free else "Please try again, or ask something narrower."), 504)
    except agent.InvalidRequestError as e:
        return error(str(e), 400)
    except agent.LLMNotConfiguredError:
        if free:
            logger.error("the site's free key was rejected")
            return error("Free mode isn't working right now. Add your own OpenRouter key, or try later.", 503)
        return error("OpenRouter didn't accept this key. Check it on openrouter.ai/settings/keys.", 401)
    except agent.LLMRateLimitError:
        return error("The AI models are busy (rate limit). Try again in a minute.", 429)
    except agent.AgentError as e:
        return error(str(e), 502)
    except Exception as e:
        logger.error("question failed: %s", type(e).__name__, exc_info=True)
        return error("Something went wrong on our side. Please try again, or report it with the feedback link.",
                     500)
    return {"result": result, "mode": "free" if free else "own", **extra}


@app.get("/api/source/{pointer}")
def source(pointer: str):
    if not _ready.wait(timeout=90) or _load_error:
        return error("The server is still starting.", 503)
    found = georag_agent.get_source_text(pointer)
    return found if found else error("No such paragraph.", 404)


class FeedbackBody(BaseModel):
    rating: Optional[str] = Field(default=None, pattern="^(up|down)$")
    comment: str = Field(default="", max_length=1000)
    question: str = Field(default="", max_length=500)
    answer_start: str = Field(default="", max_length=300)
    mode: str = Field(default="", max_length=10)
    model: str = Field(default="", max_length=100)


@app.post("/api/feedback")
def feedback(body: FeedbackBody, request: Request):
    if body.rating is None and not body.comment.strip():
        return error("Empty feedback.", 400)
    if counter.take(visitor_of(request), "fb " + today(), FEEDBACK_PER_VISITOR_PER_DAY) is None:
        return error("Thanks! That's plenty of feedback for today.", 429)
    row = {"time": time.strftime("%Y-%m-%d %H:%M", time.gmtime()),
           **{k: redact(v) if v is not None else "" for k, v in body.model_dump().items()}}   # no rating: an empty cell
    try:
        if FEEDBACK_URL:
            r = httpx.post(FEEDBACK_URL, json=row, timeout=15, follow_redirects=True)
            if r.status_code >= 400 or "full" in r.text.lower():
                return error("Thanks! Feedback is full for this beta.", 503)
        else:
            LOCAL_FEEDBACK.parent.mkdir(parents=True, exist_ok=True)
            if LOCAL_FEEDBACK.is_file() and LOCAL_FEEDBACK.stat().st_size > 2_000_000:
                return error("Thanks! Feedback is full for this beta.", 503)
            with open(LOCAL_FEEDBACK, "a", encoding="utf-8") as f:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
    except Exception as e:
        logger.warning("feedback not saved: %s", type(e).__name__)
        return error("Feedback couldn't be saved right now.", 503)
    return {"saved": True}


if WEB_DIR.is_dir():
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")


if __name__ == "__main__":
    if "--build-cache" in sys.argv:
        print("prepared graph written to", build_cache())
