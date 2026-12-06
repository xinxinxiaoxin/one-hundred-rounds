# one hundred rounds

A Magpie plugin that tracks conversation requests and starts compaction before a provider's 100-request limit. Select providers already configured in Magpie to cover their conversation models, including requests from main conversations and subagents.

The default thresholds are **95 requests for native client compaction** and **97 requests for plugin-generated summaries**. The settings page follows Magpie's light and dark themes.

## Installation

Add the GitHub repository from Magpie's plugin manager, or run the following command.

```sh
magpie plugin add github:xinxinxiaoxin/one-hundred-rounds
```

Open **one hundred rounds** in the sidebar, select the providers to protect, and save. The initial provider selection is empty. Provider selection covers all conversation models from each selected provider, including models added later.

The plugin reads the existing provider list through Magpie's `providers:list` permission. Provider credentials are managed by Magpie.

## Settings

| Setting | Default | Behavior |
| --- | --- | --- |
| Protection | Enabled | Applies protection to selected providers. |
| Protected providers | Empty | Select providers from the existing Magpie provider list. |
| Native compaction threshold | 95 requests | Sends a usage signal that prompts supported clients to compact. |
| Summary fallback threshold | 97 requests | Summarizes older history if native compaction has not completed. |
| Backup summary model | Empty | Uses the current model when empty, or an existing full model ID such as `provider/model`. |

The backup model is configured on the plugin page and saved in the plugin's own settings. It can handle summary fallback and eligible native compaction requests. Conversation history sent for compaction is shared with that model and incurs model usage charges. The regular task continues with its original model.

## How it works

- Tracks requests per conversation window and adjusts the estimate using assistant and tool history. Tool continuations and failed client attempts contribute to the estimate. Magpie's internal provider retries are not counted individually.
- At 95 requests, raises the usage value in successful client responses to trigger native compaction. Codex receives a `total_tokens` signal, while Claude receives an `input_tokens` signal. Magpie records actual upstream usage. Client usage displays may include the control value.
- At 97 requests, summarizes older history through the local Magpie gateway. It keeps at least the latest 12 messages or items and extends the retained boundary to preserve tool calls with their results.
- Reuses the saved summary when a client continues sending the original history. Native compaction starts a new counting window.
- Applies protection when the actual upstream provider is selected, including ordinary routing through provider groups.
- Tracks subagent windows independently where client identifiers and history allow it. Identical new subagent tasks may briefly share their initial count until their first tool call distinguishes them.
- For directly selected provider models, a slow summary continues in the background for up to three minutes. The regular request receives a retryable HTTP 503 while it waits. Two consecutive summary failures return a specific error. A retry is allowed after one minute or after changing the backup model.

## Local data

State is stored in `~/.config/magpie/round-guard/state.json`, or under `$XDG_CONFIG_HOME/magpie/round-guard/state.json` when configured. It contains window counts, summary text, and timestamps for up to 512 windows. Summaries can contain task content.

History-prefix digests match reusable summaries without storing full historical transcripts. Summary generation uses the local Magpie gateway and its existing authentication.

Pausing protection or deselecting a provider resumes forwarding the history supplied by the client. Doing this during a long task can restore the original history and encounter the provider's request limit again.

## Validation

```sh
npm test
npm run test:host
```

The host tests use isolated home and configuration directories, local scripted upstreams, and temporary ports. Artifacts are stored under `.sandbox/`. Set `ROUND_GUARD_MAGPIE` and `ROUND_GUARD_BUN` to override executable paths.

Optional client tests run the locally installed Codex and Claude executors against the isolated gateway. Set `ROUND_GUARD_CODEX=1` or `ROUND_GUARD_CLAUDE=1` before running `npm run test:host`. Their executable paths can be set through `ROUND_GUARD_CODEX_BIN` and `ROUND_GUARD_CLAUDE_BIN`.

Version 0.1.0 was tested with Magpie 0.1.5733, Codex 0.174.0-alpha.17, and the Claude Desktop bundled Claude Code 2.1.335 executor. Validation covered 200-request protocol sequences, repeated summary cycles, subagents completing 102 tool calls, slow summaries, bounded summary failures, provider selection, and settings persistence. [Validation record](VALIDATION.md)

## Limitations

- **Codex recovery after an upstream 100-request error remains unsupported.** In the tested version, a subagent stops after that error. The current public middleware API cannot resend the same failed request. The 95/97 thresholds depend on estimates and may not cover a provider that reaches its limit earlier.
- Claude Code 2.1.335 recovered from a tested HTTP 400 request-limit error after the plugin translated it into a recognized context error. Recovery across other HTTP statuses and streaming errors remains unverified.
- Provider groups support ordinary signaling and summaries for known selected providers. A newly encountered group member, provider failover, or a slow summary does not have the same forwarding-pause guarantee as a directly selected provider model.
- Encrypted native compaction items require a compatible native compaction path. Summary-model failure, insufficient model context capacity, or an exhausted client retry budget can stop a task.
- Validation used local scripted upstreams and desktop-bundled executors. Live provider counting, summary quality from real models, complete desktop GUI flows, and the Claude Cowork VM workflow remain unverified.

## License

Released under the MIT License. Third-party attribution is included in a separate notice. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

Plugin interfaces follow the official Magpie developer documentation. [Magpie plugin documentation](https://usemagpie.ai/docs/zh/plugins)
