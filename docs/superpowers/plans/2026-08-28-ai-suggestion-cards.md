# AI Suggestion Cards Engineering Plan

**Goal:** Add optional AI-authored next-step cards to completed Gaffer replies.
The card body stages according to a group-level `single` or `multiple` mode; a
distinct per-card Send-now control ensures that item is selected and submits the
resulting selection immediately. This plan begins after the design brief is
approved and Figma states exist; it does not authorize UI implementation during
the current exploration.

**Spec:** `docs/superpowers/specs/2026-08-28-ai-suggestion-cards-design.md`

## Architecture

A non-mutating MCP tool carries structured suggestion strings through the
existing Claude CLI stream. The daemon intercepts that tool's `tool_use` input,
sanitizes it, suppresses presentation-only tool chrome, and emits a dedicated
`chat_suggestions` WebSocket event before `chat_done`. The panel persists the
set on its assistant history entry, renders only the latest eligible set, and
tracks local selection according to the group mode. Existing Send and per-card
Send now converge on one submission function that combines attachments, quoted
context, the ordered selected suggestions, and any typed note into the next
normal user turn.

No AE bridge call, separate model call, Markdown sentinel, dependency, or new
group-level submission surface is required.

## Global constraints

- Keep panel source ES5-style (`var` and function expressions); there is no
  panel build step.
- Render model-authored strings with `textContent` only.
- The suggestion tool must never enqueue JSX or touch the serialized AE queue.
- Card-body selection must never submit. Only the existing Send control and the
  explicitly labelled per-card Send-now control may enter the shared submission
  path.
- Existing conversations and history without `suggestions` remain valid.
- Do not show cards until the assistant turn has completed successfully.
- Limit to four unique, non-empty strings of at most 160 characters. Missing or
  invalid selection mode becomes `single`.
- Follow the repository's Figma `data-fig` and capture/parity workflow once the
  design supplies canonical component IDs.

## Proposed file changes

- `panel/daemon/tools/presentSuggestions.js` — new no-op MCP presentation tool.
- `panel/daemon/suggestions.js` — new pure sanitization helper.
- `panel/daemon/mcp-server.js` — register the new tool.
- `panel/daemon/chat-handler.js` — allow/intercept the tool and emit the panel
  event without a tool dash.
- `panel/daemon/test/suggestions.test.mjs` — sanitization and event tests.
- `panel/prompts/gaffer.md` — optional suggestion-content guidance.
- `panel/index.html` — suggestion group/card states after Figma design.
- `panel/main.js` — receive, render, select, submit, persist, and restore.
- `design/scripts/panel-capture.mjs` — deterministic offered/selected states.
- `design/scripts/verify-parity.mjs` and parity anchors — numeric checks after
  the design is canonical.

## Phase 1 — finalize design contract

- [ ] Create a Figma Suggestion Group component and Suggestion Card variants:
  default, stage-hover/focus, send-hover/focus, selected, disabled/offline, long
  text.
- [ ] Create explicit group variants for `single` (“Choose one”) and `multiple`
  (“Choose any that apply”), including multi-select partial and all-selected
  states.
- [ ] Design 2-card and 4-card groups at 360×507, plus selected + typed-note,
  selected + reply quote, selected + image tray, and 125% text states.
- [ ] Decide the used-group history treatment. Default recommendation: remove
  the group when the next turn is submitted, while preserving the chosen text
  in the user bubble.
- [ ] Assign canonical Figma node IDs and extend the parity audit roots so the
  new surface cannot be missed by coverage checks.
- [ ] Confirm copy-action ordering when cards are present. Recommended DOM and
  visual order: assistant text/tool content → suggestions → Copy.
- [ ] Confirm the visual boundary and minimum hit target between the stage body
  and persistent trailing Send-now action. Neither action may be hover-only.

**Gate:** no panel CSS/markup implementation until these states and node IDs
are approved.

## Phase 2 — structured suggestion transport (daemon first)

### Task 2.1: pure sanitization

- [ ] Add `sanitizeSuggestionGroup(value)` in
  `panel/daemon/suggestions.js`.
- [ ] Accept `{ selectionMode, suggestions }`; trim strings, discard blanks,
  deduplicate exact post-trim values, clamp each to 160 characters, and return
  at most four. Default all invalid or missing modes to `single`.
- [ ] Write tests for both modes, invalid modes, blanks, duplicates, Unicode,
  overlength values, more than four choices, and input immutability.

Suggested interface:

```js
sanitizeSuggestionGroup(value)
// => { selectionMode: 'single'|'multiple', suggestions: string[] }
```

### Task 2.2: presentation MCP tool

- [ ] Add `presentSuggestions.js` and register it from `mcp-server.js`.
- [ ] Schema: `selectionMode` is optional `single|multiple` with default
  `single`; `suggestions` is an array of 1–4 strings, each 1–160 characters.
- [ ] Describe it as optional, non-mutating UI presentation that should be
  called after a complete answer only when concrete next steps are useful.
- [ ] Return a minimal text acknowledgement. Never accept `aeVersion`, call
  `queue.enqueue`, or execute JSX.
- [ ] Add `mcp__gaffer__presentSuggestions` to `GAFFER_TOOLS`.

### Task 2.3: stream interception

- [ ] Reset `pendingSuggestions` and suggestion-tool IDs at the beginning of
  every `handleChat()` call.
- [ ] In `_processEvent`, special-case the presentation tool before generic
  tool-pill handling. Sanitize its mode and suggestions and store the latest
  non-empty group.
- [ ] Suppress both running and completed tool-status events for its tool ID.
  Do not update `_lastEmit` to `tool`; presentation metadata must not create
  extra paragraph gaps in assistant prose.
- [ ] In the child close path, emit
  `{ type: 'chat_suggestions', suggestions: [...] }` immediately before
  `chat_done` only for a successful, non-cancelled turn with a valid set.
- [ ] Clear pending suggestions on `chat_error`, cancellation, stale-session
  retry, and context-overflow reset so one turn cannot leak choices into the
  next.
- [ ] If the tool is called more than once, use the latest valid set.

Write socket-event tests with a fake `{readyState: 1, send()}` target covering:
valid capture, invalid discard, no tool dash, no `_lastEmit` change, latest-set
wins, error/cancel clearing, and event ordering before `chat_done`.

## Phase 3 — agent guidance

- [ ] Add a short “Suggested next steps” section to `panel/prompts/gaffer.md`:
  answers must be complete without cards; call the tool only when useful;
  provide 2–4 distinct concrete requests; avoid destructive suggestions unless
  they continue an explicit user instruction.
- [ ] Put the same essentials in the MCP tool description so already-resumed
  sessions discover the behavior without forcing a session reset.
- [ ] Manually probe a new session and a resumed pre-feature session. Confirm
  no suggestions is a valid outcome and the tool never replaces answer text.

## Phase 4 — panel state and rendering

### Task 4.1: receive and persist

- [ ] Add `pendingTurnSuggestionGroup` and `selectedSuggestionIndices` panel
  state. Store selected indices in ascending/display order.
- [ ] Handle `chat_suggestions` by sanitizing defensively again and attaching
  the set to `#currentResponse`; do not render it as Markdown.
- [ ] Ensure `chat_result` fallback creates the same `.msg-text` structure as
  streamed chunks. Today it can assign `currentResponse.textContent` directly;
  leaving that path unchanged would mix card text into final-response history.
- [ ] In `finalizeChatResponse()`, persist
  `{ role: 'assistant', text, selectionMode, suggestions }` when valid
  suggestions exist.
- [ ] Restore only the terminal assistant entry's suggestions. Older entries
  and entries followed by a user message render without interactive cards.
- [ ] Treat `suggestions` as optional so old `chat-history.json` files remain
  compatible.

### Task 4.2: card builder

- [ ] Add one shared `buildSuggestionGroup(selectionMode, suggestions)` used by
  live turns and history restore.
- [ ] Build cards with DOM APIs and `textContent`; no interpolated HTML.
- [ ] Build each visual card as a non-button row containing two sibling buttons:
  a flexible `<button type="button" aria-pressed="false">` stage body and a
  persistent `<button type="button">` Send-now action. Apply the approved Figma
  anchors; never nest buttons.
- [ ] In `single`, selecting another index switches and selecting the active
  card clears it. In `multiple`, each card toggles independently. Keep submitted
  indices in display order regardless of click order.
- [ ] Do not move focus or submit from the stage handler. Give Send now an
  accessible label containing the suggestion text.
- [ ] Recompute the Send button's typed state from one shared predicate that
  includes text, images, reply quotes, and selected suggestion. Replace the
  current duplicated class toggles with this helper to avoid divergent states.

Suggested helper:

```js
function hasSubmittableChatContent() {
  return chatInputEl.value.trim().length > 0
    || pendingImages.length > 0
    || replyQuotes.length > 0
    || selectedSuggestionIndices.length > 0;
}
```

### Task 4.3: submit and transcript behavior

- [ ] Refactor the current send logic behind one canonical submission function
  that accepts an optional clicked suggestion index. Existing Send uses the
  staged indices. Send now ensures its clicked index is selected—replacing in
  `single`, adding in `multiple`—then uses that resulting set. Do not maintain
  two payload builders.
- [ ] Extend submission validation to accept one or more selected suggestions
  as valid content.
- [ ] Preserve the user's typed note. Construct agent text as the exact
  selected suggestion followed by a clearly separated optional refinement;
  retain the existing image and quoted-context prefixes.
- [ ] Extend `appendUserMessage` / `buildUserMessageEl` with optional structured
  suggestion metadata so the user bubble makes every chosen request, its order,
  and the note legible. Do not hide any submitted instruction.
- [ ] Consume selection and remove/deactivate the source group only after the
  WebSocket send path is entered, alongside the existing input/image/quote
  clearing.
- [ ] Send now on a non-selected card replaces the previous choice in `single`
  or adds to the existing set in `multiple`. It includes the currently visible
  note, images, and reply quotes exactly as staged + existing Send would.
- [ ] Enter the busy state synchronously before a second send action can fire;
  double-clicking Send now must emit one WebSocket `chat` message.
- [ ] Manual text submission with no selected card remains byte-for-byte
  equivalent to current behavior.
- [ ] Clear suggestions in `clearChat()` and do not create new suggestions on
  `showChatError()` or a cancelled partial reply.

## Phase 5 — design implementation and responsive behavior

- [ ] Implement approved CSS in `panel/index.html` using existing tokens and
  shared motion variables. Add new tokens to `design/tokens.json` only if the
  approved Figma component introduces them.
- [ ] Keep a vertical full-width layout. Verify four long cards do not obscure
  the composer; the chat should scroll rather than the group becoming a nested
  scroller.
- [ ] Scale only card text with `--chat-text`; keep hit target/padding stable.
- [ ] Implement default, hover, focus-visible, selected, and offline/disabled
  variants for both hit targets. Selection must include a non-color indicator,
  and Send now must remain visually distinct from the stage body.
- [ ] Ensure cards remain selectable while disconnected if desired by design,
  but rely on the existing offline Send state to prevent submission.
- [ ] Preserve the existing assistant bubble's max-width/margin behavior and
  copy-button order.

## Phase 6 — verification

### Automated

- [ ] Run `npm test` from `panel/daemon`.
- [ ] Add `suggestions-offered`, `suggestions-selected`,
  `suggestions-multi-selected`, and `suggestions-send-focus` deterministic states to
  `design/scripts/panel-capture.mjs`, using the real builder through the
  existing `window.__gaffer` audit seam.
- [ ] Capture the live CEP panel and run `diff-parity.mjs` and
  `verify-parity.mjs` after design IDs are anchored.
- [ ] Add numeric assertions for card typography, padding, gap, radius, selected
  treatment, focus affordance where measurable, and group placement.

### Manual matrix

- [ ] Mouse: single select/switch/clear; multi-select toggle/order/clear; submit.
- [ ] Mouse: Send now on unselected and differently selected cards; double-click
  deduplication.
- [ ] Keyboard: Tab order across both card actions; Space/Enter on stage selects
  without submitting; Space/Enter on Send now submits.
- [ ] Screen reader: labelled group, exact card text, pressed state, and
  unambiguous “Send now” names.
- [ ] Composer combinations: one suggestion; several compatible suggestions;
  suggestion set + note; set + image; set + quote; all together; manual text
  only.
- [ ] Lifecycle: success, tool-heavy response, no suggestions, invalid
  suggestions, error, stop/cancel, disconnect/reconnect, clear, reload.
- [ ] Layout: 2 and 4 cards; 360×507; narrower practical panel; long localized
  text; chat text at min/default/max.
- [ ] Safety: prove card selection alone produces no WebSocket `chat` message,
  no MCP AE call, and no AE undo-history entry. Prove Send now produces exactly
  the same payload as stage + existing Send.

## Acceptance criteria

- A successful assistant turn can present up to four structured cards without
  altering its visible prose or copy text.
- `single` enforces at most one choice; `multiple` allows compatible choices to
  toggle independently. Card-body selection is reversible and never submits.
- Existing Send/Enter accepts the ordered selection, while the distinct
  per-card Send now ensures that card is included and submits immediately. Both
  paths accept the same optional refinement and show the same exact requests in
  the user transcript.
- No suggestion path bypasses Gaffer's normal chat handler, AE inspection, undo,
  or verification behavior.
- Old history and suggestion-free turns behave exactly as before.
- All daemon tests pass and the approved Figma states pass the repository's
  live CEP parity workflow.
