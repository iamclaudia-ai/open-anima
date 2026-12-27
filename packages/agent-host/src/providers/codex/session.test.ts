import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexSession, createCodexProvider } from "./session";

function fakeClient(events: any[]) {
  return {
    startThread: () => ({
      runStreamed: async () => ({
        events: (async function* () {
          for (const event of events) yield event;
        })(),
      }),
    }),
  };
}

describe("CodexSession", () => {
  it("normalizes streamed Codex agent messages to session SSE events", async () => {
    const session = new CodexSession(
      "codex-session-1",
      { cwd: "/repo", model: "gpt-5.2-codex" },
      {
        createClient: () =>
          fakeClient([
            {
              type: "item.updated",
              item: { id: "msg1", type: "agent_message", text: "hel" },
            },
            {
              type: "item.updated",
              item: { id: "msg1", type: "agent_message", text: "hello" },
            },
            {
              type: "item.completed",
              item: { id: "msg1", type: "agent_message", text: "hello" },
            },
          ]),
      },
    );
    const events: Array<Record<string, unknown>> = [];
    session.on("sse", (event) => events.push(event));

    await session.start();
    await session.prompt("say hello");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.map((event) => event.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_stop",
      "turn_stop",
    ]);
    expect(events[2]).toMatchObject({ delta: { type: "text_delta", text: "hel" } });
    expect(events[3]).toMatchObject({ delta: { type: "text_delta", text: "lo" } });
  });

  it("tells Codex that approval requests go to the user, not to its automatic reviewer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-argv-"));
    try {
      // A stand-in for the codex binary: records its arguments and answers one turn.
      const cli = join(dir, "codex");
      const argvFile = join(dir, "argv.json");
      writeFileSync(
        cli,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("      --effort <LEVEL>");
} else {
  require("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));
  const item = { id: "m1", type: "agent_message", text: "ok" };
  console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
  console.log(JSON.stringify({ type: "item.completed", item }));
}
`,
        { mode: 0o755 },
      );

      const session = new CodexSession(
        "codex-argv",
        { cwd: dir, model: "m" },
        { apiKey: "test-key", cliPath: cli, effort: "low", autoApprove: false },
      );
      const events: Array<Record<string, unknown>> = [];
      session.on("sse", (event) => events.push(event));
      const ended = new Promise<void>((resolve) => session.on("process_ended", () => resolve()));

      await session.start();
      await session.prompt("hi");
      await ended;

      expect(events.at(-1)).toMatchObject({ type: "turn_stop", stop_reason: "end_turn" });
      const args = JSON.parse(readFileSync(argvFile, "utf-8")) as string[];
      expect(args).toContain('approvals_reviewer="user"');
      expect(args).toContain('approval_policy="on-request"');
      expect(args[args.indexOf("--sandbox") + 1]).toBe("workspace-write");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates and resumes sessions through a provider factory", () => {
    const provider = createCodexProvider({ apiKey: "test-key" });
    const created = provider.create({ sessionId: "created", cwd: "/repo", model: "m" });
    const resumed = provider.resume("resumed", { cwd: "/repo", model: "m" });

    expect(created.id).toBe("created");
    expect(resumed.id).toBe("resumed");
  });
});
