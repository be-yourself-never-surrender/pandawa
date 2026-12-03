import { resolveTeamWorkspaceDir } from "../config.js";
import { getDb } from "../db/database.js";
import { collectContextFromPath, collectProgressiveBrainContext } from "../brains/brainFs.js";
import type { ProviderRecord } from "../providers/llmClient.js";

export interface AgentRecord {
  id: string;
  slug: string;
  name: string;
  title: string;
  role_description: string;
  avatar: string;
  color: string;
  provider_id: string | null;
  model: string;
  purpose: string;
  temperature: number;
  max_tokens: number;
  max_iterations?: number;
  system_prompt: string;
  tool_packs_json: string;
  enabled: number;
}

export interface BrainRecord {
  id: string;
  slug: string;
  name: string;
  layer: "main" | "team" | "personal";
  description: string;
  folder_path: string;
  color: string;
  sync_policy: string;
}

interface CanvasNodeRow {
  id: string;
  type: string;
  ref_id: string;
  label: string;
  data_json: string;
}

interface CanvasEdgeRow {
  id: string;
  source: string;
  target: string;
  relation: string;
  permission: string;
  label: string;
}

export interface CompiledAgentRuntime {
  agent: AgentRecord;
  provider: ProviderRecord | null;
  model: string;
  fallbackProviders: Array<{ provider: ProviderRecord; model: string }>;
  mainBrains: Array<BrainRecord & { permission: string }>;
  teamBrains: Array<BrainRecord & { permission: string }>;
  mountedKnowledge: Array<{ path: string; permission: string; files: Array<{ path: string; content: string }> }>;
  writablePrefixes: string[];
  toolPacks: string[];
  peers: Array<{ id: string; name: string; title: string; purpose: string; model: string }>;
  systemPrompt: string;
  summary: {
    totalFiles: number;
    totalChars: number;
    brainNames: string[];
    mountedPaths: string[];
  };
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function formatProgressiveIndexBlock(
  indexedFiles: Array<{ path: string; title: string; summary: string; links: string[] }>,
  heading: string,
  options?: { maxDirectEntries?: number; maxChars?: number }
): string {
  if (!indexedFiles || indexedFiles.length === 0) return "";
  const maxDirectEntries = options?.maxDirectEntries ?? 30;
  const maxChars = options?.maxChars ?? 6_000;

  // Prioritize shallower & entry-point files (docs, guides, SKILL.md, root notes)
  const prioritized = [...indexedFiles].sort((a, b) => {
    const depthA = a.path.split("/").length;
    const depthB = b.path.split("/").length;
    const entryA = /(?:readme|guide|index|flowmap|agents|soul|skill)\.md$/i.test(a.path) ? 0 : 1;
    const entryB = /(?:readme|guide|index|flowmap|agents|soul|skill)\.md$/i.test(b.path) ? 0 : 1;
    if (depthA !== depthB) return depthA - depthB;
    if (entryA !== entryB) return entryA - entryB;
    return a.path.localeCompare(b.path);
  });

  const parts: string[] = [`\n\n### ${heading}`];
  let budget = maxChars;

  // For large vaults (> maxDirectEntries files), emit a compact directory map first so the full taxonomy stays visible
  if (indexedFiles.length > maxDirectEntries) {
    const dirCounts = new Map<string, number>();
    for (const item of indexedFiles) {
      const segs = item.path.split("/");
      const folderKey = segs.length <= 2 ? segs[0] : segs.slice(0, Math.min(segs.length - 1, 5)).join("/");
      dirCounts.set(folderKey, (dirCounts.get(folderKey) || 0) + 1);
    }
    const dirLines = Array.from(dirCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 24)
      .map(([dir, count]) => `- \`${dir}/\` (${count} files)`);
    const dirBlock = `Directory overview (${indexedFiles.length} total indexed files — use \`brain_search\`, \`brain_semantic_search\`, or \`brain_list\` to explore any folder):\n${dirLines.join("\n")}\n\nKey entry points:`;
    parts.push(dirBlock);
    budget -= dirBlock.length;
  }

  const lines: string[] = [];
  let shown = 0;
  const entryCap = indexedFiles.length > maxDirectEntries ? Math.min(22, maxDirectEntries) : maxDirectEntries;

  for (const i of prioritized) {
    if (shown >= entryCap || budget <= 180) break;
    const summaryText = (i.summary || "(note)").slice(0, 120);
    const linkText =
      i.links.length > 0 ? ` [links: ${i.links.slice(0, 4).map((l) => `[[${l}]]`).join(", ")}]` : "";
    const line = `- \`${i.path}\` — **${i.title.slice(0, 80)}**: ${summaryText}${linkText}`;
    if (line.length + 1 > budget) break;
    lines.push(line);
    budget -= line.length + 1;
    shown++;
  }

  if (lines.length > 0) parts.push(lines.join("\n"));
  const omitted = indexedFiles.length - shown;
  if (omitted > 0) {
    parts.push(
      `_(+${omitted} additional files indexed in FTS5 & semantic search — call \`brain_search\`, \`brain_semantic_search\`, \`brain_list\`, or \`brain_read\` on demand.)_`
    );
  }
  return parts.join("\n");
}

export function compileAgentRuntime(agentId: string, teamId?: string, sessionId?: string): CompiledAgentRuntime {
  const db = getDb();
  const agent = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId) as AgentRecord | undefined;
  if (!agent) {
    throw new Error(`Agent not found: ${agentId}`);
  }

  const nodes = db.prepare("SELECT id, type, ref_id, label, data_json FROM canvas_nodes").all() as unknown as CanvasNodeRow[];
  const edges = db.prepare("SELECT id, source, target, relation, permission, label FROM canvas_edges").all() as unknown as CanvasEdgeRow[];
  const allBrains = db.prepare("SELECT * FROM brains").all() as unknown as BrainRecord[];
  const allProviders = db.prepare("SELECT * FROM providers").all() as unknown as ProviderRecord[];
  const allAgents = db.prepare("SELECT * FROM agents WHERE enabled = 1").all() as unknown as AgentRecord[];

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const brainById = new Map(allBrains.map((b) => [b.id, b]));
  const providerById = new Map(allProviders.map((p) => [p.id, p]));

  // Find canvas node(s) representing this agent
  const agentNodeIds = new Set(
    nodes
      .filter((n) => n.type === "agent" && (n.ref_id === agent.id || parseJson<{ agentId?: string }>(n.data_json, {}).agentId === agent.id))
      .map((n) => n.id)
  );

  // Helper: get adjacent nodes connected to any node in a set
  function getNeighbors(nodeIds: Set<string>): Array<{ node: CanvasNodeRow; edge: CanvasEdgeRow }> {
    const out: Array<{ node: CanvasNodeRow; edge: CanvasEdgeRow }> = [];
    for (const e of edges) {
      if (nodeIds.has(e.target) && nodeById.has(e.source)) {
        out.push({ node: nodeById.get(e.source)!, edge: e });
      } else if (nodeIds.has(e.source) && nodeById.has(e.target)) {
        out.push({ node: nodeById.get(e.target)!, edge: e });
      }
    }
    return out;
  }

  const mainBrainsMap = new Map<string, BrainRecord & { permission: string }>();
  const teamBrainsMap = new Map<string, BrainRecord & { permission: string }>();
  const knowledgeMounts = new Map<string, string>(); // path -> permission
  const toolPacksSet = new Set<string>(parseJson<string[]>(agent.tool_packs_json, ["brain", "team"]));
  const peerAgentIds = new Set<string>();

  const wiredProviders: Array<{ providerId: string; model: string; purpose: string }> = [];

  const targetTeamRow = teamId
    ? (db
        .prepare("SELECT team_brain_id, lead_agent_id, reviewer_agent_id, sender_agent_id FROM teams WHERE id = ?")
        .get(teamId) as
        | {
            team_brain_id?: string | null;
            lead_agent_id?: string | null;
            reviewer_agent_id?: string | null;
            sender_agent_id?: string | null;
          }
        | undefined)
    : undefined;

  if (teamId) {
    toolPacksSet.add("team");
  }

  const matchesTargetTeamBrain = (node: CanvasNodeRow, data: Record<string, unknown>): boolean => {
    if (!teamId) return true;
    return (
      (Boolean(targetTeamRow?.team_brain_id) && node.ref_id === targetTeamRow!.team_brain_id) ||
      data.teamId === teamId
    );
  };

  // 1. Direct neighbors of Agent on Canvas
  const directNeighbors = getNeighbors(agentNodeIds);
  const connectedMainBrainNodeIds = new Set<string>();
  const connectedTeamBrainNodeIds = new Set<string>();

  for (const { node, edge } of directNeighbors) {
    const data = parseJson<Record<string, unknown>>(node.data_json, {});
    if (node.type === "main_brain") {
      const b = brainById.get(node.ref_id);
      if (b) {
        mainBrainsMap.set(b.id, { ...b, permission: edge.permission || b.sync_policy });
        connectedMainBrainNodeIds.add(node.id);
      }
    } else if (node.type === "team_brain") {
      if (matchesTargetTeamBrain(node, data)) {
        const b = brainById.get(node.ref_id);
        if (b) {
          teamBrainsMap.set(b.id, { ...b, permission: edge.permission || b.sync_policy });
          connectedTeamBrainNodeIds.add(node.id);
        }
      }
    } else if (node.type === "provider") {
      const pid = (typeof data.providerId === "string" && data.providerId.trim()) || node.ref_id || "";
      const mdl = typeof data.model === "string" ? data.model.trim() : "";
      const purp = typeof data.purpose === "string" ? data.purpose.trim().toLowerCase() : "";
      if (pid) {
        wiredProviders.push({ providerId: pid, model: mdl, purpose: purp });
      }
    } else if (node.type === "knowledge") {
      const p = (data.path as string) || node.ref_id;
      if (p) knowledgeMounts.set(p, edge.permission || "read_write");
    } else if (node.type === "toolpack") {
      const packs = Array.isArray(data.packs) ? (data.packs as string[]) : [];
      for (const pk of packs) toolPacksSet.add(pk);
    } else if (node.type === "agent") {
      const peerId = (data.agentId as string) || node.ref_id;
      if (peerId && peerId !== agent.id) peerAgentIds.add(peerId);
    }
  }

  // If running under a specific teamId, guarantee that team's brain is mounted and traversed
  if (teamId) {
    if (targetTeamRow?.team_brain_id && brainById.has(targetTeamRow.team_brain_id)) {
      const tb = brainById.get(targetTeamRow.team_brain_id)!;
      if (!teamBrainsMap.has(tb.id)) {
        teamBrainsMap.set(tb.id, { ...tb, permission: tb.sync_policy || "read_write" });
      }
    }
    for (const n of nodes) {
      if (n.type === "team_brain") {
        const nd = parseJson<Record<string, unknown>>(n.data_json, {});
        if (matchesTargetTeamBrain(n, nd)) {
          connectedTeamBrainNodeIds.add(n.id);
        }
      }
    }
  }

  // 2. Traverse Team Brain -> Main Brain / Knowledge / Sibling Agents ONLY (never main_brain -> agent!)
  const teamBrainPeerIds = new Set<string>();
  const teamBrainNeighbors = getNeighbors(connectedTeamBrainNodeIds);
  for (const { node, edge } of teamBrainNeighbors) {
    const data = parseJson<Record<string, unknown>>(node.data_json, {});
    if (node.type === "main_brain") {
      const b = brainById.get(node.ref_id);
      if (b && !mainBrainsMap.has(b.id)) {
        mainBrainsMap.set(b.id, { ...b, permission: edge.permission || b.sync_policy });
        connectedMainBrainNodeIds.add(node.id);
      }
    } else if (node.type === "knowledge") {
      const p = (data.path as string) || node.ref_id;
      if (p && !knowledgeMounts.has(p)) {
        knowledgeMounts.set(p, edge.permission || "read");
      }
    } else if (node.type === "agent") {
      const peerId = (data.agentId as string) || node.ref_id;
      if (peerId && peerId !== agent.id) {
        teamBrainPeerIds.add(peerId);
        peerAgentIds.add(peerId);
      }
    }
  }

  // Strictly scope peer teammates when executing under a specific teamId (prevent cross-team consult bleed)
  if (teamId) {
    const scopedPeers = new Set<string>(teamBrainPeerIds);
    for (const rid of [
      targetTeamRow?.lead_agent_id,
      targetTeamRow?.reviewer_agent_id,
      targetTeamRow?.sender_agent_id,
    ]) {
      if (rid && rid !== agent.id) scopedPeers.add(rid);
    }
    peerAgentIds.clear();
    for (const pid of scopedPeers) peerAgentIds.add(pid);
  }

  // 3. Traverse Main Brain -> Knowledge ONLY (never leak other teams' agents via main_brain)
  const mainBrainNodeIds = new Set([
    ...connectedMainBrainNodeIds,
    ...nodes.filter((n) => n.type === "main_brain" && mainBrainsMap.has(n.ref_id)).map((n) => n.id),
  ]);
  for (const { node, edge } of getNeighbors(mainBrainNodeIds)) {
    if (node.type === "knowledge") {
      const data = parseJson<Record<string, unknown>>(node.data_json, {});
      const p = (data.path as string) || node.ref_id;
      if (p && !knowledgeMounts.has(p)) {
        knowledgeMounts.set(p, edge.permission || "read");
      }
    }
  }

  // Resolve Provider & Model strictly paired per provider record (never mix across providers)
  const validWiredProviders = wiredProviders.filter((wp) => providerById.has(wp.providerId));
  const pickBestWiredProvider = (list: typeof wiredProviders) => {
    if (list.length === 0) return undefined;
    const enabledList = list.filter((w) => providerById.get(w.providerId)!.enabled === 1);
    const pool = enabledList.length > 0 ? enabledList : list;
    return (
      pool.find((w) => w.purpose.includes("primary")) ||
      pool.find((w) => !w.purpose.includes("fallback") && !w.purpose.includes("backup")) ||
      pool[0]
    );
  };

  let provider: ProviderRecord | null = agent.provider_id ? providerById.get(agent.provider_id) || null : null;
  let model = "";
  if (provider) {
    const matchingWired = pickBestWiredProvider(
      validWiredProviders.filter((w) => w.providerId === provider!.id)
    );
    model = (agent.model || "").trim() || matchingWired?.model || provider.default_model || "";
  } else {
    const chosenWired = pickBestWiredProvider(validWiredProviders);
    if (chosenWired) {
      provider = providerById.get(chosenWired.providerId) || null;
      // Do not reuse stale agent.model when agent.provider_id pointed to a missing provider
      model =
        (!agent.provider_id ? (agent.model || "").trim() : "") ||
        chosenWired.model ||
        provider?.default_model ||
        "";
    } else {
      model = (agent.model || "").trim();
    }
  }

  // Only explicitly wired provider nodes on Canvas act as fallback providers for this agent
  const fallbackProviders: Array<{ provider: ProviderRecord; model: string }> = [];
  const seenFallbackIds = new Set<string>(provider ? [provider.id] : []);
  for (const wp of validWiredProviders) {
    if (seenFallbackIds.has(wp.providerId)) continue;
    const p = providerById.get(wp.providerId);
    if (!p || p.enabled !== 1) continue;
    seenFallbackIds.add(p.id);
    fallbackProviders.push({
      provider: p,
      model: wp.model || p.default_model || "",
    });
  }

  // Always auto-check personal folder `agents/<slug>` if it exists and wasn't explicitly mounted
  const defaultPersonalFolder = `agents/${agent.slug}`;
  if (!knowledgeMounts.has(defaultPersonalFolder)) {
    const check = collectContextFromPath(defaultPersonalFolder, 100);
    if (check.files.length > 0) {
      knowledgeMounts.set(defaultPersonalFolder, "read_write");
    }
  }

  // Collect all Brain & Knowledge files
  const mainBrains = Array.from(mainBrainsMap.values());
  const teamBrains = Array.from(teamBrainsMap.values());
  const writablePrefixes: string[] = [];

  const promptSections: string[] = [];
  let totalFiles = 0;

  // Identity header
  promptSections.push(
    `# PANDAWA AGENT IDENTITY\n` +
      `- Name: **${agent.name}** (${agent.title || agent.purpose})\n` +
      `- Purpose: ${agent.purpose}\n` +
      `- Role: ${agent.role_description}\n` +
      (agent.system_prompt ? `\n${agent.system_prompt}\n` : "")
  );

  // Layer 1: Main Brain (Progressive Disclosure + [[wikilink]] auto-follow)
  if (mainBrains.length > 0) {
    const mbBlocks: string[] = [];
    for (const mb of mainBrains) {
      if (mb.permission === "read_write" || mb.permission === "sync") {
        writablePrefixes.push(mb.folder_path);
      }
      const prog = collectProgressiveBrainContext(mb.folder_path, 16_000);
      totalFiles += prog.totalFiles;
      const body = prog.coreFiles
        .map((f) => `### File: ${f.path}${f.viaLink ? " (linked via [[wikilink]])" : ""}\n${f.content}`)
        .join("\n\n");
      const indexBlock = formatProgressiveIndexBlock(
        prog.indexedFiles,
        "On-Demand Brain Knowledge & Skills (use `brain_read` to open full file)"
      );
      mbBlocks.push(`## Main Brain: ${mb.name} (${mb.folder_path}, access: ${mb.permission})\n${body}${indexBlock}`);
    }
    promptSections.push(`# LAYER 1 — MAIN BRAIN (GLOBAL KNOWLEDGE & DHARMA)\n${mbBlocks.join("\n\n")}`);
  }

  // Layer 2: Team / Group Brain (Progressive Disclosure + [[wikilink]] auto-follow)
  if (teamBrains.length > 0) {
    const tbBlocks: string[] = [];
    for (const tb of teamBrains) {
      if (tb.permission === "read_write" || tb.permission === "sync") {
        writablePrefixes.push(tb.folder_path);
      }
      const prog = collectProgressiveBrainContext(tb.folder_path, 16_000);
      totalFiles += prog.totalFiles;
      const body = prog.coreFiles
        .map((f) => `### File: ${f.path}${f.viaLink ? " (linked via [[wikilink]])" : ""}\n${f.content}`)
        .join("\n\n");
      const indexBlock = formatProgressiveIndexBlock(
        prog.indexedFiles,
        "Team Skills & Reference Notes (open on-demand with `brain_read`)"
      );
      tbBlocks.push(`## Team Brain: ${tb.name} (${tb.folder_path}, access: ${tb.permission})\n${body}${indexBlock}`);
    }
    promptSections.push(`# LAYER 2 — TEAM / GROUP BRAIN (SHARED TEAM CONTEXT)\n${tbBlocks.join("\n\n")}`);
  }

  // Layer 3: Directly Wired Knowledge Files & Folders (avoid duplicating already-loaded brain folder files)
  const loadedBrainFolders = new Set([...mainBrains.map((b) => b.folder_path), ...teamBrains.map((b) => b.folder_path)]);
  const mountedKnowledge: Array<{ path: string; permission: string; files: Array<{ path: string; content: string }> }> = [];
  const knowledgeBlocks: string[] = [];

  for (const [kPath, perm] of knowledgeMounts.entries()) {
    if (perm === "read_write" || perm === "sync") {
      writablePrefixes.push(kPath);
    }
    const alreadyCovered = Array.from(loadedBrainFolders).some(
      (bf) => kPath === bf || kPath.startsWith(`${bf}/`)
    );
    const collected = collectContextFromPath(kPath, 8000);
    mountedKnowledge.push({ path: kPath, permission: perm, files: collected.files });
    if (!alreadyCovered && collected.files.length > 0) {
      totalFiles += collected.files.length;
      const body = collected.files.map((f) => `### Mounted: ${f.path} (${perm})\n${f.content}`).join("\n\n");
      knowledgeBlocks.push(body);
    }
  }
  if (knowledgeBlocks.length > 0) {
    promptSections.push(`# LAYER 3 — CONNECTED PERSONAL & CUSTOM KNOWLEDGE\n${knowledgeBlocks.join("\n\n")}`);
  }

  // Layer 4: Episodic Memories from Connected Brains
  const connectedBrainIds = [...mainBrains.map((b) => b.id), ...teamBrains.map((b) => b.id)];
  if (connectedBrainIds.length > 0) {
    const placeholders = connectedBrainIds.map(() => "?").join(",");
    const mems = db
      .prepare(
        `SELECT category, content, importance, created_at FROM memories
         WHERE brain_id IN (${placeholders})
         ORDER BY importance DESC, created_at DESC LIMIT 15`
      )
      .all(...connectedBrainIds) as Array<{ category: string; content: string; importance: number; created_at: string }>;
    if (mems.length > 0) {
      promptSections.push(
        `# PERSISTENT EPISODIC MEMORIES\n` +
          mems.map((m) => `- [${m.category} | p${m.importance}] ${m.content}`).join("\n")
      );
    }
  }

  // Layer 5: Peer Teammates & Live Team Blackboard
  const peers = allAgents
    .filter((a) => peerAgentIds.has(a.id))
    .map((a) => ({
      id: a.id,
      name: a.name,
      title: a.title,
      purpose: a.purpose,
      model: a.model,
    }));

  if (peers.length > 0) {
    promptSections.push(
      `# CONNECTED TEAMMATES (AGENTIC TEAM — PEER COLLABORATION)\n` +
        `You collaborate horizontally as peers (NOT sub-agents). Teammates sharing your Team Brain:\n` +
        peers.map((p) => `- **${p.name}** (${p.title} | purpose: ${p.purpose} | model: ${p.model || "default"})`).join("\n")
    );
  }

  if (teamId) {
    const bbRows = db
      .prepare(
        `SELECT author_name, entry_type, title, content, created_at FROM blackboard_entries
         WHERE team_id = ? ${sessionId ? "AND (session_id = ? OR session_id = '')" : ""}
         ORDER BY created_at DESC LIMIT 12`
      )
      .all(...(sessionId ? [teamId, sessionId] : [teamId])) as Array<{
      author_name: string;
      entry_type: string;
      title: string;
      content: string;
    }>;
    if (bbRows.length > 0) {
      promptSections.push(
        `# LIVE TEAM BLACKBOARD\n` +
          bbRows
            .reverse()
            .map((r) => `- **[${r.entry_type.toUpperCase()}] ${r.title}** (by ${r.author_name}): ${r.content}`)
            .join("\n")
      );
    }

    // Live Team Messages & Shared Tasks awareness
    const msgRows = db
      .prepare(
        `SELECT from_agent, to_agent, kind, content FROM team_messages
         WHERE team_id = ? ${sessionId ? "AND (session_id = ? OR session_id = '')" : ""}
         ORDER BY created_at DESC LIMIT 10`
      )
      .all(...(sessionId ? [teamId, sessionId] : [teamId])) as Array<{
      from_agent: string;
      to_agent: string;
      kind: string;
      content: string;
    }>;
    if (msgRows.length > 0) {
      promptSections.push(
        `# LIVE TEAM MESSAGES (INTER-AGENT CHANNEL)\n` +
          msgRows
            .reverse()
            .map((m) => `- **[${m.kind}] ${m.from_agent} → ${m.to_agent}:** ${m.content}`)
            .join("\n")
      );
    }

    const openTasks = db
      .prepare(
        `SELECT id, title, owner_agent, status, notes FROM team_tasks
         WHERE team_id = ? AND status != 'done' ${sessionId ? "AND (session_id = ? OR session_id = '')" : ""}
         ORDER BY updated_at DESC LIMIT 12`
      )
      .all(...(sessionId ? [teamId, sessionId] : [teamId])) as Array<{
      id: string;
      title: string;
      owner_agent: string;
      status: string;
      notes: string;
    }>;
    if (openTasks.length > 0) {
      promptSections.push(
        `# SHARED TEAM TASK BOARD (ACTIVE)\n` +
          openTasks
            .map((t) => `- [${t.status.toUpperCase()}] \`${t.id}\` **${t.title}** (owner: ${t.owner_agent || "unassigned"})${t.notes ? ` — ${t.notes}` : ""}`)
            .join("\n")
      );
    }

    promptSections.push(
      `# TEAM ISOLATED WORKSPACE\n` +
        `- Dedicated Team Workspace Root: \`${resolveTeamWorkspaceDir(teamId)}\`\n` +
        `- All \`workspace_*\`, \`shell_exec\`, \`code_execute\`, and \`term_*\` tools are strictly isolated to this team's workspace so other teams running concurrently never interfere with your files or processes.`
    );
  }

  // Operating Capabilities Note (Shared Persistent Terminal & Real Execution ethos)
  promptSections.push(
    `# PANDAWA LIVING EXECUTION PROTOCOL\n` +
      `- You operate inside a live Pandawa Studio runtime. Prefer real action & verification over speculation.\n` +
      `- When running commands, starting servers, installing packages, or debugging, prefer persistent shared terminals (\`term_open\`, \`term_exec\`, \`term_read\`, \`term_send\`) so your environment stays alive and teammates can inspect your terminal output.\n` +
      `- Coordinate with teammates mid-execution via \`team_message\`, \`team_inbox\`, \`consult_teammate\`, \`blackboard_post\`, and \`team_todo_manage\`.\n` +
      `- Before finishing a build/engineering task, actually run tests, builds, or checks to verify your work.`
  );

  const systemPrompt = promptSections.join("\n\n---\n\n");

  return {
    agent,
    provider,
    model,
    fallbackProviders,
    mainBrains,
    teamBrains,
    mountedKnowledge,
    writablePrefixes: Array.from(new Set(writablePrefixes)),
    toolPacks: Array.from(toolPacksSet),
    peers,
    systemPrompt,
    summary: {
      totalFiles,
      totalChars: systemPrompt.length,
      brainNames: [...mainBrains.map((b) => b.name), ...teamBrains.map((b) => b.name)],
      mountedPaths: Array.from(knowledgeMounts.keys()),
    },
  };
}

export function getTeamMembers(teamId: string): AgentRecord[] {
  const db = getDb();
  const team = db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId) as
    | { id: string; team_brain_id?: string }
    | undefined;
  if (!team) return [];

  const nodes = db.prepare("SELECT id, type, ref_id, data_json FROM canvas_nodes").all() as unknown as CanvasNodeRow[];
  const edges = db.prepare("SELECT source, target FROM canvas_edges").all() as Array<{ source: string; target: string }>;

  const teamBrainNodeIds = new Set(
    nodes
      .filter(
        (n) =>
          n.type === "team_brain" &&
          ((Boolean(team.team_brain_id) && n.ref_id === team.team_brain_id) ||
            parseJson<{ teamId?: string }>(n.data_json, {}).teamId === teamId)
      )
      .map((n) => n.id)
  );

  const memberAgentIds = new Set<string>();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  for (const e of edges) {
    let candidate: CanvasNodeRow | undefined;
    if (teamBrainNodeIds.has(e.source)) candidate = nodeById.get(e.target);
    else if (teamBrainNodeIds.has(e.target)) candidate = nodeById.get(e.source);
    if (candidate && candidate.type === "agent") {
      const data = parseJson<{ agentId?: string }>(candidate.data_json, {});
      const aid = data.agentId || candidate.ref_id;
      if (aid) memberAgentIds.add(aid);
    }
  }

  const allAgents = db.prepare("SELECT * FROM agents WHERE enabled = 1 ORDER BY created_at ASC").all() as unknown as AgentRecord[];
  return allAgents.filter((a) => memberAgentIds.has(a.id));
}
