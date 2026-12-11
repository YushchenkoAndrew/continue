import { CouncilRuntime, Proposal, VerifiedEvidence } from "./types";

/**
 * True when the claim names code identifiers in backticks and none of them occurs
 * in the cited file. Requiring all of them to be absent keeps this free of false
 * alarms when a claim also mentions a symbol that lives in another file.
 */
function symbolsAbsent(claim: string, text: string | undefined): boolean {
  if (!text) return false;
  const names = [...claim.matchAll(/`([A-Za-z_$][\w$]*)(?:\(\))?`/g)].map(
    (m) => m[1],
  );
  if (!names.length) return false;
  return names.every(
    (n) =>
      !new RegExp(`(?<![\\w$])${n.replace(/\$/g, "\\$")}(?![\\w$])`).test(text),
  );
}

/**
 * Deterministic evidence check: do the cited files exist and are the cited
 * line ranges inside them? No model is involved, so a confident but invented
 * reference cannot score well.
 */
export async function verifyProposalEvidence(
  proposal: Proposal,
  runtime: Pick<CouncilRuntime, "fileInfo">,
  cache: Map<string, ReturnType<CouncilRuntime["fileInfo"]>> = new Map(),
): Promise<Proposal> {
  const evidence: VerifiedEvidence[] = [];
  for (const e of proposal.evidence) {
    let infoPromise = cache.get(e.file);
    if (!infoPromise) {
      infoPromise = runtime.fileInfo(e.file).catch(() => ({ exists: false }));
      cache.set(e.file, infoPromise);
    }
    const info = await infoPromise;
    let status: VerifiedEvidence["status"];
    if (!info.exists) {
      status = "file-missing";
    } else if (e.startLine === undefined) {
      status = "unchecked"; // file exists but no range to check
    } else if (
      info.lineCount !== undefined &&
      (e.startLine < 1 ||
        e.startLine > info.lineCount ||
        (e.endLine ?? e.startLine) > info.lineCount ||
        (e.endLine ?? e.startLine) < e.startLine)
    ) {
      status = "out-of-range";
    } else if (symbolsAbsent(e.claim, info.text)) {
      status = "symbol-missing";
    } else {
      status = "verified";
    }
    evidence.push({ ...e, status });
  }
  return { ...proposal, evidence };
}
