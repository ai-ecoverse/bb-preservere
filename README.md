# bb-preservere

A [bb](https://getbb.app) plugin that keeps a thread going when a provider's
content filter stops it. You list the models you want in order of preference,
for example

```
opus-5.5 -> astra-6.2 -> grok-4.7
```

and when a turn fails with a content filter error, Preservere moves the thread
to the best model in that chain it has not tried yet and runs the failed turn
again. If that model is filtered too, it moves on to the next one, until the
chain runs out.

## Install

```bash
bb plugin install git:https://github.com/ai-ecoverse/bb-preservere.git@^1.0.0
```

For local development:

```bash
npm install
npm run lint
npm test
bb plugin install .
```

## What counts as a content filter error

A failed turn counts when either

- the provider classifies the failure as `policy` (Codex's "This content was
  flagged for possible cybersecurity risk", for example), or
- the provider's error text matches the **Content filter pattern**, by default
  `content[_ -]?filter|flagged for possible`, which catches Bedrock's
  `Provider stopped with: content_filtered` as Pi reports it.

Every other failure (overloads, rate limits, lost connections) is left to bb's
own retry plugins.

## Preference chains

Write one chain per line, best model first, with `->` between entries (`→`,
`=>`, `>` and `,` work too). An entry is either

- a model name, such as `opus-5.5`, `astra-6.2` or `grok-4.7`, matched loosely
  against the model ids and display names each provider lists: every word and
  version number in the entry has to appear, so `astra-6.2` matches
  `amazon-bedrock/global.openai.gpt-6.2-astra` and Codex's `gpt-6.2-astra`,
  but not `gpt-6-astra`; or
- `provider:model`, such as `claude-code:opus-5.5` or
  `pi:amazon-bedrock/us.xai.grok-4.7`, to pin the provider.

A thread uses the first chain that contains its current model, or the first
chain when none does. A model name resolves on the thread's own provider first,
choosing the variant that shares the longest prefix with the current model, so
a thread on `amazon-bedrock/us.anthropic.claude-opus-5-5` moves to
`amazon-bedrock/us.openai.gpt-6.2-astra` and stays in the US region. Only when
the thread's provider has no match does it look at the other available
providers, in the order bb lists them.

A model counts as tried once it was filtered on the thread, and so does every
chain entry it matches: after Opus 5.5 is filtered on Pi, Preservere does not
try Opus 5.5 on Claude Code next. A later failure of a model the thread was
already moved away from (a stray retry, or a turn you sent on it by hand) is
left alone; run `bb preservere reset` to let the chain start over.

## How it switches

- **Same provider.** Preservere sets the thread's model, then asks bb to retry
  the failed turn and changes the retry's model before it is sent. The retry
  continues the conversation as bb's own retry does: no new user message, and
  a turn the provider had already accepted resumes with "Please continue." The
  reasoning level stays when the new model supports it, otherwise the model's
  default is used.
- **Another provider.** A provider session cannot change hands, so Preservere
  starts a new thread on the next model in the same environment, with the same
  parent and section, prompted with `Continue from @thread:<id>` the way bb's
  own "Hand off to new thread" does, and told to leave the old thread alone.
  The new thread inherits the list of tried models. Turn **Hand off to a new
  thread…** off to stay on the thread's provider and skip entries that would
  need another one.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Switch models on content filter errors | on | the master switch |
| Preference chains | `opus-5.5 -> astra-6.2 -> grok-4.7` | one chain per line |
| Hand off to a new thread when the next model needs another provider | on | |
| Treat every failure the provider classifies as policy as a content filter error | on | |
| Content filter pattern | `content[_ -]?filter\|flagged for possible` | case-insensitive regular expression |

```bash
bb plugin config preservere set chains 'opus-5.5 -> astra-6.2 -> grok-4.7'
```

## Commands

```bash
bb preservere resolve [thread]   # what each chain entry resolves to from that thread
bb preservere status [thread]    # tried models and switches, as JSON
bb preservere reset [thread]     # forget the tried models, so the chain starts over
```

Without a thread id the commands use the thread they run in. Decisions are
written to the plugin log: `bb plugin logs preservere`.

## License

MIT
