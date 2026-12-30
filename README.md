# GeoRAG Agent

**Ask questions about the Russia–Ukraine war in plain English. Get answers that cite their sources, with
every place on a map, and nothing the knowledge graph doesn't support.**

[![tests](https://github.com/GiladTsfaty/georag-agent/actions/workflows/tests.yml/badge.svg)](https://github.com/GiladTsfaty/georag-agent/actions/workflows/tests.yml)
![Python 3.14](https://img.shields.io/badge/python-3.14-blue)
![License: all rights reserved](https://img.shields.io/badge/license-all%20rights%20reserved-lightgrey)
[![Try the live beta](https://img.shields.io/badge/try%20it-live%20beta-2dd4bf)](https://giladtsfaty--argus.modal.run)

Designed and built by **Gilad Tsfaty**, October–December 2026, as the agent of the team project
[Corpus2GeoRAG](https://github.com/EtzionR/Corpus2GeoRAG).

[LinkedIn](https://www.linkedin.com/in/gilad-tsfaty/) · [giladtsfaty@gmail.com](mailto:giladtsfaty@gmail.com) · [GitHub](https://github.com/GiladTsfaty)

---

## Try it live (beta)

**[giladtsfaty--argus.modal.run](https://giladtsfaty--argus.modal.run)** · ARGUS, the agent as a public site: ask a
question, see every place on the map, and open the source paragraph behind every claim.

- **Free to try, no sign-up.** Free AI models, 15 questions a day. They're slower and less accurate.
- **With your own [OpenRouter](https://openrouter.ai) key** it runs on Claude Haiku, the model it was built and tested
  with, for about 0.1–0.5¢ a question. The key stays in your browser and is never saved.
- If nobody has used it for a few minutes, the first load takes about 12 seconds while the server wakes up.
- It's a beta: answers can be wrong, so check the sources, and tell me with 👍 / 👎.
- The site's code: [`beta/` on the `beta-site` branch](https://github.com/GiladTsfaty/georag-agent/tree/beta-site/beta).

## Demo

> 🎬 Demo video: 

https://github.com/user-attachments/assets/a959e726-c28c-41eb-b923-41ba1ebb1b63









## What it does

The agent answers questions over a knowledge graph built from English Wikipedia articles about the
war: 167,112 nodes (people, organizations, places with coordinates and outlines, dates) and the
89,313 paragraphs they came from. Every answer comes with:

- **numbered places** for the map: points, outlines and regions;
- **citations** to the exact paragraphs it relied on;
- a plain **"no data"** when the graph doesn't hold the answer, instead of a guess.

Real answers from the test run of 2026-12-09:

| Question | Answer (beginning) |
|---|---|
| *Who attacked Mariupol?* | "The material names Russia as the main attacker of Mariupol [2]. Ukraine accused Russia of bombing a hospital sheltering 300 people in Mariupol in April 2022 [S2] …" |
| *anything within 500m?* (a point on the map in central Kyiv) | "Ten places lie within 500 m of the map point, and the passages about them are mostly about the Euromaidan protests and the 2014 unrest in central Kyiv." |
| *Drone attacks in Kharkiv in 2024* | "Kharkiv [1] is the city where most of the drone attacks in 2024 were recorded, and the material also names several districts inside it." |
| *Who destroyed the Kakhovka Dam?* | "The material does not establish a definitive culprit. The dam was destroyed on the morning of 6 June 2023 while it was under Russian control during the Russian invasion of Ukraine [S9][S12]. …" |

`[2]` is a numbered place on the map; `[S2]` is a source paragraph the user can open.

## My part in the project

Corpus2GeoRAG is a five-part team project. I designed and built the agent, on my own:

| Part | Built by |
|---|---|
| Corpus: Wikipedia articles, split into paragraphs | Data team |
| Entity extraction (NER) | NER team |
| Knowledge graph and geocoding | Graph team |
| **The agent: this repository** | **Gilad Tsfaty** |
| Chat and map UI (Streamlit + Folium) | UI team |

What I built:

- **A six-step question-answering pipeline** (below) covering a dozen question types: where is,
  places linked to a person or event, who did what, what's in a map area, a topic inside an area,
  places shared by two entities, what happened on a date, follow-ups ("tell me about number 2"),
  and questions outside the corpus.
- **Grounding guarantees:** coordinates and sources come only from the graph, and code removes any
  citation that points at nothing.
- **Name resolution** that handles spellings, aliases and typos: "Kiev" → Kyiv, "Zelensky" →
  Volodymyr Zelenskyy, "crimian bridge attacks" → the article *2026 Crimean Bridge attacks*.
- **Digging deeper:** when a first answer falls short and the corpus holds more, the agent reads
  further and answers again with a stronger model, by itself.
- **The answer format the UI is built on:** numbered places, outlines, regions, map bounds,
  citations and follow-up suggestions, plus the [integration guide](docs/CONNECT_UI.md) the UI team
  used.
- **An evaluation harness:** 82 test questions, step-by-step traces, a cost cap and run-to-run
  comparison.
- **275 automated tests** that run without the graph or an API key, on a stand-in graph and a fake LLM.
- **A one-click launcher** that sets up and runs the team's app on Windows.
- **A [decisions log](docs/DECISIONS_LOG.md)** of 80 design decisions, each with the options, the
  evidence and the measured outcome.
- **Data-quality reports** for the graph, NER and data teams, from profiling the graph.

## How it works

```mermaid
flowchart LR
    Q["Question<br/>+ map selection<br/>+ conversation"] --> U["① Understand<br/>(LLM)"]
    U --> R["② Resolve"]
    R --> T["③ Retrieve"]
    T --> E["④ Evidence"]
    E --> W["⑤ Write<br/>(LLM)"]
    W --> S["⑥ Result"]
    S --> UI["Chat + map"]
    G[("Knowledge graph")] -.-> R
    G -.-> T
    G -.-> E
    G -.-> S
```

| Step | What happens |
|---|---|
| ① Understand | The question becomes a plan: its type, the names in it, relations, dates, the map area. Simple questions ("Where is Dnipro?") skip the LLM. |
| ② Resolve | Names become graph entries; an event the question names becomes its article. |
| ③ Retrieve | A fixed route per question type walks the graph: places linked to a person, places inside a polygon, who attacked whom… |
| ④ Evidence | Picks the least text that answers: data lines for long lists, the sentences around a relation for "who" questions, article summaries. |
| ⑤ Write | Writes the answer, citing places as `[3]` and paragraphs as `[S2]`. Code then removes any citation that points at nothing. |
| ⑥ Result | Builds the JSON the UI draws: every place numbered, with points, outlines, regions and citations. |

At most two LLM calls per question. Everything between them is deterministic code over the graph,
so it's predictable, testable and cheap.

## Design decisions (highlights)

- **The LLM never supplies data.** Places, coordinates, outlines and source paragraphs come from the
  graph; the LLM only plans and writes.
- **Fixed routes instead of a free-roaming agent.** Each question type has a fixed recipe of graph
  walks, so the same question gets the same evidence and every step can be tested. A tool-calling
  loop is only the fallback for questions that fit no type.
- **The least text that answers.** Long lists go to the LLM as data lines, not paragraphs, which
  keeps a question at about 0.12 cents.
- **Honest limits.** "No data" and "out of scope" are real answers, not failures to hide.
- **The model is a reviewed constant,** with a fallback chain in case the provider drops it. That
  happened in December 2026, when the provider dropped Gemini 2.5 Flash (decision P2-81).

All 80 decisions, with their evidence: [docs/DECISIONS_LOG.md](docs/DECISIONS_LOG.md).

## Results

| | |
|---|---|
| Test questions (2026-12-09) | 82: 57 answered, every one grounded in graph paragraphs; 7 recognized as outside the corpus; 18 "no data" |
| Time per answer | 4–8 s (two LLM calls); about 10 s more when it digs deeper |
| Cost per question | about 0.12 cents (Claude Haiku 5.5) |
| Automated tests | 275; the 265 that don't need the real graph run on every push |
| Knowledge graph | 167,112 nodes, 89,313 paragraphs, 21 relation types |

The full report: [docs/EVAL_REPORT_2026-12-09.md](docs/EVAL_REPORT_2026-12-09.md).

## Tech stack

Python 3.14 · NetworkX · Pydantic · LangChain with OpenRouter (Claude Haiku 5.5; Claude Sonnet 5.5
for digging deeper) · pytest · GitHub Actions. The UI team's app uses Streamlit and Folium.

## Running it

**The tests** need no key and no graph:

```bash
pip install -r requirements.txt pytest
python -m pytest
```

**The full app** needs the team's knowledge graph. Clone
[Corpus2GeoRAG](https://github.com/EtzionR/Corpus2GeoRAG) and, on Windows, double-click
`RUN_GEORAG.bat`. The first run asks once for an [OpenRouter](https://openrouter.ai/keys) key.

**As a library:** copy `.env.example` to `.env`, then set your OpenRouter key and `GRAPH_PATH` (the
graph file's full path). Then:

```python
from georag_agent import query

result = query("Who attacked Mariupol?")
print(result["answer"])          # the cited answer
print(result["geo_locations"])   # the numbered places, with points and outlines
```

Every field is described in the [technical guide](docs/TECHNICAL_GUIDE.md).

## Repository layout

```
georag_agent.py    the public interface: query() and get_source_text()
pipeline.py        runs the six steps in order
planner.py         ① understand         resolver.py     ② resolve
retrieve.py        ③ retrieve           graph_tools.py  the graph walks
evidence.py        ④ evidence           writer.py       ⑤ write
result.py          ⑥ result             schema.py       the answer's format
deep.py            digging deeper       graph_index.py  loads and indexes the graph
agent.py           the models           launch.py       the one-click launcher
tests/             275 tests            eval/           the evaluation harness and its 82 questions
docs/              technical guide, decisions log, UI integration guide, latest evaluation report
```

## Author

**Gilad Tsfaty** · [LinkedIn](https://www.linkedin.com/in/gilad-tsfaty/) · [giladtsfaty@gmail.com](mailto:giladtsfaty@gmail.com) ·
[GitHub](https://github.com/GiladTsfaty)

## License

© 2026 Gilad Tsfaty. All rights reserved. The code is published for viewing only; see
[LICENSE](LICENSE). The corpus, knowledge graph, entity extraction and UI belong to their authors in
[Corpus2GeoRAG](https://github.com/EtzionR/Corpus2GeoRAG).
