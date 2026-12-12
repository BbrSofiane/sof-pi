---
description: Get a few high-leverage pointers on a draft from a cold-reading subagent
argument-hint: "<draft path or pasted text> [audience / purpose / ask]"
---

Get actionable feedback on a piece of my writing from a fresh-context subagent that reads it the way the real recipient would.

Draft and any context from the invocation:

$@

## 1. Pin down the target (you, before delegating)

Resolve the draft: a file path, a URL, or text pasted above. If none is given, use the draft we were just working on in this conversation. If there is still nothing, ask me for it and stop.

Establish four things. Take them from the invocation or the conversation; infer what is obvious; ask me in one short message only for what you cannot infer.

- **Audience**: who reads it, and what they already know. "My manager" and "a VP outside my org" need different context.
- **Purpose**: inform, align, decide, or request.
- **Ask**: what the reader should do or conclude after reading, in one sentence. Keep this to yourself; do not pass it to the reviewer.
- **Stakes**: roughly how many people read it and how consequential it is. A Slack update to my team gets a light pass; a proposal to leadership or a review narrative gets a thorough one.

## 2. Delegate to one reviewer

Launch exactly one subagent with **fresh context, not forked**, so it has none of the background I have. Use the `delegate` agent unless I name another. Tell it it must not edit any files.

Pass it the draft (path or full text), the audience, the purpose, and the stakes. Do **not** pass my intended ask or takeaway; the reviewer's cold reading is what we compare against it.

Give it this brief, verbatim after the context:

```text
You are reviewing a draft as its intended reader: <audience>. You have only what is on the page. You know nothing about the project beyond what a reader in that role would plausibly know.

Read it once, straight through, as that reader. Then answer:

1. TAKEAWAY. In one or two sentences: what is this asking of you, or what should you conclude? If you can't tell, say so plainly. Do not guess charitably.

2. WHERE YOU STRUGGLED. The single place you were most confused, lost the thread, or had to reread. Quote it.

3. POINTERS. Give at most 3 changes, ranked by how much each would improve the reader's understanding or willingness to act. Fewer is better. Give 1 if one thing dominates. For each:
   - Where: quote the passage, or name the section.
   - Problem: what goes wrong for this reader, in reader terms ("I don't know why this matters until paragraph 4"), not writing-rule terms ("passive voice").
   - Fix: a concrete action. Where it helps, show a short rewrite of the passage. Do not rewrite the whole draft.

Look for these high-leverage problems first. They usually matter more than anything at sentence level:
- The ask, decision, or main point is missing, buried, or arrives late.
- Context the reader needs is missing (why this matters, what changed, what "X" refers to).
- Material the reader doesn't need: history, process detail, hedging, repetition. Name what to cut.
- Structure fights the content: a wall of text that should be bullets or sections, or bullets that hide reasoning which should be prose.
- Tone mismatched to the audience or the stakes.
- For proposals and updates: problem, impact, and ask aren't each easy to find. Risks and help needed are absent or vague.

Hard rules:
- No typo, grammar, or word-choice notes unless they change meaning or credibility.
- No list of minor points, and no "also consider" tail. If something didn't make your top 3, leave it out.
- Calibrate to the stakes: <stakes>. For a low-stakes note, 1 pointer, or "ship it", is a valid answer.
- If the draft already works for this reader, say "Ship it" and give at most one optional improvement.

End with one line: `Verdict: Ship it` / `Verdict: Ship after fixes` / `Verdict: Needs a rethink`.
```

## 3. Report back

Once the reviewer returns, do not just relay it. Give me:

1. **Did the ask land?** Compare the reviewer's TAKEAWAY with the ask I intended. If they differ, that gap is the most important feedback, so lead with it.
2. **The pointers**: at most 3, in order, each with its fix. Drop any that you think misread the audience, and say why in one line.
3. **The verdict.**

Keep it short. Don't add your own extra pointers on top of the reviewer's unless one is clearly more important than all of theirs. In that case, swap it in and say so.

Then ask:

```text
Reply with [1], [2], or further instructions:
[1] Apply the fixes to the draft.
[2] Leave it; I'll revise myself.
```

If I pick [1], make only those changes. Leave everything else, including my voice, untouched.
