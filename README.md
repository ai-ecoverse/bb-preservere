# bb-preservere

A [bb](https://getbb.app) plugin that keeps a thread going when a provider's
content filter stops it. You list the models you want in order of preference,
for example

```
opus-5.6 -> astra-6.2 -> grok-4.7
```

and when a turn fails with a content filter error, Preservere moves the thread
to the best model in that chain it has not tried yet and runs the failed turn
again. If that model is filtered too, it moves on to the next one, until the
chain runs out.

![Preservere's settings: the content filter options and a preference chain of five models, each row with a drag handle, its provider and a remove button](screenshots/settings.png)

## Install

From the bb marketplace:

```bash
bb plugin install preservere@bb-community
```

Or directly from GitHub, tracking releases:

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

Edit the chains under **Settings → Preservere → Preference chains**. Each chain
is a list of models, best first:

- **Add model** opens bb's own provider and model picker, with every model
  your providers list; pick one and press **Add**.

  ![Adding a model to a chain with bb's provider and model picker](screenshots/add-model.png)

- Drag a row by its handle to change the order, or remove it with ×.
- **Add a chain** starts another list. A thread uses the first chain that
  lists its model, or the first chain when none does.

The default chain, `opus-5.6 -> astra-6.2 -> grok-4.7`, uses model names that
match any provider: every word and version number in the name has to appear in
a model's id or display name, so `astra-6.2` matches
`amazon-bedrock/global.openai.gpt-6.2-astra` and Codex's `gpt-6.2-astra`, but
not `gpt-6-astra`. Such rows show **Any provider** and what they resolve to
right now. A model you pick in the picker is pinned to its provider.

Preservere compares models by family, ignoring region, vendor prefix, dates and
version suffixes: `amazon-bedrock/us.anthropic.claude-opus-5-6` and Claude
Code's `claude-opus-5-6` are the same model. When the thread's own provider
offers the next model's family, the thread stays there, on the variant closest
to its current model, so a thread on `amazon-bedrock/us.anthropic.claude-opus-5-6`
moves to `amazon-bedrock/us.openai.gpt-6.2-astra` even when the chain names the
global one, and stays in the US region. Only when the thread's provider lacks
the model does Preservere go to the provider the row names (or, for a model
name, the other available providers in the order bb lists them).

A model family counts as tried once it was filtered on the thread: after Opus
5.6 is filtered on Pi, Preservere does not try Opus 5.6 on Claude Code next. A
later failure of a model the thread was already moved away from (a stray retry,
or a turn you sent on it by hand) is left alone; run `bb preservere reset` to
let the chain start over.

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

## Moving back after compacting

Compacting usually drops the text that set off the filter. After a switch on the
same provider, the first turn after the thread compacts runs on the model and
reasoning level the thread had before the first switch, and the list of tried
models is cleared; if the filter stops it again, the chain starts over. A model
you picked by hand since the switch stays, and a handoff to another provider has
no way back.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Switch models on content filter errors | on | the master switch |
| Hand off to a new thread when the next model needs another provider | on | |
| Move back to the preferred model after compacting | on | see [above](#moving-back-after-compacting) |
| Treat every failure the provider classifies as policy as a content filter error | on | |
| Content filter pattern | `content[_ -]?filter\|flagged for possible` | case-insensitive regular expression |

## Commands

```bash
bb preservere chains                 # the chains, one per line
bb preservere chains set '<chains>'  # replace them: lines or ; between chains, -> between models
bb preservere resolve [thread]       # what each chain entry resolves to from that thread
bb preservere status [thread]        # tried models, switches and returns, as JSON
bb preservere reset [thread]         # forget the tried models and any pending return, so the chain starts over
```

`chains set` takes model names and `provider:model` pairs, such as
`bb preservere chains set 'opus-5.6 -> pi:amazon-bedrock/global.xai.grok-4.7'`.
Without a thread id the thread commands use the thread they run in. Decisions
are written to the plugin log: `bb plugin logs preservere`.

## More bb plugins from ai-ecoverse

- [bb-unfurl](https://github.com/ai-ecoverse/bb-unfurl) turns links in chat into rich previews (OpenGraph, Twitter Card, oEmbed), with Merge/Close quick actions on pull request cards.
- [bb-boat](https://github.com/ai-ecoverse/bb-boat) runs bb threads on boat.dev sandboxes (a machine provider).
- [bb-auggie](https://github.com/ai-ecoverse/bb-auggie) adds Augment Code's Auggie CLI as a coding-agent provider.
- [bb-droid](https://github.com/ai-ecoverse/bb-droid) adds Factory's droid CLI as a coding-agent provider.
- [bb-gh-copilot](https://github.com/ai-ecoverse/bb-gh-copilot) adds GitHub Copilot CLI as a coding-agent provider.

## License

MIT
