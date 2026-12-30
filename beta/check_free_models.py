"""Which free models can run ARGUS? Asks 3 questions on each candidate with the site's free key and prints a table.

Free models come and go on OpenRouter; rerun this now and then and update FREE_MODELS in server.py.
Needs ARGUS_FREE_KEY ($0 credit limit, so it can't cost money) and the graph (beta/.cache/graph.pkl or the team repo).

    python check_free_models.py [model ...]      (default: the current FREE_MODELS)

A question counts only with status "answered": "llm_failed" means the model couldn't make the agent's structured calls.
About 3 requests a question; the account allows 1,000 free requests a day and 20 a minute.
"""
import sys
import time

import server

QUESTIONS = ["Who attacked the Crimean Bridge?", "Where did the battle of Bakhmut happen?", "Tell me about Wagner Group"]


def main(models: list[str]) -> None:
    if not server.FREE_KEY:
        sys.exit("Set ARGUS_FREE_KEY first.")
    server.load_graph()
    print(f"{'model':48} answered  seconds")
    for model in models:
        server.FREE_MODELS = [model]
        answered, seconds = 0, []
        for q in QUESTIONS:
            start = time.time()
            try:
                answered += server.answer(q, None, [], server.FREE_KEY, free=True).get("status") == "answered"
            except Exception as e:
                print(f"   {model}: {server.redact(type(e).__name__)}")
            seconds.append(round(time.time() - start))
            time.sleep(8)   # stay under 20 requests a minute
        print(f"{model:48} {answered}/{len(QUESTIONS)}       {seconds}", flush=True)


if __name__ == "__main__":
    main(sys.argv[1:] or [m for m in server.FREE_MODELS if m != "openrouter/free"])
