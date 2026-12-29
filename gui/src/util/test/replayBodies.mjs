// How much of each request a llama.cpp server takes from its cache, from what the server reports.
//
//   cd gui && BODIES=/tmp/bodies BENCH=/tmp/bench.jsonl REPEAT=1 \\
//     npx vitest run src/redux/thunks/contextBudget.bench.test.ts
//   node src/util/test/replayBodies.mjs http://localhost:11434 <model> /tmp/bodies/*.json
//
// It sends the recorded requests one after another and has a few tokens generated after each. The
// project in them is made up; nothing of yours is sent.
import fs from "node:fs";

const [base, model, ...files] = process.argv.slice(2);
if (files.length === 0) {
  console.error("replayBodies.mjs <server> <model> <file.json> …");
  process.exit(1);
}
const ask = async (body) => {
  const r = await fetch(
    `${base.replace(/\/(v1\/?)?$/, "")}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...body,
        model,
        max_tokens: 4,
        temperature: 0,
        stream: false,
        stream_options: undefined,
      }),
    },
  );
  const answer = await r.json();
  if (!answer.timings)
    throw new Error(
      `The server reports no timings: ${JSON.stringify(answer).slice(0, 200)}`,
    );
  return answer.timings;
};

for (const file of files) {
  // something else first, so that the first request does not profit from the file before
  await ask({ messages: [{ role: "user", content: `${Math.random()}` }] });
  const steps = [];
  for (const body of JSON.parse(fs.readFileSync(file, "utf8")))
    steps.push(await ask(body));
  const sum = (f) => steps.reduce((n, t) => n + f(t), 0);
  const cached = sum((t) => t.cache_n);
  const evaluated = sum((t) => t.prompt_n);
  const share = Math.round((evaluated / (cached + evaluated)) * 100);
  console.log(
    `${file.split("/").pop()}: ${steps.length} requests, ${cached + evaluated} prompt tokens, ${cached} cached, ${evaluated} evaluated (${share}%), ${Math.round(sum((t) => t.prompt_ms) / 1000)} s for the prompts`,
  );
}
