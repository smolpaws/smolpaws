// Operator notices: unknown outcomes, budget pauses and watchdog expiries must
// reach enyst. Two notifiers: a comment (as smolpaws) on a pinned GitHub issue
// that @-mentions enyst, and a placeholder relay to SmolPaws's usual channel.
// Bodies are scrubbed and never carry credentials.

import { parse, postprocess, preprocess } from "micromark";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { gfmTable } from "micromark-extension-gfm-table";
import { scrubString } from "./transcripts";
import type { GithubClient, OperatorNotifier, RequestState, RouterPolicy, RouterRequest } from "./types";

const routerMention = /@(?=(?:smolpaws|codex|claude)(?![A-Za-z0-9-]))/gi;
const destinations = new Set(["resourceDestination", "definitionDestination", "autolink", "literalAutolink"]);

/** Silence copied command handles without changing where Markdown links navigate. */
export function defangCommands(text: string): string {
  if (!/@(?:smolpaws|codex|claude)/i.test(text)) return text;
  const chunks = preprocess()(text, undefined, true);
  const parser = parse({ extensions: [gfmAutolinkLiteral(), gfmFootnote(), gfmTable()] });
  const events = postprocess(parser.document().write(chunks));
  const parts: string[] = [];
  let offset = 0;
  // Use source offsets, not rendered Markdown: keep CRLF, escaping and URL bytes intact.
  for (const [kind, token] of events) {
    if (kind !== "enter" || !destinations.has(token.type)) continue;
    parts.push(text.slice(offset, token.start.offset).replace(routerMention, "@\u200b"));
    parts.push(text.slice(token.start.offset, token.end.offset));
    offset = token.end.offset;
  }
  parts.push(text.slice(offset).replace(routerMention, "@\u200b"));
  return parts.join("");
}

export function threadUrl(row: Pick<RouterRequest, "repoFullName" | "threadKind" | "threadNumber">): string {
  return `https://github.com/${row.repoFullName}/${row.threadKind === "pull" ? "pull" : "issues"}/${row.threadNumber}`;
}

export function runViewerUrl(policy: Pick<RouterPolicy, "runViewerBaseUrl">, requestId: string): string {
  const base = policy.runViewerBaseUrl.endsWith("/") ? policy.runViewerBaseUrl : `${policy.runViewerBaseUrl}/`;
  return `${base}${requestId}`;
}

const STATE_LABEL: Partial<Record<RequestState, string>> = {
  dispatch_unknown: "Dispatch unknown: the provider may or may not have started a session; nothing was retried.",
  delivery_unknown: "Delivery unknown: the reply may or may not have been posted; no further comment will be made.",
  budget_paused: "Budget paused: the session reached its budget.",
  failed: "Failed.",
};

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

/** Plain-text operator notice body: request, thread link, session id and run-log link. */
export function buildOperatorNoticeBody(row: RouterRequest, state: RequestState, policy: Pick<RouterPolicy, "runViewerBaseUrl">): string {
  const lines: Array<string | null> = [
    `State: ${state}${row.stateReason ? ` (${row.stateReason})` : ""}`,
    STATE_LABEL[state] ?? null,
    `Request: ${row.id} (${row.provider})`,
    `Thread: ${threadUrl(row)}`,
    row.sourceUrl ? `Source: ${row.sourceUrl}` : null,
    `Session: ${row.providerSessionId ?? "none recorded"}${row.providerModel ? ` · model ${row.providerModel}` : ""}`,
    `Run log: ${runViewerUrl(policy, row.id)}`,
    row.replyUrl ? `Reply: ${row.replyUrl}` : null,
    "",
    "Request text:",
    clip(row.frozenRequest, 2000),
  ];
  return defangCommands(scrubString(lines.filter((l): l is string => l !== null).join("\n")));
}

export interface IssueTarget {
  repoFullName: string;
  issueNumber: number;
}

/** Posts the notice as a smolpaws comment on a pinned issue, @-mentioning the operator. */
export function createGithubIssueOperatorNotifier(
  github: Pick<GithubClient, "postIssueComment">,
  target: IssueTarget,
  mentionLogin = "enyst",
): OperatorNotifier {
  return {
    async notify(request, state, body) {
      const safe = defangCommands(scrubString(body));
      const quoted = safe
        .split("\n")
        .map((l) => (l ? `    ${l}` : ""))
        .join("\n");
      const comment = [
        `<!-- smolpaws-operator:${request.id}:${state} -->`,
        `@${mentionLogin} mention router needs attention: **${state}** for \`${request.id}\` (${request.provider}).`,
        "",
        quoted,
      ].join("\n");
      await github.postIssueComment(target.repoFullName, target.issueNumber, comment);
    },
  };
}

/** Payload sent to SmolPaws's usual channel (relay host). */
export interface OperatorRelayPayload {
  kind: "mention_router.operator_notice";
  requestId: string;
  state: RequestState;
  provider: RouterRequest["provider"];
  repoFullName: string;
  threadNumber: number;
  sessionId: string | null;
  body: string;
}

/** Placeholder: the integrator supplies an authenticated JSON poster for the relay channel. */
export function createRelayOperatorNotifier(postJson: (payload: OperatorRelayPayload) => Promise<void>): OperatorNotifier {
  return {
    async notify(request, state, body) {
      await postJson({
        kind: "mention_router.operator_notice",
        requestId: request.id,
        state,
        provider: request.provider,
        repoFullName: request.repoFullName,
        threadNumber: request.threadNumber,
        sessionId: request.providerSessionId,
        body: defangCommands(scrubString(body)),
      });
    },
  };
}
