# ARGUS beta: the public test site

A web page for the GeoRAG agent that anyone can open: ask about the war in Ukraine and see the answer on a map,
with every statement linked to its source paragraph. It replaces the team's Streamlit app for outside testers.

| | |
|---|---|
| Page | `web/`: plain HTML, CSS and JavaScript, no build step. Leaflet 1.9.4 and Leaflet.markercluster 1.5.3 are copied in (`web/vendor/`), so the page loads nothing from other sites. |
| Server | `server.py`: FastAPI around the agent. The agent runs unchanged, from the team repo's `AgentRag/`. |
| Hosting | `modal_app.py`: Modal, Starter plan. |
| Tests | `tests/test_server.py`: who pays, keys never mixed or logged, limits. Run them with `python -m pytest tests -q`. |

## Whose key pays

- **Visitor with a key:** the key stays in the visitor's browser: `sessionStorage`, or `localStorage` if they tick "Remember on this device".
  - It goes to the server only inside a question, in the `X-OpenRouter-Key` header. It's used for that question's AI calls and dropped.
  - It's never stored or logged. Log lines and error messages are scrubbed of anything that looks like a key.
  - Credit checks go from the browser straight to OpenRouter.
  - "Connect with OpenRouter" uses OpenRouter's OAuth PKCE sign-in, so no password or secret ever reaches ARGUS.
- **Visitor without a key: free mode.** It uses free models on the site's own key `ARGUS_FREE_KEY`.
  - That key has a **$0 credit limit**, so it can only call free models.
  - OpenRouter lets free models' providers keep prompts and train on them. The site says so in the welcome screen and the help box.
  - The agent's fallback to `OPENROUTER_API_KEY` is switched off: the server removes that variable at start, so it never uses a key nobody sent.

## Models

- **With a key:** Claude Haiku (`agent.MODEL`). "Dig deeper" also uses Haiku. The team app uses Sonnet for it; here it costs a fraction of a cent instead of about 3¢.
  - Haiku only: the agent's fallback to the free router is left out. When Haiku refused calls, the free router took minutes a call; now a failed check call leaves its places to the check's word rule.
  - Measured 2026-12-30: 0.1–0.33¢ a question; a box question about 1.8¢ (44 calls, 13 s, on Modal too).
- **Every call is capped at 8,000 output tokens** (`MAX_OUTPUT_TOKENS`). Without a cap, OpenRouter holds back a call's largest possible cost while it runs (Haiku: 6.4¢) and refuses calls with 402 once the key's credit can't cover all the calls in flight. The box check's 40 parallel calls failed that way on a key with $1.5 left. With the cap, 12 calls at once (`CHECK_AT_ONCE`) need about 5¢ of credit.
- **Each question has 2 minutes** (`ANSWER_DEADLINE_S`): a slow free model can keep a call open for minutes, and Modal ends a web request at 150 s.
- **Free mode:** `FREE_MODELS` in `server.py`. These are the free models that answered the agent's structured calls in our test, with OpenRouter's free router as the last resort.
  - The test (2026-12-30): 11 free models with tool support, 3 questions each, on the free key. Best: Nemotron 3 Ultra (3–34 s a question), Particle-1 (10–50 s), Nemotron 3.5 Super (20–118 s).
  - Gemma 4 (31B and 26B), GLM 5.3 and Intellect-4 failed every structured call. Nemotron 3.5 Lightning took over 4 minutes a question; the free router 72–739 s.
  - Free models come and go: rerun `python check_free_models.py [model ...]` now and then (costs nothing: it runs on the free key).
  - Free mode skips the box-question check step, which makes 10–40 calls. Free models allow 20 calls a minute, so the check's word rule runs instead.

## Limits

| What | Limit |
|---|---|
| Free questions | 15 per visitor per day |
| All questions | 40 per visitor per hour |
| Free questions at once | 2 |
| Free mode for the whole site | stops while the account has 100 or fewer free requests left today (OpenRouter allows 1,000) |
| Feedback | 20 notes per visitor per day; the Google Sheet stops at 2,000 rows |

The counters live in memory and reset when the server sleeps.

## Cost on Modal

- **Size:** half a core and 2 GB of memory, one copy at most.
- **Idle:** it sleeps after 5 idle minutes and wakes in a few seconds.
- **Worst case:** even awake 24/7, that's about $29 a month, under the $30 of free credit.
- **Hard stop:** the workspace spend limit is $0.
- **No Volumes:** Modal bills their storage even after everything else has stopped.

## Run it on a PC

```
pip install -r ../../Corpus2GeoRAG/AgentRag/requirements.txt fastapi uvicorn httpx
python server.py --build-cache            # once: prepares the graph (beta/.cache/graph.pkl, not in git)
python -m uvicorn server:app --port 8000  # then open http://127.0.0.1:8000
```

`AGENT_DIR` points at the agent (default `../../Corpus2GeoRAG/AgentRag`). `ARGUS_FREE_KEY` turns free mode on.

## Deploy

1. Run `python -m modal setup` once. It opens the browser to approve this PC.
2. Create the secret once (keys come from environment variables and are never typed in the chat):
   `python -m modal secret create argus-beta ARGUS_FREE_KEY=$ARGUS_FREE_KEY FEEDBACK_URL=$FEEDBACK_URL`
3. Deploy:
   `python -m modal deploy modal_app.py`

Feedback goes to a Google Sheet through `feedback_apps_script.js`; the setup steps are at the top of that file.

The saved examples in `web/samples/` were made with `make_samples.py` on the owner's key.
