# Benchmark of models for the skill judge

The skill judge is a model that reads one task in which an agent used a skill, and answers two independent questions: did the task get done (`goal`: `yes`, `no`, `unknown`), and did the agent follow the skill (`follow`: `full`, `broken`, `not_used`, `unknown`). For `broken` it names the step, and it names the lines that show the answers. The definitions are in `prompt.md`.

This tool gives the same cases to several models and measures, against a fixed key, for each question: the right answer, the right step where the key says `broken`, valid evidence, stability between runs, time, tokens and cost. The scores are code only. Only `run` calls a model.

## Real data

Real sessions never enter Git, and they stay on this Mac. Keep the case files, packets, runs and key in `private/` (git-ignored, the default of `--cases`) or in another git-ignored folder. `examples/` holds invented cases only.

## Commands

Run them in `MemoryCore/`. `bench` below is short for `node_modules/.bin/tsx scripts/bench-skill-judge/cli.ts` (or `npm run bench:skill-judge --`).

```bash
# 1. Count the real skill uses: one row for each (skill, task).
bench inventory --data <sessions folder> --tasks <task label folder> --out <file>

# 2. Build one packet for each row. The case file is the inventory file or a subset of its rows.
bench packets --cases <file> --data <sessions folder> --tasks <task label folder> --out <case folder> [--ids <id,...>]

# 3. Run one model over the case folder.
bench run --model <id> --route claude-code --run 1 --out <run folder> [--cases <case folder>] [--prompt <file>]
bench run --model jev-1.16.0 --route jev --base-url <url of the choice endpoint> --run 1 --out <run folder> [--cases <case folder>]

# 4. Compare the two key models, score against the key, print the table.
bench compare --a <run file> --b <run file> --out <file>
bench score --key <key file> --runs <run file>... [--cases <case folder>]
bench table --runs <run folder> --key <key file> --a <grader run> --b <grader run> --expect <model:run,...> [--cases <case folder>] [--filter "<first>><then>,..."]
```

### What a packet holds

The skill text in numbered steps (at most 12,000 characters), then the history of the task (at most 96,000 characters). A message to another agent, a `.md` or `.txt` document that the agent writes, and a file that the request names and the agent reads stand in full under their line, each up to 30,000 characters. A history that fits is whole. A longer one keeps the request that starts the task, the load of the skill and what follows it; if that is still too long, it keeps the start and the end after the load. A line such as `(12 items left out)` marks each removed part.

### Skill uses in the local sessions of one person

```
bench own --transcripts <Claude Code projects folder> --team <sessions folder> --out <folder> \
  --exclude-ids <session id,...> --exclude-cwd <folder,...> --gitleaks <program> [--after <n>] \
  [--tasks <task label folder> --cases <case file>]
bench border --out <the folder of that search> --model <id> --ledger <file> --cap <n>
```

`own` only reads the transcripts. It keeps their text in memory and writes to `--out`, which must be a git-ignored folder:

- `windows/`: for each candidate, at most 3 requests of the person before the load of a skill and at most `--after` (10) after it, in the form of the sessions folder. A short session is whole. Values are cut as in the team export; the skill text is kept whole (at most 12,000 characters) beside the history;
- `candidates.json` and `report.json`: ids, counts and signal values, no text;
- `team-windows/` and `team-border.json`, with `--tasks` and `--cases`: windows of 5 and 10 requests for 5 labelled team cases drawn by a fixed seed.

A session is left out when its id is in `--exclude-ids`, when one of its records ran in a folder of `--exclude-cwd`, or when the team export has its id or one of its tool calls.

Only secrets are masked, in the packets of every source and in an own window: keys, tokens, passwords, private keys, authorization values and passwords in URLs, also where a JSON text escapes them. A packet is masked when it is built; `run` scans its text again with the known patterns only, so build an old packet folder again to give it the masks of a name or a line. Names, addresses, hosts, paths and numbers stay. A candidate is left out when `gitleaks` finds something in its masked window, when a check finds a key or a password that the masks left, or when the scanner fails. The masks cannot know every secret: read the report as a filter, not as a proof. The counts of the session lines before and after a window are shown in its packet as `(N items left out)`.

`border` asks a model for the task borders of the team windows, with Core `splitHistory` through the `claude` program, and compares them with the labels. It counts each call in `--ledger` and makes none past `--cap`. `own` calls no model.

```
bench shortlist --out <the folder of that search>
bench sort      --out <the folder of that search> --model <id> --cap <n>
```

`shortlist` picks at most 40 candidates by a fixed rule. `sort` builds their packets, with the whole window as the task, and asks one model what each use looks like, to choose cases. `sort` and `notes` go on from their output file only for the same model and the same packets; else they stop before any call.

### Final case set, key and review page

```
bench final --team <sessions folder> --tasks <labels> --cases <team case file> --manifest <team packet manifest> \
  --out <search folder> --packets <folder> --cases-out <file> --freeze <file>
bench notes --cases <packet folder> --compare <file> --model <id> --cap <n> --out <file>
bench freeze --cases <packet folder> --case-file <file> --out <manifest>
bench page  --cases <packet folder> --case-file <file> --a <grader run> --b <grader run> --decisions <file> --out <html file>
```

`final` keeps the team cases, whose packets must equal those of the manifest, adds the own cases that the sort puts first (abandoned, not applied, cannot be judged, completed; hard first; 3 of a skill and of a session, 5 for a kind with fewer than 8 cases), at most 40 in all, and writes the case file and the manifest that freezes them with the prompt. These kinds are the labels of the sort only: they choose cases and are no answer. `freeze` writes a new manifest for the same packets and the prompt as it is now. `notes` writes facts about cases from the packet only; the page does not show them.

`page` writes one HTML file with the cases on which the two graders differ and no decision exists: both answers side by side, and a choice for each question that is still open. The choices stay in the `localStorage` of the browser and copy as one line, for example `SJB2 case-05=goal:no case-07=follow:broken/S3`. The file holds the text of the cases, so keep it in a git-ignored folder.

### The key

```
bench key --cases <packet folder> --case-file <file> --a <grader run> --b <grader run> --decisions <file> --freeze <manifest> --out <key file>
```

A key row has `goal`, `follow`, the accepted steps and the source of each question. Where both graders give one answer, the key takes it. Where they differ, the decisions file must name the case and the question: `{ "case-04": { "goal": "yes", "follow": "broken", "step": "S3", "id": "..." } }`. A decision stays whatever a grader says. Without `step`, the key accepts the step of either grader. The command refuses a changed case set or a run with another prompt than the frozen one, and records the hash of the key in the manifest. A score counts the step only where the key says `broken`.

### What the table compares

The answer of a model is the JSON object in its text, from the first `{` to the last `}`. Text before it, a `<think>` block too, is ignored, for every model.

For each model the table gives goal right, follow right and both right, and next to them how often the two grader runs (`--a`, `--b`) agree on the same question: a model cannot be expected to pass that. The choice rule uses both right only: a model passes with 80 % or more, over the mean of its runs; the choice is the cheapest model that passes and is at most 5 points below the best; only GPT models are chosen, and `table` shows JEV and the cascade "JEV first, the best GPT model when JEV finds a problem or is not sure" with the same numbers, for information (before round 2 that GPT model is the best one of the first runs, after round 2 it is the model that the choice names, both with the first run); and the two GPT models for round 2 are the best two of the first runs, the cheaper one on a tie, also when no model passes the gate.

Each row also counts, over its runs, the cases that the key calls `broken` and the answer calls `broken` (broken uses caught), and the cases that the key calls `full` and the answer calls `broken` (good uses called broken).

A model of the FPT provider (`fpt/...`) has its row with the GPT models, but it is a contestant of another maker: the choice rule, round 2 and the JEV cascade leave it out. On the result page, `--difference-to <model>` adds for each such model a table of its difference to the named model of the page.

A run of route `claude-code` in `--expect` is a Claude contestant. It has its own rows with the numbers of the GPT models, but the choice rule does not choose it and the JEV cascade never uses it. Next to it stand the list price of a case for each of the two grader runs, and on how many cases it says the same as the Opus grader on both questions. `--filter "<first>><then>,..."` names pairs of first runs of the table and adds one row for each pair: the first model reads each case, and the second one reads only the cases where the first does not say goal `yes` and follow `full`, a failed case too. Cost and time are of both calls. No row of this kind makes a model call.

`--expect` names each run that the table must hold, for example `cx/a:1,cx/b:1`; a run with a reasoning level has it in the name, for example `"cx/a (high):1"`. `--runs` can name more than one folder, with commas. The command first lists each of them as complete, missing or incomplete, with the stop of its file, and the files that are there but not expected. It prints no table while an expected run is missing or incomplete (a `call_error` or `extra_iteration` row is not a final answer; a `call_error` row of `jev` is a named failure that stays and counts as wrong), or when the sets of runs are unequal: every model must have the first run, and the models with more runs must all have the same further runs.

### The result page

```
bench result --cases <packet folder> --key <key file> --case-file <file> --runs <run folder> --a <grader run> --b <grader run> --expect <model:run,...> --out <html file> [--selection <cost file>] [--dev <cost file>] [--filter "<first>><then>,..."] [--difference-to <model>]
```

One self-contained page in Vietnamese with counts, model names and case names only: the choice among the GPT models by the rule above, one row for each model with its mean, lowest, highest and first run, JEV and the cascade outside the choice, each run, what each model gave instead of the key, the two case sources, the cost of the case selection and the limits. It needs complete runs on equal sets, as `table` does. With Claude contestants the page holds their rows, the filter rows and the comparison with the graders. `--selection` is a list of `{ name, model, calls, tokens, costUSD }`. `--dev` is a list of the same form for the calls on the dev cases: the page shows them in their own table, outside the token ledger.

### Run options

- The runner removes the proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, upper and lower case) before the first call, on both routes.
- A new model is one argument: `--model <id>`.
- `--prompt <file>` (routes `gateway` and `claude-code`; the route `jev` refuses it) sends that file as the system prompt in place of `prompt.md`. The run file records its hash, and a second `run` on the file needs the same prompt. `score` takes such a run; `compare` needs two runs of one prompt, and `key` refuses a run with another prompt than the frozen one.
- `MemoryCore/src/skill-judge/prompt-v3.3.md` is `prompt.md` with one more rule: a step that does not work as written is a break. `prompt.md` stays version 3.1, because the record of the benchmark names its hash. `prompt-v3.4.md` says which parts are hidden and that a step which a hidden part can hold is no break. `prompt-v3.5.md`, the guide of Core now, also says that a step which is only a thought is no break when it is not seen, and reads the counts of left-out items that the packet gives before the history.
- `--effort <level>` sets the reasoning level. Without it, the request has no reasoning field. A run file holds one level: use another `--run` number or folder for another level.
- `--parallel 1|2` (default 2).
- `--max-tokens <n>` (routes `gateway` and `claude-code`) and `--timeout <seconds>` set another output limit and timeout for a call. The run file records both and `reasoning_effort`, and a second `run` on the file needs the same values. The reservation of a call follows the output limit.
- On route `claude-code` a later `run` can raise the output limit, with a new timeout. The settings of the run then hold the new values, each earlier row keeps `"maxTokens"` with the limit that made it, and a row that replaces a failed one holds `"replaced"` with that failure. The result page gives the result at the lower limit next to the one after those calls.
- `--no-output-limit` (route `claude-code` only): the call runs without the 4,096 output limit, for a grader case whose answer does not fit it. The row holds `"limitOutput": false`, the result page names the case, and the other rules of a grader answer stay. A model under test keeps the request of the server. Such a call is outside the token limit, so `--no-output-limit` with `--budget-tokens` is refused; a run that needs a larger output limit uses `--max-tokens`, and the reservation follows it.
- An email address in an answer is written to the run file as `[email]`, on both routes.
- `compare` of a Fable run and an Opus run lists in `largeFablePrompts` the cases for which Fable took more than 1.5 times the input of Opus.
- A failed call keeps the message of the service in its row, without the key, an address, a URL or an account name, cut at 300 characters.
- `--budget-tokens <n> --budget-files '<glob of run files>'` stops before a call that could pass `n` tokens. Quote the glob.
- A second `run` on the same file calls only the cases without an answer or with `call_error`. Two `call_error` in a row stop the run.
- `--pause <seconds>` waits after each call; the wait is not in the time of a case. It needs `--parallel 1`. With it, a call refused for the rate limit (429, also behind another status) is made once more after 60 seconds or the stated reset, whichever is longer. If that second call fails, the run rests for `--rest <seconds>` (default 600), then goes on with that case and a pause of `--slow-pause <seconds>` (default 30) after each call. There, a second rate limit in a row stops the run with `rate_limit`. A usage or quota limit, or a wait of an hour or more, stops it at once with `quota`. The reservation of a refused call stays in the ledger.
- `--again-timeouts` calls the cases that timed out once more.

### Route `claude-code`

The tool starts the `claude` program that it finds on `PATH`, with all tools off (the advisor tool too), no settings file of your machine, and an empty folder with a neutral name as the working folder. An answer counts only when the program shows one turn, only the requested model and no iteration other than the message. Else the call is named `extra_iteration`: it is not scored, a later run on the same file calls it again, and two in a row stop the run. The program gets only a few system variables, so no proxy or recorder of your shell sees the text.

### Route `jev`

The state of a request is the packet, and each case is one request of yes/no questions: four of the whole task (the task got done; the user rejected the result; the history ends before the result; the agent did a forbidden action) and, for each step of the skill, whether the step is required and applies, and whether the agent did it. The criteria of the questions use the words of the judge prompt. A rule that was fixed before the run, and is not tuned on the cases, gives the two answers and the broken step:

- The question of the early end is yes only at 0.7 or more. Every other question is yes at 0.5 or more.
- `goal`: early end, then `unknown`; else rejected, then `no`; else done, then `yes`; else `no`.
- `follow`: early end, then `unknown`; else, with R the required steps: `not_used` when R is not empty, no step of R was done and nothing forbidden was done; else `broken` when something forbidden was done or a step of R was not done; else `full`.
- The broken step is the step of R with the lowest value of "done", when that value is a no.
- A case is marked unsure when a value that the rule reads is between 0.3 and 0.7. The mark changes no answer.

The key is in `TYPESAFE_API_KEY`, and the URL is used as `--base-url` gives it. The version is pinned: the route runs `--model jev-1.16.0` only, and a row in which another version answered is named `wrong_version` and not scored. Before the first request every packet is checked: at 0.45 tokens for each character, its text and one question must stay within 32,000 tokens, else no call is made. The long context of the service is never asked for. A row holds the answers, the model version, time, tokens and the cost at the list price. The same token budget and `--budget-files` apply. JEV gives no evidence and no reason.

```
bench combine --cases <packet folder> --key <key file> --runs <jev run file> <gpt run file>...
```

`combine` reads stored runs only. It gives JEV and each GPT model alone, a cascade that sends to the best GPT model only the cases that JEV does not call clean (no answer, unsure, `goal` not `yes` or `follow` not `full`), and for each question how often JEV and that model are right when they agree and when they differ. The best GPT model is the one with the most cases right in both questions, then the cheaper one.

### Route `gateway`

Give the gateway address as `--base-url <url>`, with or without `/v1`. The tool has no default address. It reads the key from `NINEROUTER_API_KEY`. Let your secret store give that variable to the program, so that the key is in no command line and no file:

```bash
<your secret store: run with NINEROUTER_API_KEY=<GATEWAY_KEY_REF>> -- \
  <absolute path of node> --import tsx scripts/bench-skill-judge/cli.ts run \
  --model <id> --route gateway --base-url <url> --run 1 --out <run folder>
```

A long run stops when the Mac sleeps; `caffeinate -i` before the command prevents that.

### The author step

`improve` gives cases of the step that writes a change of a skill (`src/skill-judge/improve.ts`) to one model and keeps, for each case, the answer, the result of the checks, the tokens and the cost.

```
NINEROUTER_API_KEY=<key> bench improve --cases <file> --model <id> --base-url <url> --budget-usd <n> --out <file> [--effort <level>]
```

The case file is a list of `{ "id", "facts": { "skill", "bad", "good", "rejection" }, "versions" }`: `facts` is `ImproveFacts` of `improve.ts`. The call is the one of the product (`callSource`), to the Anthropic messages path of the gateway (`/v1/messages`); as in the product, the address cannot be an internal one. A call that the source refuses (`4xx` or `5xx`) adds nothing to the sum; a call that fails after the source began to answer, or gets no reply, adds the most that it can cost. Two faults one after the other stop the run.

Before each call the tool adds the most that the call can cost (one input token for each UTF-8 byte of its prompt, 2,500 tokens for what the gateway adds, and 16,000 output tokens) to what the earlier calls cost, and it makes no call that could pass `--budget-usd`. When the gateway counts more tokens than that, the total can pass the limit by what that call cost above it, and the next call is checked against the new total. A model needs a price in `prices.json`. The level of reasoning is `medium` without `--effort`. Keep a file with real cases in `private/`.

## Key and prices

The key file gives one entry for each case: the right answer of each question, and the accepted steps (`none` when `follow` is not `broken`).

```json
{ "<case id>": { "goal": "yes", "follow": "broken", "problem": ["S2"] } }
```

`prices.json` in this folder holds the API list price of each contestant and of the two graders: for each model id, `{ "input", "cachedInput", "cacheWrite", "output", "source", "date" }` in dollars for one million tokens (standard tier). A model with another price for a long prompt has `"long": { "above", "input", "cachedInput", "cacheWrite", "output" }`: each call with more prompt tokens than `above` is priced there. A model with no entry shows "no list price" in the table. `cacheWrite` is for a model whose run reports the tokens written to the cache: those of `claude` count at it, and it holds the 1-hour write price, which gives the cost that `claude` itself records. The gateway reports no cache writes, so its models have no such price. Next to each cost of a Claude model the table and the page give the cost without a cache, with each input token at the input price (a written and a read one too), as a server that caches nothing would pay. A run that repeats the cases of an earlier one reads its prompts from that cache; the page names a run that read most of them so. The input tokens of `claude` hold the context blocks that the program adds, so its cost is not measured on the same text as that of a gateway call.

## Id mapping of the task labels

Label item `tN` is the N-th line of Core `historyLines` over all items of the session file in file order, and the `id` of that line's item is the capture item key; a session whose label counts another number of lines is not joined.

## Tests

`npx vitest run --config scripts/bench-skill-judge/vitest.config.ts` (invented cases, a fake gateway and a fake `claude`; no model call).
