// Writes the Responses API fixtures beside this file: two streamed exchanges (the shapes in the provider's
// streaming-events reference: a reasoning item, a function call, text deltas, a keep-alive comment, then
// response.completed carrying the whole response with its usage) and one non-streamed answer. No real exchange is
// recorded here: field names and event order follow the reference; ids, text and counts are made up.
// Run: node test/fixtures/responses-api/make-fixtures.mjs (from core/). The written files are committed.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
let seq = 0;
const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify({ ...o, sequence_number: seq++ })}\n\n`;
const base = (id) => ({ id, object: "response", access_programs: { cyber: "standin_program" }, created_at: 1764000000, status: "in_progress", completed_at: null, error: null, incomplete_details: null, instructions: null, max_output_tokens: null, model: "standin-model-1", output: [], parallel_tool_calls: true, previous_response_id: null, reasoning: { effort: "high", summary: "auto" }, store: false, temperature: 1, text: { format: { type: "text" } }, tool_choice: "auto", tools: [{ type: "function", name: "exec_command", parameters: { type: "object" }, strict: false }], top_p: 1, truncation: "disabled", usage: null, user: null, metadata: {} });
const reasoning = (id) => ({ id, type: "reasoning", summary: [{ type: "summary_text", text: "Check the program's account validation first." }], encrypted_content: "gAAAAA" + "Qk9WRVJMQVk".repeat(180) });

// One turn that calls a tool.
seq = 0;
const r1 = base("resp_standin_tool");
const rs1 = reasoning("rs_standin_1");
const fc = { id: "fc_standin_1", type: "function_call", status: "completed", arguments: JSON.stringify({ cmd: "anchor test --skip-build 2>&1 | tail -40", workdir: "job/target" }), call_id: "call_standin_1", name: "exec_command" };
const tool = [
  ev({ type: "response.created", response: r1 }),
  ev({ type: "response.in_progress", response: r1 }),
  ev({ type: "response.output_item.added", output_index: 0, item: { ...rs1, summary: [], encrypted_content: null } }),
  ev({ type: "response.reasoning_summary_part.added", item_id: rs1.id, output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }),
  ev({ type: "response.reasoning_summary_text.delta", item_id: rs1.id, output_index: 0, summary_index: 0, delta: "Check the program's " }),
  ev({ type: "response.reasoning_summary_text.delta", item_id: rs1.id, output_index: 0, summary_index: 0, delta: "account validation first." }),
  ev({ type: "response.reasoning_summary_text.done", item_id: rs1.id, output_index: 0, summary_index: 0, text: rs1.summary[0].text }),
  ev({ type: "response.reasoning_summary_part.done", item_id: rs1.id, output_index: 0, summary_index: 0, part: rs1.summary[0] }),
  ev({ type: "response.output_item.done", output_index: 0, item: rs1 }),
  ": keep-alive\n\n",
  ev({ type: "response.output_item.added", output_index: 1, item: { ...fc, status: "in_progress", arguments: "" } }),
  ...[fc.arguments.slice(0, 17), fc.arguments.slice(17, 50), fc.arguments.slice(50)].map((delta) => ev({ type: "response.function_call_arguments.delta", item_id: fc.id, output_index: 1, delta })),
  ev({ type: "response.function_call_arguments.done", item_id: fc.id, output_index: 1, arguments: fc.arguments }),
  ev({ type: "response.output_item.done", output_index: 1, item: fc }),
  ev({ type: "response.completed", response: { ...r1, status: "completed", completed_at: 1764000009, output: [rs1, fc], usage: { input_tokens: 41_250, input_tokens_details: { cached_tokens: 38_912, cache_write_tokens: 0 }, output_tokens: 1_830, output_tokens_details: { reasoning_tokens: 1_602 }, total_tokens: 43_080 } } }),
].join("");
writeFileSync(join(here, "stream-tool-call.sse"), tool);

// The next turn, which answers in text (with characters of more than one byte, to split mid-character).
seq = 0;
const r2 = base("resp_standin_text");
const rs2 = reasoning("rs_standin_2");
const words = ["Report ", "written to report.json: ", "the vault's withdraw accepts any signer — ", "proof in proofs/01 ✓"];
const msg = { id: "msg_standin_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", annotations: [], logprobs: [], text: words.join("") }] };
const text = [
  ev({ type: "response.created", response: r2 }),
  ev({ type: "response.in_progress", response: r2 }),
  ev({ type: "response.output_item.added", output_index: 0, item: { ...rs2, summary: [], encrypted_content: null } }),
  ev({ type: "response.output_item.done", output_index: 0, item: rs2 }),
  ev({ type: "response.output_item.added", output_index: 1, item: { ...msg, status: "in_progress", content: [] } }),
  ev({ type: "response.content_part.added", item_id: msg.id, output_index: 1, content_index: 0, part: { type: "output_text", annotations: [], logprobs: [], text: "" } }),
  ...words.map((delta) => ev({ type: "response.output_text.delta", item_id: msg.id, output_index: 1, content_index: 0, delta, logprobs: [] })),
  ev({ type: "response.output_text.done", item_id: msg.id, output_index: 1, content_index: 0, text: msg.content[0].text, logprobs: [] }),
  ev({ type: "response.content_part.done", item_id: msg.id, output_index: 1, content_index: 0, part: msg.content[0] }),
  ev({ type: "response.output_item.done", output_index: 1, item: msg }),
  ev({ type: "response.completed", response: { ...r2, status: "completed", completed_at: 1764000031, output: [rs2, msg], usage: { input_tokens: 44_020, input_tokens_details: { cached_tokens: 40_960, cache_write_tokens: 0 }, output_tokens: 2_410, output_tokens_details: { reasoning_tokens: 2_208 }, total_tokens: 46_430 } } }),
].join("");
writeFileSync(join(here, "stream-message.sse"), text);

// The same answer, not streamed: the response object as the body.
writeFileSync(join(here, "response.json"), JSON.stringify({ ...r2, status: "completed", completed_at: 1764000031, output: [rs2, msg], usage: { input_tokens: 44_020, input_tokens_details: { cached_tokens: 40_960, cache_write_tokens: 0 }, output_tokens: 2_410, output_tokens_details: { reasoning_tokens: 2_208 }, total_tokens: 46_430 } }, null, 2) + "\n");
