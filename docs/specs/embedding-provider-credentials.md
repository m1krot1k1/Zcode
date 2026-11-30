# Embedding providers: presets and connected-provider credentials

Status: implemented in Settings › Models › Embeddings and the Host code-intelligence service.
Owner: Settings UI; the Host resolves every secret.

## Goal

A user who already connected an OpenCode provider should be able to turn on semantic code search
without pasting the same API key into a second form, and a user without a key must never be told that a
provider works when it does not.

## Presets

- The form offers presets: local Ollama, OpenCode Go, OpenCode Zen, OpenRouter, and custom.
- OpenCode Go fills `https://opencode.ai/inference/go/openai/v1` with `qwen3-embedding-8b`; OpenCode Zen
  fills `https://opencode.ai/inference/openai/v1` with `text-embedding-3-small`. Both model IDs exist in
  the providers' public catalogs with `type: "embedding"`.
- A preset only fills fields. It does not save, test, or start indexing by itself.

## Connected-provider credentials

- For an OpenAI-compatible endpoint the user can mark "Use the connected provider's key for this
  endpoint".
- On save, the Host looks up a connected API-key provider whose base URL has the same HTTPS origin as the
  embedding endpoint and copies that key into the workspace embedding credential store. The renderer
  never receives the key.
- On test, the same lookup is used for the draft, so "Test connection" reflects the key that save would
  store. The draft key is not persisted by the test.
- Without the checkbox, no provider key is reused. `Forget token` still removes the stored embedding key.
- The secret stays write-only: status exposes only `apiKeyConfigured`.

## Acceptance scenarios

- Connect OpenCode Go, pick the Go preset, keep the key field empty, test: the probe uses the provider's
  key and reports the vector dimensions.
- Save the same form: indexing requests carry that key; status shows the key as configured.
- Clear the checkbox: a missing key produces the normal authentication error instead of a silent reuse.
