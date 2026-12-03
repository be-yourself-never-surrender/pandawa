import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { bootstrapCustomTeam, startPandawaServer } from "./helpers/e2e_harness.mjs";

test("Unit: progressive index cap, non-system compaction counter, tool output cap & Cloudflare 520/524 error hygiene", async () => {
  const { formatProgressiveIndexBlock } = await import("../../dist/server/engine/contextCompiler.js");
  const { conversationMessageChars, capToolOutputForPrompt } = await import("../../dist/server/engine/agentRunner.js");
  const { sanitizeProviderErrorBody, isRetryableProviderError } = await import("../../dist/server/providers/llmClient.js");

  // 1. Progressive index caps 466-file vaults cleanly with directory overview instead of 150 KB bloat
  const bigVault = [];
  for (let i = 0; i < 466; i++) {
    const folder = i < 120 ? "teams/demo/PACK/skills/09-security" : i < 300 ? "teams/demo/PACK/skills/05-engineering" : "teams/demo/PACK/tools";
    bigVault.push({
      path: `${folder}/file_${String(i).padStart(3, "0")}.md`,
      title: `Skill Document #${i} with descriptive title`,
      summary: "Detailed playbook summary explaining step-by-step methodologies, parameters, and verification checklists.",
      links: ["BUGBOUNTY-GUIDE", "AGENTS"],
    });
  }
  const indexText = formatProgressiveIndexBlock(bigVault, "Team Skills & Reference Notes");
  assert.ok(indexText.length < 7000, `Expected compact index < 7000 chars, got ${indexText.length}`);
  assert.ok(indexText.includes("466 total indexed files"), "Must show total file count");
  assert.ok(indexText.includes("teams/demo/PACK/skills/09-security/"), "Must include directory map");
  assert.ok(indexText.includes("brain_search"), "Must instruct on-demand search");

  // 2. conversationMessageChars excludes static system prompt (index 0)
  const msgs = [
    { role: "system", content: "S".repeat(175_000) },
    { role: "user", content: "Halo tes" },
    { role: "assistant", content: "Siap!" },
  ];
  const convChars = conversationMessageChars(msgs);
  assert.ok(convChars < 50, `Expected conversation chars < 50 (excluding 175KB system prompt), got ${convChars}`);

  // 3. capToolOutputForPrompt truncates oversized tool dumps cleanly preserving head & tail
  const hugeToolOut = "HEAD_MARKER_" + "X".repeat(35_000) + "_TAIL_MARKER";
  const capped = capToolOutputForPrompt(hugeToolOut, 16_000);
  assert.ok(capped.length <= 16_050);
  assert.ok(capped.includes("HEAD_MARKER_"));
  assert.ok(capped.includes("_TAIL_MARKER"));
  assert.ok(capped.includes("truncated"));

  // 4. Cloudflare HTML error pages are sanitized cleanly & 520/524/terminated are retryable
  const cfHtml = `<!DOCTYPE html><!--[if lt IE 7]><html><![endif]--><head><title>example.dev | 520: Web server is returning an unknown error</title></head><body><h1>Cloudflare</h1></body></html>`;
  const cleanCf = sanitizeProviderErrorBody(cfHtml, 520);
  assert.ok(!cleanCf.includes("<!DOCTYPE") && !cleanCf.includes("<html"), "Must strip raw HTML tags");
  assert.ok(cleanCf.includes("520"), `Must preserve concise title, got: ${cleanCf}`);

  const jsonErr = JSON.stringify({ error: { origin: "proxy", code: "upstream_unavailable", message: "Backend down" } });
  const cleanJson = sanitizeProviderErrorBody(jsonErr, 503);
  assert.equal(cleanJson, "upstream_unavailable: Backend down");

  assert.equal(isRetryableProviderError(new Error("OpenAI-compat API error (520) [p | m]: gateway error")), true);
  assert.equal(isRetryableProviderError(new Error("OpenAI-compat API error (524) [p | m]: timeout")), true);
  assert.equal(isRetryableProviderError(new Error("OpenAI-compat network error [p | m]: terminated")), true);
  assert.equal(isRetryableProviderError(new Error("Mission stopped by user.")), false);
});

test("E2E: Retry on Cloudflare 520, Triage JSON Recovery, Empty-Content Guard & Outage Short-Circuit", async () => {
  let reqCount = 0;
  let injected520Once = false;
  let triageProseSent = false;
  let workerToolDone = false;
  let workerEmptySent = false;
  let outageMode = false;
  let specialistCallsDuringOutage = 0;
  let reviewerCallsDuringOutage = 0;

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    reqCount++;

    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const sys = String(msgs.find((m) => m.role === "system")?.content || "");
    const lastUser = String([...msgs].reverse().find((m) => m.role === "user")?.content || "");
    const agentName = sys.match(/- Name: \*\*([^*]+)\*\*/)?.[1]?.trim() || "Unknown";

    const sendOk = (messageObj) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl_${reqCount}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model || "mock-model",
          choices: [{ index: 0, message: { role: "assistant", ...messageObj }, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        })
      );
    };

    // Scenario B: Total provider outage on specialists (must short-circuit with 0 reviewer calls & 0 fix cycle #2!)
    if (outageMode) {
      if (agentName === "LeadCmd" && lastUser.includes("SMART TRIAGE")) {
        sendOk({
          content: JSON.stringify({
            action: "delegate",
            needsReview: true,
            reason: "Run audit",
            tasks: [
              { title: "Audit Alpha", owner: "HunterOne", instructions: "Inspect target A" },
              { title: "Audit Beta", owner: "BuilderTwo", instructions: "Inspect target B" },
            ],
          }),
        });
        return;
      }
      if (agentName === "HunterOne" || agentName === "BuilderTwo") {
        specialistCallsDuringOutage++;
        // Return non-retryable 400-like or fast 503? Use 503 so retries run or 503 directly; wait: keep test fast by using 500?
        // Actually use HTTP 503 with fast failure: 4 attempts takes ~11s; use HTTP 500? No, let's return 422-like or 502?
        // Wait: 4 attempts with 1.4+3.2+6.5s = ~11s in parallel for both agents (~12s total) — totally fine for real E2E!
        res.writeHead(503, { "Content-Type": "text/html" });
        res.end("<!DOCTYPE html><html><head><title>proxy.test | 503 Service Unavailable</title></head><body>Down</body></html>");
        return;
      }
      if (agentName === "QaJudge") {
        reviewerCallsDuringOutage++;
        sendOk({ content: "VERDICT: PASS" });
        return;
      }
      sendOk({ content: "Fallback reply" });
      return;
    }

    // Scenario A: Cloudflare 520 HTML error on very first request -> must retry and succeed!
    if (!injected520Once) {
      injected520Once = true;
      res.writeHead(520, { "Content-Type": "text/html" });
      res.end("<!DOCTYPE html><html><head><title>proxy.test | 520: Web server is returning an unknown error</title></head></html>");
      return;
    }

    // Lead triage: first returns prose with NO JSON -> engine must trigger JSON recovery pass and pick HunterOne!
    if (agentName === "LeadCmd" && lastUser.includes("SMART TRIAGE") && !triageProseSent) {
      triageProseSent = true;
      sendOk({ content: "Saya sudah cek workspace. Sebaiknya HunterOne cek target dulu." });
      return;
    }
    if (agentName === "LeadCmd" && lastUser.includes("did not include a parseable JSON routing envelope")) {
      sendOk({
        content: JSON.stringify({
          action: "delegate",
          needsReview: false,
          reason: "Recovered triage for HunterOne",
          tasks: [{ title: "Write proof note", owner: "HunterOne", instructions: "Write proof.txt" }],
        }),
      });
      return;
    }

    // HunterOne: calls workspace_write, then returns EMPTY string "" -> engine empty-content guard must recover non-empty summary!
    if (agentName === "HunterOne") {
      if (!workerToolDone) {
        workerToolDone = true;
        sendOk({
          content: "",
          tool_calls: [
            {
              id: "call_proof_1",
              type: "function",
              function: {
                name: "workspace_write",
                arguments: JSON.stringify({ path: "proof.txt", content: "VERIFIED_PROOF_123\n" }),
              },
            },
          ],
        });
        return;
      }
      if (!workerEmptySent) {
        workerEmptySent = true;
        sendOk({ content: "" });
        return;
      }
      sendOk({ content: "HunterOne selesai menulis proof.txt dengan bukti VERIFIED_PROOF_123." });
      return;
    }

    // Final synthesis
    sendOk({ content: "Selesai bro, HunterOne sudah membuat proof.txt (VERIFIED_PROOF_123)." });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const llmBaseUrl = `http://127.0.0.1:${mockServer.address().port}/v1`;
  const srv = await startPandawaServer();

  try {
    const setup = await bootstrapCustomTeam(srv, {
      llmBaseUrl,
      teamName: "Resilience Squad",
      teamSlug: "resilience-squad",
      collaborationMode: "execute",
      agents: [
        { key: "lead", name: "LeadCmd", purpose: "strategy", title: "Lead Commander", toolPacks: ["brain", "team", "workspace"] },
        { key: "builder2", name: "BuilderTwo", purpose: "coding", title: "Builder Two", toolPacks: ["brain", "team", "workspace"] },
        { key: "hunter", name: "HunterOne", purpose: "coding", title: "Offensive Hunter", toolPacks: ["brain", "team", "workspace"] },
        { key: "qa", name: "QaJudge", purpose: "review", title: "QA Verifier", toolPacks: ["brain", "team", "workspace"] },
      ],
    });
    await srv.api("PUT", "/api/approvals/mode", { mode: "auto" });

    // Scenario A run
    const m1 = await srv.api("POST", "/api/chat/send", {
      targetType: "team",
      targetId: setup.team.id,
      prompt: "Cari celah dan tulis proof.txt",
    });
    assert.equal(m1.status, 200, m1.text);
    const sid1 = m1.data.sessionId;
    assert.equal(injected520Once, true, "520 retry path must have executed");
    assert.equal(triageProseSent, true, "Triage recovery path must have executed");
    assert.equal(workerEmptySent, true, "Empty-content guard path must have executed");

    const mon1 = await srv.api("GET", `/api/monitor/session/${sid1}`);
    assert.equal(mon1.status, 200);
    const hunterMsg = mon1.data.messages.find((m) => String(m.agent_name || "").includes("HunterOne"));
    assert.ok(hunterMsg && hunterMsg.content.includes("VERIFIED_PROOF_123"), "HunterOne must NOT have empty content after tool calls");
    assert.ok(
      !mon1.data.messages.some((m) => String(m.agent_name || "").includes("BuilderTwo")),
      "Recovered triage must wake ONLY HunterOne (not blind fallback BuilderTwo)"
    );

    // Scenario B: Total specialist outage short-circuit
    outageMode = true;
    const m2 = await srv.api("POST", "/api/chat/send", {
      targetType: "team",
      targetId: setup.team.id,
      prompt: "Audit target baru",
    });
    assert.equal(m2.status, 200, m2.text);
    const sid2 = m2.data.sessionId;
    assert.equal(reviewerCallsDuringOutage, 0, "Reviewer must NOT run when ALL active specialists crashed on provider outage");
    assert.ok(specialistCallsDuringOutage >= 2, "Specialists should have attempted Cycle 1");

    const mon2 = await srv.api("GET", `/api/monitor/session/${sid2}`);
    assert.equal(mon2.status, 200);
    // Zero fake NEEDS_FIX error spam in team_messages
    assert.equal(mon2.data.teamMessages.length, 0, "Must not pollute team_messages with 503 NEEDS_FIX error spam");
    // Tasks marked blocked, zero zombie in_progress
    assert.ok(mon2.data.tasks.length >= 2);
    assert.ok(
      mon2.data.tasks.every((t) => t.status === "blocked"),
      `Failed outage tasks must be marked blocked, got: ${JSON.stringify(mon2.data.tasks.map((t) => t.status))}`
    );
    const finalMsg2 = [...mon2.data.messages].reverse().find((m) => m.role === "assistant");
    assert.ok(finalMsg2, "Must deliver clean outage final message");
    assert.ok(!finalMsg2.content.includes("<!DOCTYPE"), "Final message must NEVER leak raw HTML");
    assert.ok(!finalMsg2.content.includes("synthesis fallback"), "Final message must be user-friendly, not raw fallback tag");
  } finally {
    await srv.stop();
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
});
