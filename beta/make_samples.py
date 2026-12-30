"""Make the saved examples in web/samples/: ask a running beta server (python -m uvicorn server:app --port 8000)
the example questions on the owner's key (OPENROUTER_API_KEY) and save the answers. Costs about a cent in all.

Run from beta/:  python make_samples.py web/samples
"""
import json, os, sys, time, httpx
OUT = sys.argv[1]
KEY = os.environ["OPENROUTER_API_KEY"]
DONBAS = {"type": "Polygon", "coordinates": [[[36.6, 47.0], [40.2, 47.0], [40.2, 49.4], [36.6, 49.4], [36.6, 47.0]]]}
SAMPLES = [
    ("crimean-bridge", "Who attacked the Crimean Bridge?", None, "Every attack and its date, from several articles", True),
    ("feb-24", "What happened on 24 February 2022?", None, "A day in the war, with sources", False),
    ("wagner", "Where did the Wagner Group fight?", None, "An organisation's battles, on the map", False),
    ("donbas-drones", "Where were drone attacks in this area?", DONBAS, "A box drawn over the Donbas", False),
    ("mariupol", "Tell me about Mariupol", None, "A city: what happened there", False),
]
index, total = [], 0.0
for sid, q, geo, note, tour in SAMPLES:
    t = time.time()
    r = httpx.post("http://127.0.0.1:8000/api/ask", json={"question": q, "geo_location": geo, "history": []},
                   headers={"X-OpenRouter-Key": KEY}, timeout=400)
    s = time.time() - t
    if r.status_code != 200:
        print(sid, "FAILED", r.status_code, r.text[:200]); continue
    res = r.json()["result"]; m = res.get("meta", {})
    total += m.get("cost_usd") or 0
    print(f"{sid}: {s:.1f} s | {m.get('model')} | {m.get('search')} | cost {100*(m.get('cost_usd') or 0):.2f} c | "
          f"{len(res.get('geo_locations', []))} places | {res.get('status')} | {len(r.content)//1024} KB")
    print("   ", res.get("answer", "")[:260].replace("\n", " "))
    json.dump({"question": q, "geo_location": geo, "recorded": time.strftime("%d %b %Y"), "result": res},
              open(os.path.join(OUT, f"{sid}.json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    index.append({"question": q, "note": note, "file": f"{sid}.json", "geo_location": geo, **({"tour": True} if tour else {})})
json.dump(index, open(os.path.join(OUT, "index.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(f"TOTAL cost {100*total:.2f} cents")
