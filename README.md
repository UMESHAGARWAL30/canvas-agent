# Lemonpeel Canvas Agent

I built this as a small backend for the Lemonpeel canvas. You can send it a request to create image or video nodes, and it uses an agent loop to decide which canvas tools to call. The part I focused on most was the paid-action gate: the model can request a run, but it cannot run a node until the user approves it.

This is a demo service, so sessions and credits are kept in memory. Restarting the server clears them.

## How I approached it

I kept the implementation deliberately small and used **Node.js, TypeScript, Express, and the OpenAI SDK**:

- **Express** keeps the HTTP layer simple: there are only a few endpoints to expose.
- **TypeScript** makes the node types, statuses, and approval states explicit. That helps avoid mixing up things like a pending approval and a completed run.
- **The OpenAI SDK** provides tool calling when an API key is available. I wrote the loop myself rather than adding an agent framework, so the point where a paid action pauses is visible and controlled by the server.
- **In-memory state** matches the assignment and avoids adding a database to a small exercise. It also means this is not suitable for persistent or multi-instance production use.
- **A mock planner and runner** make it possible to try the workflow without an OpenAI key or a real media provider. The mock planner is intentionally basic; it is for testing this flow, not a replacement for an LLM.

## How a request moves through the service

When I receive a `POST /chat`, I add the user message to that session's conversation and start the agent loop. The model can ask to list nodes, create a draft node, or run one. The first two are free and are handled immediately.

`run_node` is different. The server checks the target node and its cost, creates a pending approval, and returns that approval to the client without running the node. This check is in the tool-execution code, not just in the system prompt. The model therefore cannot authorize its own paid action.

When the user approves, the server reserves the credits and starts the mock runner without holding the HTTP response open. A successful run captures the cost; a failed run releases the reservation. The result is added to the conversation as the tool result, and the agent loop resumes. Repeating an approval request returns its current status instead of running or charging the node a second time. Rejecting an approval sends a rejection result back to the model and does not charge credits.

Each session starts with **100 credits**. An image run costs **10 credits** and a video run costs **40 credits**.

## Run it locally

You’ll need Node.js and npm. In a terminal, move into this project folder and install the dependencies:

```powershell
cd C:\Users\ABC\Documents\project\lemonpeel-agent
npm install
```

Build and start the compiled server:

```powershell
npm run build
npm start
```

It listens on `http://localhost:3000` by default. Keep that terminal open while using the service; press **Ctrl+C** there to stop it.

While developing, I can run the TypeScript source directly instead:

```powershell
npm run dev
```

If `OPENAI_API_KEY` is set, the server uses OpenAI tool calling. If it is not set, the local mock planner is used automatically. I can also explicitly select mock mode with `MOCK_LLM=1`.

The mock runner waits about 1.5 seconds for an image and 4 seconds for a video. `FAIL_RATE` controls how often a run fails; it defaults to `0.2`. For example, set it to `1` to exercise the failure/refund path or `0` to make mock runs succeed.

## Try the API

The following examples use PowerShell. Start by asking for an image and a video:

```powershell
$body = @{
  sessionId = "demo"
  message = "Make a cyberpunk Mumbai street image, then turn it into a video"
} | ConvertTo-Json

$chat = Invoke-RestMethod -Method Post `
  -Uri "http://localhost:3000/chat" `
  -ContentType "application/json" `
  -Body $body

$chat
```

The response pauses at the first paid action and includes an `approvalId`, `nodeId`, `cost`, and `balance`. To approve it:

```powershell
$approval = @{
  sessionId = "demo"
  approvalId = $chat.approvalId
  approve = $true
} | ConvertTo-Json

Invoke-RestMethod -Method Post `
  -Uri "http://localhost:3000/approve" `
  -ContentType "application/json" `
  -Body $approval
```

The approval call returns while the mock run is in progress. Check the session to see whether it has finished and whether another approval is waiting:

```powershell
Invoke-RestMethod -Uri "http://localhost:3000/session/demo"
```

For the example request, the video run needs its own approval after the image is done. To reject a pending action, use the same approval request but set `approve` to `$false`.

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/` | Confirms the service is running and lists the API routes. |
| `POST` | `/chat` | Accepts `{ "sessionId": "...", "message": "..." }` and runs the agent until it finishes or needs approval. |
| `POST` | `/approve` | Accepts `{ "sessionId": "...", "approvalId": "...", "approve": true }` and resumes or rejects the pending paid action. |
| `GET` | `/session/:id` | Shows the session's credits, reserved credits, canvas nodes, and approval records. |

You need to resolve a pending approval before sending another chat message in that session. If a node fails, its reserved credits are released and its status becomes `failed`.

## Configuration

| Variable | What I use it for | Default |
| --- | --- | --- |
| `PORT` | Choosing the HTTP port | `3000` |
| `OPENAI_API_KEY` | Enabling OpenAI tool calling | Not set; mock mode is used |
| `OPENAI_MODEL` | Choosing the OpenAI model | `gpt-4o-mini` |
| `MOCK_LLM` | Forcing the local mock planner with `1` | Automatic when there is no API key |
| `FAIL_RATE` | Setting the mock runner's failure probability from `0` to `1` | `0.2` |

## Current limits

I kept this focused on the assignment rather than production infrastructure. There is no database, authentication, or real image/video provider. All state disappears on restart, and a single server process is expected. In a production version, I would persist sessions and make the credit reservation and capture operations transactional.
