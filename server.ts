import { randomUUID } from "node:crypto";
import express from "express";
import OpenAI from "openai";

type NodeType = "image" | "video";
type NodeStatus = "draft" | "queued" | "running" | "done" | "failed";
type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "captured"
  | "failed"
  | "insufficient";
type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};
type ModelReply = {
  content: string | null;
  tool_calls?: ToolCall[];
};

interface CanvasNode {
  id: string;
  type: NodeType;
  prompt: string;
  status: NodeStatus;
  output?: string;
}

interface PendingApproval {
  approvalId: string;
  toolCallId: string;
  nodeId: string;
  cost: number;
  status: ApprovalStatus;
}

interface Session {
  id: string;
  credits: number;
  reserved: number;
  canvas: { nodes: CanvasNode[] };
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  remainingToolCalls: ToolCall[];
  pendingApprovals: Map<string, PendingApproval>;
  loopRunning: boolean;
}

const IMAGE_COST = 10;
const VIDEO_COST = 40;
const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "list_nodes",
      description: "List every node currently on the user's canvas.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "create_node",
      description: "Create a draft image or video node on the canvas.",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["image", "video"] },
          prompt: { type: "string" },
        },
        required: ["type", "prompt"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_node",
      description: "Run an existing image or video node. This action costs credits.",
      parameters: {
        type: "object",
        properties: { node_id: { type: "string" } },
        required: ["node_id"],
        additionalProperties: false,
      },
    },
  },
];

const app = express();
app.use(express.json());

const sessions = new Map<string, Session>();
const useMockModel = process.env.MOCK_LLM === "1" || !process.env.OPENAI_API_KEY;
const openai = useMockModel ? undefined : new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

app.get("/", (_req, res) => {
  res.json({
    service: "Lemonpeel Canvas Agent",
    status: "running",
    endpoints: {
      chat: "POST /chat",
      approve: "POST /approve",
      session: "GET /session/:id",
    },
  });
});

function getOrCreateSession(sessionId: string): Session {
  let session = sessions.get(sessionId);
  if (!session) {
    session = {
      id: sessionId,
      credits: 100,
      reserved: 0,
      canvas: { nodes: [] },
      messages: [
        {
          role: "system",
          content:
            "You are Lemonpeel's canvas agent. Use tools to inspect and modify the canvas. " +
            "Create requested image/video nodes before running them. Never claim a node ran " +
            "unless its run_node tool result says it succeeded. run_node calls are gated by " +
            "the server; do not try to bypass that gate.",
        },
      ],
      remainingToolCalls: [],
      pendingApprovals: new Map(),
      loopRunning: false,
    };
    sessions.set(sessionId, session);
  }
  return session;
}

function requestedNodeTypes(message: string): NodeType[] {
  const lower = message.toLowerCase();
  const wantsVideo = /\b(video|videos|clip|clips|animate|animation)\b/.test(lower);
  const wantsImage = /\b(image|images|picture|pictures|illustration|illustrations|photo|photos)\b/.test(lower);
  if (wantsVideo && wantsImage) return ["image", "video"];
  if (wantsVideo) return ["video"];
  return ["image"];
}

function mockReply(session: Session): ModelReply {
  const userMessage = [...session.messages].reverse().find((message) => message.role === "user");
  const prompt = typeof userMessage?.content === "string" ? userMessage.content : "";
  const requestedTypes = requestedNodeTypes(prompt);
  const matchingNodes = session.canvas.nodes.filter((node) => node.prompt === prompt);
  const calls: ToolCall[] = [];

  for (const type of requestedTypes) {
    if (!matchingNodes.some((node) => node.type === type)) {
      calls.push({
        id: randomUUID(),
        type: "function",
        function: { name: "create_node", arguments: JSON.stringify({ type, prompt }) },
      });
    }
  }

  if (calls.length > 0) return { content: null, tool_calls: calls };

  for (const node of matchingNodes) {
    const wasRejected = Array.from(session.pendingApprovals.values()).some(
      (approval) =>
        approval.nodeId === node.id &&
        (approval.status === "rejected" || approval.status === "insufficient"),
    );
    if (node.status === "draft" && !wasRejected) {
      calls.push({
        id: randomUUID(),
        type: "function",
        function: { name: "run_node", arguments: JSON.stringify({ node_id: node.id }) },
      });
    }
  }
  if (calls.length > 0) return { content: null, tool_calls: calls };

  const summaries = matchingNodes.map((node) => {
    if (node.status === "done") return `${node.type} is ready at ${node.output}.`;
    if (node.status === "failed") return `${node.type} generation failed; no credits were charged.`;
    const rejection = Array.from(session.pendingApprovals.values()).find(
      (approval) => approval.nodeId === node.id && approval.status === "rejected",
    );
    if (rejection) return `${node.type} was not run because you rejected approval ${rejection.approvalId}.`;
    return `${node.type} node is ${node.status}.`;
  });
  return {
    content: summaries.length > 0
      ? summaries.join(" ")
      : "Tell me what image or video you'd like me to create.",
  };
}

async function requestModel(session: Session): Promise<ModelReply> {
  if (useMockModel) return mockReply(session);
  if (!openai) throw new Error("OpenAI client is not configured; set OPENAI_API_KEY or MOCK_LLM=1.");

  const response = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL ?? "gpt-4o-mini",
    messages: session.messages,
    tools,
    tool_choice: "auto",
  });
  const message = response.choices[0]?.message;
  if (!message) throw new Error("The model returned no message.");
  return {
    content: message.content,
    tool_calls: message.tool_calls?.flatMap((call) =>
      call.type === "function"
        ? [{ id: call.id, type: "function" as const, function: call.function }]
        : [],
    ),
  };
}

function pendingApproval(session: Session): PendingApproval | undefined {
  return Array.from(session.pendingApprovals.values()).find(
    (approval) => approval.status === "pending",
  );
}

function toolResult(
  session: Session,
  toolCallId: string,
  result: Record<string, unknown>,
): void {
  session.messages.push({
    role: "tool",
    tool_call_id: toolCallId,
    content: JSON.stringify(result),
  });
}

function approvalResponse(session: Session, approval: PendingApproval) {
  return {
    status: "approval_required",
    approvalId: approval.approvalId,
    nodeId: approval.nodeId,
    cost: approval.cost,
    balance: session.credits,
    reserved: session.reserved,
  };
}

async function runAgentLoop(session: Session): Promise<Record<string, unknown>> {
  if (session.loopRunning) return { status: "busy" };
  session.loopRunning = true;
  try {
    for (let turn = 0; turn < 30; turn += 1) {
      const approval = pendingApproval(session);
      if (approval) return approvalResponse(session, approval);

      while (session.remainingToolCalls.length > 0) {
        const call = session.remainingToolCalls[0];
        if (!call) break;
        let args: Record<string, unknown>;
        try {
          args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        } catch {
          session.remainingToolCalls.shift();
          toolResult(session, call.id, { error: "Tool arguments must be valid JSON." });
          continue;
        }

        if (call.function.name === "list_nodes") {
          session.remainingToolCalls.shift();
          toolResult(session, call.id, { nodes: session.canvas.nodes });
          continue;
        }

        if (call.function.name === "create_node") {
          session.remainingToolCalls.shift();
          const type = args.type;
          const prompt = args.prompt;
          if ((type !== "image" && type !== "video") || typeof prompt !== "string" || !prompt.trim()) {
            toolResult(session, call.id, { error: "create_node requires type image/video and a prompt." });
            continue;
          }
          const node: CanvasNode = {
            id: randomUUID(),
            type,
            prompt,
            status: "draft",
          };
          session.canvas.nodes.push(node);
          toolResult(session, call.id, { node });
          continue;
        }

        if (call.function.name === "run_node") {
          const nodeId = args.node_id;
          const node = typeof nodeId === "string"
            ? session.canvas.nodes.find((item) => item.id === nodeId)
            : undefined;
          if (!node) {
            session.remainingToolCalls.shift();
            toolResult(session, call.id, { error: "Node not found." });
            continue;
          }
          if (node.status !== "draft") {
            session.remainingToolCalls.shift();
            toolResult(session, call.id, { error: `Node cannot run from status ${node.status}.` });
            continue;
          }
          const approval: PendingApproval = {
            approvalId: randomUUID(),
            toolCallId: call.id,
            nodeId: node.id,
            cost: node.type === "image" ? IMAGE_COST : VIDEO_COST,
            status: "pending",
          };
          session.pendingApprovals.set(approval.approvalId, approval);
          return approvalResponse(session, approval);
        }

        session.remainingToolCalls.shift();
        toolResult(session, call.id, { error: `Unknown tool: ${call.function.name}` });
      }

      const reply = await requestModel(session);
      if (!reply.tool_calls?.length) {
        session.messages.push({ role: "assistant", content: reply.content ?? "" });
        return { status: "completed", reply: reply.content ?? "" };
      }
      session.messages.push({
        role: "assistant",
        content: reply.content,
        tool_calls: reply.tool_calls,
      });
      session.remainingToolCalls.push(...reply.tool_calls);
    }
    throw new Error("Agent exceeded the maximum of 30 model turns.");
  } finally {
    session.loopRunning = false;
  }
}

async function runModel(node: { id: string; type: NodeType }): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, node.type === "video" ? 4000 : 1500));
  if (Math.random() < Number(process.env.FAIL_RATE ?? 0.2)) throw new Error("provider_error");
  return `https://cdn.fake/${node.id}.${node.type === "video" ? "mp4" : "png"}`;
}

function resumeAfterJob(session: Session): void {
  void runAgentLoop(session).catch((error: unknown) => {
    console.error(`Agent resume failed for session ${session.id}:`, error);
  });
}

app.post("/chat", async (req, res) => {
  const { sessionId, message } = req.body as { sessionId?: unknown; message?: unknown };
  if (typeof sessionId !== "string" || !sessionId.trim() || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "sessionId and message are required strings." });
  }
  const session = getOrCreateSession(sessionId);
  if (pendingApproval(session)) {
    return res.status(409).json({ error: "Resolve the pending approval before sending another message." });
  }
  if (session.loopRunning) return res.status(409).json({ error: "The agent is currently processing this session." });
  session.messages.push({ role: "user", content: message });

  try {
    return res.json(await runAgentLoop(session));
  } catch (error) {
    console.error(`Agent turn failed for session ${session.id}:`, error);
    return res.status(502).json({ error: error instanceof Error ? error.message : "Agent turn failed." });
  }
});

app.post("/approve", async (req, res) => {
  const { sessionId, approvalId, approve } = req.body as {
    sessionId?: unknown;
    approvalId?: unknown;
    approve?: unknown;
  };
  if (
    typeof sessionId !== "string" ||
    typeof approvalId !== "string" ||
    typeof approve !== "boolean"
  ) {
    return res.status(400).json({ error: "sessionId, approvalId, and boolean approve are required." });
  }
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: "Session not found." });
  const approval = session.pendingApprovals.get(approvalId);
  if (!approval) return res.status(404).json({ error: "Approval not found." });
  if (approval.status !== "pending") {
    return res.json({
      status: approval.status,
      approvalId: approval.approvalId,
      nodeId: approval.nodeId,
      cost: approval.cost,
      balance: session.credits,
      reserved: session.reserved,
    });
  }

  const node = session.canvas.nodes.find((item) => item.id === approval.nodeId);
  if (!node) return res.status(500).json({ error: "Approval refers to a missing canvas node." });
  if (!approve) {
    approval.status = "rejected";
    toolResult(session, approval.toolCallId, {
      status: "rejected",
      reason: "The user rejected this paid action; no credits were charged.",
    });
    session.remainingToolCalls.shift();
    try {
      const result = await runAgentLoop(session);
      return res.json({ ...result, rejectedApprovalId: approvalId });
    } catch (error) {
      console.error(`Agent resume failed for session ${session.id}:`, error);
      return res.status(502).json({ error: error instanceof Error ? error.message : "Agent resume failed." });
    }
  }

  if (session.credits - session.reserved < approval.cost) {
    approval.status = "insufficient";
    toolResult(session, approval.toolCallId, {
      status: "rejected",
      reason: `Insufficient credits: ${approval.cost} required, ${session.credits - session.reserved} available.`,
    });
    session.remainingToolCalls.shift();
    try {
      const result = await runAgentLoop(session);
      return res.status(409).json({ ...result, error: "Insufficient credits.", balance: session.credits });
    } catch (error) {
      console.error(`Agent resume failed for session ${session.id}:`, error);
      return res.status(502).json({ error: error instanceof Error ? error.message : "Agent resume failed." });
    }
  }

  approval.status = "approved";
  session.reserved += approval.cost;
  node.status = "running";
  void runModel(node).then((output) => {
    node.status = "done";
    node.output = output;
    session.reserved -= approval.cost;
    session.credits -= approval.cost;
    approval.status = "captured";
    toolResult(session, approval.toolCallId, {
      status: "succeeded",
      output,
      cost: approval.cost,
      balance: session.credits,
    });
    session.remainingToolCalls.shift();
    resumeAfterJob(session);
  }).catch((error: unknown) => {
    node.status = "failed";
    session.reserved -= approval.cost;
    approval.status = "failed";
    toolResult(session, approval.toolCallId, {
      status: "failed",
      reason: error instanceof Error ? error.message : "provider_error",
      charged: 0,
      balance: session.credits,
    });
    session.remainingToolCalls.shift();
    resumeAfterJob(session);
  });

  return res.json({
    status: "running",
    approvalId,
    nodeId: node.id,
    cost: approval.cost,
    balance: session.credits,
    reserved: session.reserved,
  });
});

app.get("/session/:id", (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: "Session not found." });
  return res.json({
    sessionId: session.id,
    credits: session.credits,
    reserved: session.reserved,
    available: session.credits - session.reserved,
    canvas: session.canvas,
    pendingApprovals: Array.from(session.pendingApprovals.values()),
  });
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`Lemonpeel agent listening on http://localhost:${port}`);
});
