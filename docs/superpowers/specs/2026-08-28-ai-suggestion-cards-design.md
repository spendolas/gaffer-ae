# AI suggestion cards — design brief

**Branch:** none yet, idea kept for later
**Date:** 2026-08-28
**Status:** design-ready proposal; no UI implemented

## Outcome

After a useful assistant response, Gaffer may offer two to four concrete next
steps as full-width tappable cards. Tapping the card body stages a suggestion;
a distinct trailing Send-now control submits immediately. Groups are
single-select when the suggestions are alternatives and multi-select only when
the agent explicitly marks every item as compatible. Staged suggestions can be
reviewed, refined in the existing composer, and sent with the existing Send
button.

This is intentionally a **dual-action, adaptive-selection** interaction for v1.
It preserves a safe staging path, supports coherent batches, and gives users an
unmistakable one-click fast path when they already know what they want.

## Product fit

Gaffer is a compact CEP chat panel inside After Effects, not a general-purpose
chat page. The current product patterns that shape this feature are:

- Assistant output streams as plain text, renders as Markdown, and is persisted
  as `{ role, text }` in `chat-history.json`.
- The composer is the sole submission control. Enter (without Shift) or the
  embedded Send button submits; the button becomes Stop while Gaffer is busy.
- Images and quoted context are staged before submission. Both can coexist with
  typed text and are consumed only when Send is invoked.
- The panel is commonly narrow (the parity baseline is 360×507), uses a
  vertically scrolling chat, supports chat-text scaling, and already has
  overlapping input trays, update banners, tool states, and activity controls.
- Gaffer can mutate a real AE project. Existing agent guidance requires
  inspection before non-trivial work and verification after mutation.

The card's two actions must remain explicit: its body behaves like staged
intent, while its Send-now control behaves like the existing Send button.

## Interaction models considered

| Model | Behavior | Strengths | Costs / risks | Verdict |
|---|---|---|---|---|
| Single tap submits immediately | Tapping anywhere on a card sends its prompt and starts a turn | Fastest; minimal chrome; good for low-risk questions | A stray tap can begin an AE mutation; Enter/Space on a focused card also executes; destructive/read-only classification would have to be trusted; hard to recover once busy | Reject as the card's only behavior |
| Conditional multi-select + explicit submit | In a group explicitly marked combinable, cards toggle like checkboxes and Send submits all selected actions | Efficient for independent batch work; explicit commitment; avoids forcing users to restate a useful bundle | Bad metadata could combine conflicting or order-sensitive actions; more state in a small panel | Include, defaulting conservatively to single-select |
| Single-select + existing Send | One card is staged at a time; Send submits it, with an optional typed refinement | Clear intent, no accidental execution, predictable task size, reuses current send/busy behavior | One extra action when no refinement is needed | Keep as the primary card-body behavior |
| Tap inserts text into composer | Tapping copies the suggestion into the textarea for editing and normal submission | Simple mental model; visible exact prompt; comparatively small implementation | Can overwrite or awkwardly append to an existing draft; loses a distinct selected state; long suggestions distort composer height | Viable fallback, not preferred |
| **Dual-action card with group selection mode** | Main card body stages according to `single` or `multiple`; a separate trailing Send-now button ensures that item is selected and submits the resulting set | Supports alternatives, coherent batches, deliberate refinement, and expert speed; both send paths share one pipeline | Two focus targets per card and conditional selection semantics require clear group copy and states | **Recommend** |
| Secondary AI call after every answer | A separate model call generates cards from the completed response | Decouples suggestion generation from the main answer | Adds latency, token use, failure modes, and suggestions that may miss tool context | Reject |

Immediate submission is a user-authored send, not a claim that the suggestion is
safe or read-only. It still starts a normal Gaffer turn with the same inspection,
undo, verification, busy, and error behavior as the existing Send button.

## Recommended user flow

1. The user sends a normal request.
2. Gaffer streams its answer and tool activity exactly as today.
3. When the turn completes successfully, zero or one suggestion group appears
   below the assistant text. Suggestions never appear mid-stream.
4. The group contains two to four vertically stacked dual-action cards and an
   explicit selection mode. Each card displays the exact request that will be
   sent—there is no hidden action payload.
5. For `single`, tapping a card body selects it, tapping another switches, and
   tapping the selected card clears it. For `multiple`, card bodies toggle
   independently. Any selection makes the existing Send button active.
6. Tapping the card's distinct Send-now control submits that card immediately.
   More precisely, it ensures that card is selected and invokes the existing
   Send behavior. In a multi-select group, already selected compatible items
   are included rather than silently discarded.
7. The user may type a refinement in the composer. Typed text never gets
   replaced by card selection.
8. Either send path submits the selected suggestion or ordered suggestion set,
   followed by the user's optional note.
   The user bubble records both so the transcript remains understandable.
9. As soon as any new turn is submitted, the previous suggestion group becomes
   inactive and is removed from the live conversation surface. The new
   assistant response may offer a new group.

Manual text entry remains valid with no card selected. Selecting a card is never
required to continue the conversation.

## Content rules

- Suggestions are optional. A complete answer must stand on its own.
- Prefer 2–4 suggestions; never render more than 4.
- Each suggestion is a single, concrete request that can be sent unchanged.
- Keep visible text to 160 characters and ideally two lines at the baseline
  panel width.
- Suggestions should be distinct, not restatements of the same action.
- Default to `single`. Use `multiple` only when every suggestion in the group
  can be performed together without contradiction, hidden dependency, or a
  forced either/or choice. Mixed groups are not allowed.
- Multi-select submission preserves display order. If order materially affects
  the outcome, the agent should offer a single combined suggestion instead.
- Do not suggest destructive actions unless they directly continue an explicit
  user request. A selected suggestion still goes through Gaffer's normal
  inspect/verify rules.
- The visible card text and submitted prompt are the same string. Optional
  analytics IDs are generated locally, not supplied by the model.

Examples after “I found three expressions with errors”:

- “Fix all three expression errors and verify each property.”
- “Show me the errors and affected layers before changing anything.”
- “Fix only the expression on the selected layer.”

## Placement and visual brief

- Place the group inside the latest assistant response, after its text/tool
  content and before the copy action.
- Use a vertical, full-width stack. Do not use a horizontal carousel or a
  two-column grid at the 360 px baseline.
- Give the group an accessible label such as “Suggested next steps”; whether
  that label is visually present or screen-reader-only is a design decision.
- Multi-select groups need visible instruction such as “Choose any that apply”;
  alternative groups may use “Choose one”. Do not rely on checkbox/radio shape
  alone to explain the mode.
- Cards should read as choices, not miniature assistant bubbles. Reuse Gaffer's
  token system, type scale, radii, and shared state easing.
- Treat each visual card as a row with two unmistakable hit targets: a flexible
  stage/select body and a fixed trailing Send-now button. Use a divider, spacing,
  or shape boundary so the fast path cannot be mistaken for part of the body.
- The Send-now button must be persistently visible, not hover-revealed. Reuse
  the existing up/send icon if it remains legible, plus a tooltip and accessible
  label; do not use an ambiguous lightning symbol.
- Selection must use more than color: add a persistent check/selection mark and
  a border or shape change. Preserve a strong `:focus-visible` treatment.
- Card text scales with `--chat-text`; card padding and hit target do not.
- Target at least a 36 px card height in this dense desktop panel, with the full
  stage body and trailing action clickable. Avoid hover-only information.
- The selection should activate the existing Send button's “typed” visual
  state when one or more suggestions are selected, even when the textarea is
  empty. Do not add a second submit button to the group as a whole; the only
  additional submit controls are the per-card Send-now buttons.

Design the component against: empty composer, typed composer, selected card,
selected card + typed note, multi-select with 2 and 3 choices selected, Send-now
hover/focus, disconnected panel, busy turn, 2-card and 4-card groups, long text,
125% chat text, and the 360×507 baseline.

## State model

| State | Cards | Composer / Send | Transition |
|---|---|---|---|
| None | Not shown | Existing behavior | No valid suggestions or group consumed |
| Offered | Enabled, none selected | Send reflects only typed text/images/quotes | Tap a card |
| Selected | One card in `single`, or one or more in `multiple`, visibly selected | Send active; typed note optional | Toggle/switch, clear, or Send |
| Send now | Clicked card is ensured selected; existing compatible selections remain in `multiple` | Same payload and lifecycle as resulting selection + existing Send | Dedicated trailing button |
| Disconnected | Selection may remain visible; cards may still be selected | Existing offline Send state prevents submission | Reconnect |
| Submitting / busy | Previous group removed; all card actions disabled | Existing Stop state | Assistant turn completes/errors |
| Error / cancelled | No newly generated cards | Existing error/partial-response behavior | Next user request |
| Restored session | Only the latest terminal assistant entry may restore an offered group; selection itself is cleared | Existing draft behavior | User selects or types |

If AE state changes between offering and submission, the card still sends a
normal request; Gaffer must inspect current project state before acting. Cards
must never cache an AE object reference or bypass agent safety checks.

## Edge cases

- **Existing typed draft:** selecting a card preserves it and treats it as a
  refinement. Send now does the same: it submits the clicked suggestion plus
  the currently visible typed refinement. No replacement confirmation or modal
  is needed.
- **Images / reply quotes staged:** they may coexist with one or more selected
  suggestions. Both send paths use the same order: attachments/quoted context,
  clicked or selected suggestions in display order, then typed refinement.
- **A different card is selected:** in `single`, Send now replaces the previous
  choice. In `multiple`, it adds the clicked card to the existing compatible
  selection and submits the resulting set.
- **Duplicate or blank suggestions:** trim, deduplicate exact text, discard
  blanks, and hide the group if nothing valid remains.
- **Oversized / unsafe model content:** enforce count and length limits in the
  daemon and render with `textContent`, never `innerHTML`.
- **Invalid selection mode:** missing, unknown, mixed, or otherwise uncertain
  metadata falls back to `single`.
- **Repeated suggestion calls:** the latest valid set in a turn wins.
- **Rapid input:** card-body taps only change local selection. Send-now must
  synchronously enter the existing busy state so double clicks and a concurrent
  existing-Send click cannot create duplicate turns.
- **Reload:** suggestion choices may restore from chat history, but an unsent
  selection does not need to persist because typed drafts, pasted images, and
  staged quotes also do not currently survive reload.
- **Old history:** historical assistant messages render normally without
  cards. The feature is additive to the persisted schema.
- **No suggestion support / model ignores it:** the answer renders exactly as
  today; this is a progressive enhancement.

## Accessibility behavior

- Render a labelled group of visual card rows. Implement the stage body and
  Send-now action as separate real `<button type="button">` siblings within
  each row; do not nest buttons.
- Use `aria-pressed="true|false"` on each stage button. Enforce at most one in
  `single`; allow independent pressed states in `multiple`. Label the group with
  its selection instruction and give the adjacent action a label such as “Send
  now: Fix all three expression errors”.
- Tab reaches both actions and the existing Send button. Space or Enter on the
  stage button selects only; Space or Enter on Send now submits immediately.
- Keep DOM order equal to visual order. Never move focus after selection.
- Use visible focus, selected icon/text, and sufficient contrast; selection
  cannot be color-only.
- Card content is plain text and participates in chat text scaling.
- The group label and pressed state should make “suggestion offered” and
  “suggestion selected” understandable without relying on sound.

## Structured delivery contract

Do not parse special Markdown or make a second AI call. Add a local,
non-mutating Gaffer MCP presentation tool, tentatively
`mcp__gaffer__presentSuggestions`, with this input:

```json
{
  "selectionMode": "single",
  "suggestions": [
    "Fix all three expression errors and verify each property.",
    "Show me the errors and affected layers before changing anything."
  ]
}
```

`selectionMode` is `single` or `multiple` and defaults to `single`. The tool
performs no AE operation. `ChatHandler` recognizes its streamed
`tool_use` block, sanitizes and holds the latest set for that turn, suppresses
the normal tool-status dash for this presentation-only call, and sends a
`chat_suggestions` WebSocket event immediately before `chat_done`. The panel
attaches the data to the current assistant entry and renders it after the turn
is complete.

Why this contract:

- Tool input is structured regardless of stream chunk boundaries.
- Suggestions do not leak into copied Markdown or assistant prose.
- There is no extra model request.
- Invalid or absent tool use naturally falls back to the current chat UI.
- The tool's description can teach resumed sessions how to use it even when
  their original system prompt predates the feature.

## Success criteria

- Users can understand that the card body stages, the trailing action sends
  now, and the existing Send button commits a staged choice without a tutorial.
- Card-body selection never starts a turn. Only the explicitly labelled
  Send-now control or existing Send button does.
- Every selected item is visible before submission, and the ordered submitted
  set is visible afterward.
- Send now and staged + Send produce the same request payload and transcript.
- Suggestions add no second AI call and no parsing dependency on assistant
  prose.
- All existing chat paths work unchanged when no suggestions are present.
- The feature is keyboard-operable and screen-reader state is explicit.
- The design survives the 360×507 baseline, four cards, and enlarged chat text
  without obscuring the composer or activity controls.

## Deferred questions, not blockers for design

- Whether used suggestion groups should disappear immediately (recommended) or
  remain as disabled history.
- Whether usage supports multiple independently labelled suggestion groups;
  v1 allows one group and forbids mixed compatibility within it.
- Whether usage supports a preference or shortcut for making the entire card
  an immediate-send target; v1 keeps the two hit targets explicit.
