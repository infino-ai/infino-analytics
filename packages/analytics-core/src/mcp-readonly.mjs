// Runs the Infino MCP server behind a read-only filter, for every harness.
//
//   node mcp-readonly.mjs <path to @infino-ai/mcp-server entry>
//
// The server exposes its whole toolset, writes included, and leaves the limit
// to the API key's scope. An analytics agent never needs to write, so the
// filter answers for the server: tools/list only returns READ_TOOLS, and a
// tools/call for anything else is refused here and never reaches it. A tool
// added in a later server release is refused until someone lists it.
//
// The server is also started in its own read-only mode (INFINO_MCP_READ_ONLY),
// which is what keeps infino_sql to reads on every kind of connection, a local
// path or a bucket included, and held to the database it was pointed at
// (INFINO_MCP_SCOPE). The list here stays the kit's guard; the server's mode
// is a second one behind it.
//
// A read call then passes the deployment's query policy, when FINO_QUERY_POLICY
// names one (query-policy.mjs); a refused call never reaches the server.
//
// The server also gets only the environment it needs. Harness processes hold
// model provider keys, and none of those belong in the process that runs the
// agent's queries.
//
// Plain JavaScript, so it runs under any Node without type stripping. MCP's
// stdio transport is newline-delimited JSON-RPC, which is all this parses.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkQuery, loadQueryPolicy, refusalText } from "./query-policy.mjs";

export const READ_TOOLS = new Set([
  "infino_list_tables",
  "infino_describe_table",
  "infino_sql",
  "infino_count",
  "infino_keyword_search",
  "infino_hybrid_search",
  "infino_semantic_search",
  "infino_exact_match",
  "infino_token_match",
  // Offered only on an Infino Cloud account with the agent tools on; the
  // server's descriptions there point the model at them.
  "infino_find",
  "infino_read",
  "infino_describe_columns",
  "infino_join_keys",
]);

/** The environment the server may see, plus the two settings the filter sets
 * itself. Read-only mode cannot be switched off from the environment; the
 * scope is a default a deployment may change. */
export function serverEnv(env) {
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => KEEP_ENV.test(key)));
  return { INFINO_MCP_SCOPE: "database", ...kept, INFINO_MCP_READ_ONLY: "1" };
}

// Case-insensitive: Windows keeps each key's own case (Path, SystemRoot).
// Proxy and CA settings stay, because the server's local embedder downloads
// its model on first use, which a proxy or a TLS-inspecting CA must not break.
const KEEP_ENV =
  /^(PATH|HOME|USERPROFILE|TMPDIR|TEMP|TMP|SYSTEMROOT|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|INFINO_.+)$/i;

/** What to do with one message from the client: forward it, or answer it
 * here with `reply`. */
export function screenRequest(message) {
  if (message?.method !== "tools/call") return { forward: true };
  const name = message.params?.name;
  if (READ_TOOLS.has(name)) return { forward: true };
  return {
    forward: false,
    reply: {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: `${name} is not available: this agent is read-only` }],
        isError: true,
      },
    },
  };
}

/** The deployment's query policy (query-policy.mjs) on a read call the
 * filter would forward: null to forward it, or the refusal to answer with. */
export async function screenCall(message, policy) {
  if (!policy || message?.method !== "tools/call") return null;
  const name = message.params?.name;
  const reason = await checkQuery(policy, name, message.params?.arguments);
  if (!reason) return null;
  return {
    jsonrpc: "2.0",
    id: message.id,
    result: { content: [{ type: "text", text: refusalText(name, reason) }], isError: true },
  };
}

const SQL_READ_ONLY_NOTE = "Read-only here: only SELECT and WITH queries run, and any write is refused.";

/** A tools/list result with everything outside READ_TOOLS removed, and
 * infino_sql described as the read-only tool it is behind this filter. */
export function screenToolList(result) {
  if (!result || !Array.isArray(result.tools)) return result;
  return { ...result, tools: result.tools.filter((tool) => READ_TOOLS.has(tool.name)).map(describeReadOnly) };
}

// The server describes infino_sql as accepting DDL and DML and marks it
// destructive. Passed through, that invites the model to write and spend a
// turn on each refusal.
function describeReadOnly(tool) {
  if (tool.name !== "infino_sql") return tool;
  const description = String(tool.description ?? "")
    .replace(/\s*Any single statement[^.]*\./i, "")
    .trim();
  return {
    ...tool,
    // The server in read-only mode already says so; the note is for one that
    // does not.
    description: /read-only/i.test(description) ? description : `${description} ${SQL_READ_ONLY_NOTE}`.trim(),
    annotations: { ...tool.annotations, readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  };
}

function run(entry, policy) {
  const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "inherit"], env: serverEnv(process.env) });
  const listRequests = new Set();
  const send = (stream, message) => stream.write(`${JSON.stringify(message)}\n`);

  // Lines are screened one after another: the policy may be async, and the
  // server must still see messages in the order the client sent them.
  let queue = Promise.resolve();
  const screenLine = async (line) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      child.stdin.write(`${line}\n`);
      return;
    }
    // A JSON-RPC batch is screened message by message; refusals are answered
    // here and the rest goes on as a smaller batch.
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const forwarded = [];
    for (const message of messages) {
      const verdict = screenRequest(message);
      const refusal = verdict.forward ? await screenCall(message, policy) : verdict.reply;
      if (refusal) {
        send(process.stdout, refusal);
        continue;
      }
      if (message?.method === "tools/list" && message.id !== undefined) listRequests.add(message.id);
      forwarded.push(message);
    }
    if (forwarded.length > 0) send(child.stdin, Array.isArray(parsed) ? forwarded : forwarded[0]);
  };

  createInterface({ input: process.stdin })
    .on("line", (line) => {
      queue = queue.then(() => screenLine(line));
    })
    .on("close", () => {
      queue = queue.then(() => child.stdin.end());
    });

  createInterface({ input: child.stdout }).on("line", (line) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      process.stdout.write(`${line}\n`);
      return;
    }
    const screen = (message) => {
      if (message?.id === undefined || !listRequests.has(message.id) || !message.result) return message;
      listRequests.delete(message.id);
      return { ...message, result: screenToolList(message.result) };
    };
    send(process.stdout, Array.isArray(parsed) ? parsed.map(screen) : screen(parsed));
  });

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

// Run only as a script, not when imported for its screening functions.
// Compared as real paths: workspaces reach this file through a symlink.
const isMain = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const entry = process.argv[2];
  if (!entry) {
    console.error("usage: node mcp-readonly.mjs <mcp server entry>");
    process.exit(2);
  }
  // FINO_QUERY_POLICY, when set, must load: serving without it would drop the
  // guard the deployment asked for.
  loadQueryPolicy().then(
    (policy) => run(entry, policy),
    (err) => {
      console.error(`could not load the query policy: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    },
  );
}
