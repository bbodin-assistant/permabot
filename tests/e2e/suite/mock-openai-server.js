const http = require("node:http");

const FIBONACCI_SOURCE = [
  "numbers = []",
  "a, b = 0, 1",
  "for _ in range(10):",
  "    numbers.append(a)",
  "    a, b = b, a + b",
  'print(" ".join(str(number) for number in numbers))',
  ""
].join("\n");

function sseResponse(response, payloads) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });
  for (const payload of payloads) response.write("data: " + JSON.stringify(payload) + "\n\n");
  response.write("data: [DONE]\n\n");
  response.end();
}

function toolCallChunk(id, name, args) {
  return {
    id: "mock-chat-completion",
    object: "chat.completion.chunk",
    created: 1,
    model: "mock-coder",
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) }
        }]
      },
      finish_reason: null
    }]
  };
}

function textChunk(delta) {
  return {
    id: "mock-chat-completion",
    object: "chat.completion.chunk",
    created: 1,
    model: "mock-coder",
    choices: [{ index: 0, delta, finish_reason: null }]
  };
}

async function startMockOpenAIServer() {
  let requestCount = 0;
  let abortedRequests = 0;
  const requests = [];

  const server = http.createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/api/show") {
      let raw = ""; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw || "{}");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ model: body.model, capabilities: body.model === "mock-no-reasoning" ? ["completion", "tools"] : ["completion", "tools", "thinking"], details: { family: "mock", parameter_size: "test", quantization_level: "Q4_K_M", format: "gguf" }, model_info: { "general.architecture": "gemma3", "gemma3.context_length": 32768, "gemma3.embedding_length": 4096, "gemma3.block_count": 32 } }));
      return;
    }
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "mock-coder", object: "model" }, { id: "mock-no-reasoning", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end("Not found");
      return;
    }

    let raw = "";
    for await (const chunk of request) raw += chunk;

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      response.writeHead(400);
      response.end("Invalid JSON");
      return;
    }

    if (body.tools?.some((tool) => tool.function?.name === "permabot_probe")) {
      sseResponse(response, [textChunk({ content: "O" })]);
      return;
    }

    requestCount += 1;
    requests.push(body);

    if (body.stream !== true || body.model !== "mock-coder") {
      response.writeHead(400);
      response.end("Expected streaming request using model mock-coder");
      return;
    }

    if (requestCount === 1) {
      sseResponse(response, [
        textChunk({ reasoning_content: "I will create a small Python Fibonacci program." }),
        toolCallChunk("call_propose_file_1", "propose_file_change", {
          path: "fibonacci.py",
          operation: "create",
          content: FIBONACCI_SOURCE
        }),
        {
          id: "mock-chat-completion",
          object: "chat.completion.chunk",
          created: 1,
          model: "mock-coder",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
        }
      ]);
      return;
    }

    if (requestCount === 2) {
      sseResponse(response, [
        textChunk({ reasoning_content: "The file has been approved. I will now run it." }),
        toolCallChunk("call_propose_command_1", "propose_command", {
          command: "python fibonacci.py",
          cwd: ".",
          explanation: "Run the Fibonacci program and verify its output."
        }),
        {
          id: "mock-chat-completion",
          object: "chat.completion.chunk",
          created: 1,
          model: "mock-coder",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
        }
      ]);
      return;
    }

    if (requestCount === 3) {
      sseResponse(response, [
        textChunk({ reasoning_content: "The command " }),
        textChunk({ reasoning_content: "completed successfully." }),
        textChunk({ content: "Created and ran " }),
        textChunk({ content: "fibonacci.py. It printed the first 10 Fibonacci numbers successfully." }),
        {
          id: "mock-chat-completion",
          object: "chat.completion.chunk",
          created: 1,
          model: "mock-coder",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        }
      ]);
      return;
    }

    if (requestCount === 4) {
      sseResponse(response, [
        toolCallChunk("call_irrelevant_identity", "list_files", { path: "." }),
        { id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
      ]);
      return;
    }

    if (requestCount === 5) {
      sseResponse(response, [
        textChunk({ content: "permabot_tool> list_files path=." }),
        { id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
      ]);
      return;
    }

    if (requestCount === 6) {
      sseResponse(response, [
        textChunk({ content: "I ran echo toto successfully." }),
        { id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
      ]);
      return;
    }

    if (requestCount === 7) {
      sseResponse(response, [
        textChunk({ content: "The approved command completed with exit code 0 and printed toto." }),
        { id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
      ]);
      return;
    }

    if (requestCount === 8) {
      sseResponse(response, [textChunk({ reasoning_content: "I will create the requested file." }),textChunk({ content: "<permabot_tool>propose_file_change" }),{ id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]); return;
    }
    if (requestCount === 9) {
      const repaired = "<permabot_tool>" + JSON.stringify({name:"propose_file_change",arguments:{path:"recovered.txt",operation:"create",content:"recovered\n"}}) + "</permabot_tool>";
      sseResponse(response, [textChunk({ content: repaired }),{ id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]); return;
    }
    if (requestCount === 10) {
      sseResponse(response, [textChunk({ content: "Created recovered.txt after validating and approving the file proposal." }),{ id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]); return;
    }
    if (requestCount === 11) {
      response.on("close", () => { if (!response.writableEnded) abortedRequests += 1; });
      await new Promise(resolve => setTimeout(resolve, 3000));
      if (response.destroyed) return;
      sseResponse(response, [textChunk({ content: "This delayed response should have been interrupted." })]);
      return;
    }
    if (requestCount === 12) {
      sseResponse(response, [textChunk({ content: "I processed the replacement request after interrupting the previous turn." })]);
      return;
    }
    if (requestCount === 13) {
      sseResponse(response, [
        toolCallChunk("call_cancel_pending_command", "propose_command", {
          command: "echo should-not-run",
          cwd: ".",
          explanation: "This proposal should be cancelled by the next user message."
        }),
        { id: "mock-chat-completion", object: "chat.completion.chunk", created: 1, model: "mock-coder", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
      ]);
      return;
    }
    if (requestCount === 14) {
      sseResponse(response, [textChunk({ content: "I did not run the cancelled command." })]);
      return;
    }
    if (requestCount === 15) {
      response.on("close", () => { if (!response.writableEnded) abortedRequests += 1; });
      await new Promise(resolve => setTimeout(resolve, 2500));
      if (response.destroyed) return;
      sseResponse(response, [textChunk({ content: "The timeout retry did not abort the stalled request." })]);
      return;
    }
    if (requestCount === 16) {
      sseResponse(response, [textChunk({ content: "The request succeeded after one timeout retry." })]);
      return;
    }
    if (requestCount === 17) {
      response.on("close", () => { if (!response.writableEnded) abortedRequests += 1; });
      await new Promise(resolve => setTimeout(resolve, 30000));
      if (response.destroyed) return;
      sseResponse(response, [textChunk({ content: "This response should be cancelled by the user." })]);
      return;
    }
    response.writeHead(500);
    response.end("Unexpected extra model request");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  return {
    baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    requests,
    get requestCount() { return requestCount; },
    get abortedRequests() { return abortedRequests; },
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })
  };
}

module.exports = { startMockOpenAIServer, FIBONACCI_SOURCE };
