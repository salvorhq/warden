/** warden agent: the MCP clients and their approval paths. Tokens are under warden token. */
import { AGENT_PICKS, agentConfig, agentIdProblem, agentPick, NO_MCP_URL, type AgentPick } from "../setup/agent-config.js";
import { isRemote } from "../setup/connect.js";
import { guided, terminal } from "./interactive.js";
import type { Prompter } from "./prompts.js";
import { localMcpUrl } from "./web.js";
import { renderAgents, text } from "./list-views.js";
import { renderAgentCreated, renderAgentUpdated } from "./detail-views.js";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { privateWrite } from "../token-files.js";
import { UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

export async function agentQuestions(prompt: Prompter, taken: Set<string>, hasToken: (id: string) => boolean) {
  const preset = await prompt.select({ message: "Choose an agent", options: [
    ...AGENT_PICKS.map(p => ({ value: p.id, label: p.label, hint: p.hint })),
    { value: "custom", label: "Custom agent ID" },
  ] });
  let id: string;
  let showOnly: boolean;
  for (;;) {
    let initial = preset === "custom" ? "" : preset;
    for (let n = 2; initial && (taken.has(initial) || hasToken(initial)); n++) initial = preset + "-" + n;
    id = await prompt.text({ message: "Agent ID", initial, required: true, display: text,
      validate: value => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)
        ? "Use 1 to 64 characters. Start with a-z or 0-9. You can also use - and _."
        : agentIdProblem(value) ?? (taken.has(value) ? "This ID already exists. Enter another ID." : undefined) });
    showOnly = hasToken(id);
    if (!showOnly || await prompt.confirm({
      message: "A saved token file already exists. Show the new token once?",
      initial: false, yes: "Show once", no: "Choose another ID",
    })) break;
  }
  const pick: AgentPick = preset === "custom" ? agentPick(id) : { ...agentPick(preset), id };
  const mode = await prompt.select({ message: "Choose the approval mode", options: [
    { value: "client", label: "Client", hint: "Answer in the client with MCP elicitation" },
    { value: "owner", label: "Owner only", hint: "Use warden approve or the dashboard" },
  ] });
  const save = !showOnly && await prompt.confirm({ message: "Save the token to a private file?", initial: true,
    yes: "Save to a file", no: "Show once" });
  return { pick, args: [id, ...(mode === "owner" ? ["--owner-approval"] : []), ...(save ? ["--save-token"] : [])], save };
}

export const agent: Command = async (sub, rest, { io, openManaged }) => {
  if (!["add", "approval", "list", "remove", "rename"].includes(sub ?? "")) return UNKNOWN;
  const { app, config } = openManaged();
  function add(rest: string[]): number {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { "chat-approval": { type: "boolean" }, "owner-approval": { type: "boolean" }, "save-token": { type: "boolean" }, "prompt-wait": { type: "string" } },
    });
    const id = positionals[0];
    if (!id || positionals.length !== 1) throw new Error("agent add needs one <id>");
    if (values["owner-approval"] && values["chat-approval"]) {
      throw new Error("Use --owner-approval or --chat-approval, not both.");
    }
    const wait = values["prompt-wait"] ? Number(values["prompt-wait"]) : undefined;
    if (wait !== undefined && (!Number.isFinite(wait) || wait <= 0)) throw new Error("--prompt-wait must be a positive number");
    const { token } = app.db.transaction(() => {
      if (values["save-token"] && existsSync(paths.agentToken(id))) throw new Error("The saved token file already exists.");
      const created = app.agents.add(id, {
        chatApproval: values["chat-approval"] ?? false, promptWaitS: wait,
        approvalMode: values["owner-approval"] ? "owner" : "client",
      });
      if (values["save-token"]) privateWrite(paths.agentToken(id), created.token + "\n");
      return created;
    }).immediate();
    if (io.ui?.tty) {
      for (const line of renderAgentCreated(io.ui, {
        id, approvalMode: values["owner-approval"] ? "owner" : "client",
        chatApproval: values["chat-approval"] ?? false, promptWaitS: wait,
        ...(values["save-token"] ? { savedPath: paths.agentToken(id) } : { token }),
      })) io.out(line);
    } else {
      io.out(values["save-token"] ? `Agent "${id}" created. Token saved to ${paths.agentToken(id)}` :
        `Agent "${id}" created. Token (shown once, store it now):\n${token}`);
    }
    return 0;
  }
  if (sub === "add") {
    const tty = rest.length === 0 && terminal(io);
    if (!tty) return add(rest);
    return guided(tty, "warden agent add", async (prompt, view) => {
      const { pick, args, save } = await agentQuestions(prompt, new Set(app.agents.list().map(a => a.id)),
        id => existsSync(paths.agentToken(id)));
      add(args);
      const url = localMcpUrl(config) ?? NO_MCP_URL;
      const home = paths.home();
      view.config(pick.label, agentConfig(pick, { url, home: home === paths.defaultHome() ? undefined : home,
        macos: process.platform === "darwin" && !isRemote(), saved: save }));
      if (url === NO_MCP_URL) view.say("Replace " + NO_MCP_URL + " with the address of your MCP proxy.");
      return 0;
    });
  }
  if (sub === "list") {
    const agents = app.agents.list();
    if (io.ui?.tty) {
      for (const line of renderAgents(io.ui, agents)) io.out(line);
      return 0;
    }
    for (const a of agents)
      io.out(`${a.id}\tapproval=${a.approval_mode}\tchat_approval=${a.chat_approval}\tprompt_wait=${a.prompt_wait_s ?? "default"}\t${a.created_at}`);
    return 0;
  }
  if (sub === "approval" && rest.length === 2) {
    const [id, mode] = rest as [string, string];
    if (mode !== "owner" && mode !== "client") throw new Error("Use owner or client for the approval mode.");
    app.agents.setApprovalMode(id, mode);
    if (io.ui?.tty) {
      for (const line of renderAgentUpdated(io.ui, { command: "approval", id,
        detail: `Agent "${id}" uses ${mode} approval.`, next: "Reconnect the client." })) io.out(line);
    } else {
      io.out(`Agent "${id}" uses ${mode} approval. Reconnect the client.`);
    }
    return 0;
  }
  if (sub === "rename" && rest.length === 2) {
    const [id, nextId] = rest as [string, string];
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(nextId)) throw new Error("Invalid agent ID.");
    const canonical = existsSync(paths.agentToken(id));
    const oldToken = canonical ? paths.agentToken(id) : paths.legacyToken(id);
    const nextToken = canonical ? paths.agentToken(nextId) : paths.legacyToken(nextId);
    const moveToken = id !== nextId && (canonical || !["funnel", "funnel-upstream"].includes(id)) && existsSync(oldToken) &&
      app.agents.verify(readFileSync(oldToken, "utf8").trim())?.id === id;
    if (moveToken && existsSync(nextToken)) throw new Error("The destination token file already exists.");
    const funnelPath = paths.funnelFile();
    const backendPath = paths.funnelUpstreamToken();
    const funnel = existsSync(funnelPath) && existsSync(backendPath) && app.agents.verify(readFileSync(backendPath, "utf8").trim())?.id === id
      ? JSON.parse(readFileSync(funnelPath, "utf8")) as Record<string, unknown> : undefined;
    app.agents.rename(id, nextId);
    if (moveToken) renameSync(oldToken, nextToken);
    if (funnel) {
      writeFileSync(funnelPath, JSON.stringify({ ...funnel, upstreamAgent: nextId }, null, 2) + "\n", { mode: 0o600 });
    }
    if (io.ui?.tty) {
      for (const line of renderAgentUpdated(io.ui, { command: "rename", id,
        detail: `Renamed "${id}" to "${nextId}". The token is unchanged.`, next: "Reconnect the client." })) io.out(line);
    } else {
      io.out(`Renamed "${id}" to "${nextId}". The token is unchanged. Reconnect the client.`);
    }
    return 0;
  }
  if (sub === "remove" && rest[0]) return app.agents.remove(rest[0]) ? 0 : (io.err(`No agent "${rest[0]}"`), 1);
  return UNKNOWN;
};
