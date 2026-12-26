# AI usage and boundaries

## Product

The server can call an OpenAI-compatible `chat/completions` endpoint using `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL` and `AI_TIMEOUT_MS`. The operator-reported live configuration uses the Gemini free tier via the compatible endpoint with model `gemini-helium`. No provider key is stored in this repository. Without a key the default is deterministic behavior, including in the [local evidence run](evidence/load-reconnect.json).

| Feature         | Input and decision                                                                                                                                                                        | Failure or rejection                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chat moderation | First apply deterministic abuse/spam/link checks. Only text that passes goes to the optional classifier. A valid AI block rejects the message.                                            | A deterministic block cannot be overridden. Unconfigured provider, timeout, failure or malformed decision uses the deterministic result. Blocked/rate-limited posts are neither persisted nor broadcast.     |
| Commentary      | A per-match worker receives a committed ball. Its sheet uses only deliveries up to that sequence in the same cycle/innings.                                                               | An empty, too-long, or numerically ungrounded completion is discarded, as is a failed call. Return the deterministic delivery description. Historical cache misses are also reconstructed deterministically. |
| Ask the Match   | An authenticated, rate-limited question plus a sheet with current score, batting and bowling lines, recent deliveries and chase facts. Instructions treat the question as untrusted data. | Use a structured, deterministic score, wickets, run-rate, top-scorer or target answer if generated text is invalid or unavailable.                                                                           |

[`grounding.ts`](../apps/server/src/ai/grounding.ts) removes commas between digits and compares numeric tokens (including decimals) against explicit fact lines. It does not tokenize database IDs, timestamps, or arbitrary serialized rows. Whitespace is normalized; maximum accepted lengths are 280 characters for commentary and 500 for Ask. Passing this check does **not** prove that a model attached the right number to the right player, or that a number-free statement is true.

Commentary and Ask return provenance with `source: "ai"` or `"fallback"`, provider, and model (null for fallback). Chat returns its moderation source and model. The UI distinguishes AI text from **Match facts**. Provider timeout and transport handling live in [`ai.provider.ts`](../apps/server/src/ai/ai.provider.ts).

AI does not score runs, award points, ingest balls, authorize requests, assign roles or deliver WebSocket frames. The application does not put session tokens, account credentials, database settings or provider secrets in model prompts. The provider key authenticates the outbound HTTPS request; it is not model input. User-entered questions/messages are text inputs, so users should not put private information in them.

## Development

Planning and review used a separate OpenCode planning chat (DeepSeek V4.1 Flash 1214 Free); implementation used separate OpenCode chats without git access. UI passes 9–10 used GPT 6.2/6.3. Testing, review, commits and deployment were human-directed. Generated changes were checked against the real API and test suite; the load measurements are from a running built service, not model estimates.

Submission records: [sanitized ticket-level chat archive](ai/agent-chat.md) and [prompt and runtime-instruction log](ai/prompts.md). They are concise sanitized digests rather than verbatim transcripts and omit credentials, private configuration and raw authenticated payloads; checkable artifacts live in git history, tests and [evidence](evidence/README.md).
