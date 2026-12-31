"""Embeds the chunks of chunks.bench.vitest.ts with the model the extension ships (all-MiniLM-L6-v2).
usage: embed.py <folder with *.jsonl> <folder of the model> [corpus ...]
`plain` is what the code index does, `named` puts path and enclosing declaration before each chunk."""
import json, os, re, sys
import numpy as np, onnxruntime as ort
from tokenizers import Tokenizer

folder, model, only = sys.argv[1], sys.argv[2], sys.argv[3:]
tok = Tokenizer.from_file(f"{model}/tokenizer.json")
tok.enable_truncation(256); tok.enable_padding()
so = ort.SessionOptions(); so.intra_op_num_threads = os.cpu_count()
net = ort.InferenceSession(f"{model}/onnx/model_quantized.onnx", so)
wants = {i.name for i in net.get_inputs()}

def embed(texts, size=64):
    order = np.argsort([len(t) for t in texts]); out = np.zeros((len(texts), 384), np.float32)
    for i in range(0, len(order), size):
        at = order[i:i + size]; enc = tok.encode_batch([texts[j] for j in at])
        ids = np.array([e.ids for e in enc], np.int64); mask = np.array([e.attention_mask for e in enc], np.int64)
        feed = {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)}
        h = net.run(None, {k: v for k, v in feed.items() if k in wants})[0]
        v = (h * mask[..., None]).sum(1) / mask.sum(1, keepdims=True)
        out[at] = v / np.linalg.norm(v, axis=1, keepdims=True)
    return out

split = lambda s: re.sub(r"[^A-Za-z0-9]+", " ", re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", s)).lower()
for name in only or sorted(f[:-6] for f in os.listdir(folder) if f.endswith(".jsonl")):
    chunks = [json.loads(l) for l in open(f"{folder}/{name}.jsonl")]
    if not chunks: continue
    decl = re.compile(r"(?:class|interface|function|def|func|type|enum|struct)\s+(\w+)")
    variants = {"plain": [c["t"] for c in chunks],
                "named": [f"{split(c['f'])} {' '.join(split(d) for d in decl.findall(c['t'])[:3])}\n{c['t']}" for c in chunks]}
    asked = {q: json.load(open(f"{folder}/{q}.queries.json")) for q in ([name, "continue-commits"] if name == "continue" else [name])}
    for kind, texts in variants.items():
        v = embed(texts)
        for q, queries in asked.items():
            sims = embed(queries) @ v.T; res = []
            for s in sims:
                best = np.argsort(-s)[:60]
                res.append([[chunks[i]["f"], chunks[i]["a"], chunks[i]["b"], round(float(s[i]), 4)] for i in best])
            json.dump(dict(zip(queries, res)), open(f"{folder}/{q}.{kind}.json", "w"))
        print(name, kind, len(texts), flush=True)
