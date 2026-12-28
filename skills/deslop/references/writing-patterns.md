# Writing patterns

Edit for the reader, not to guess who wrote the text. Keep the writer's [voice](https://developers.google.com/style/tone), the purpose of the piece, and the facts the evidence supports.

## Give a new reader enough context

Before: “As discussed, we went with B after the issue with the old flow. Unlike the previous draft, this one calls out the TTL. Invite links expire after 24 hours.”

After: “Invite links expire after 24 hours.”

Name the decision, feature, or limit instead of referring to an earlier draft, a meeting, or an internal label. Spell out unfamiliar acronyms if readers need the term. Cut patch history. Preserve rejected alternatives and decision rationale in ADRs, RFCs, and design docs; elsewhere keep a reason when it helps someone act.

Before: “Quick update on the RC: we're going to hold it until Friday because the import test failed. In summary, that's where things stand.”

After: “We're holding the release candidate until Friday because the import test failed.”

## Keep short messages short

Before: “**Action required:** Thanks so much for the amazing work! I just wanted to reach out to see if you could possibly send the invoice by Friday. Happy to jump on a call or send a reminder if helpful!”

After: “Could you send the invoice by Friday?”

Write like a peer. Skip headings, automatic praise, corporate enthusiasm, and elaborate politeness. Keep every legitimate ask, question, and deadline; cut only filler, unsolicited offers, and follow-up menus. A status note may need no ask at all. Don't volunteer anyone's time or erase a commitment already made.

## Name the action and its limits

Before: “Our robust export solution seamlessly leverages background processing. Once the export is ready, the resulting artifact is available in Downloads. The generated asset expires 24 hours later.”

After: “Exports run in the background. You can find the finished export in Downloads for 24 hours.”

Use the label readers see in the interface and one term per concept. Keep a technical term when a simpler word would change its meaning. One successful test doesn't prove something always works.

Before: “It's not just a faster search, it's a major milestone. Finding a record is now quick, easy, and effortless. It's less about typing and more about discovery: you can search by email.”

After: “You can now search for a record by email.”

Drop scripted contrasts and strings of near-synonyms. If measurements support “faster,” keep the result and the comparison. Keep distinctions with practical consequences, such as “Deleting a shortcut leaves the original file intact.”

## Read it aloud

Before: “**Setup:** Choose a folder. **Action:** Select Save. **Outcome:** The app saves your choice.”

After: “Choose a folder and select **Save**.”

Read the result aloud so the words carry the meaning without visual formatting. Cut what the reader can already see, smooth out colon-heavy lead-ins, repeated bold labels, and fragmented headings, and keep useful lists and tables in longer docs. In authored prose, replace every em dash with a comma, period, or parentheses; preserve em dashes inside verbatim quotes, error messages, UI labels, and quoted text. If a pair of dashes interrupts “The link expires tomorrow” to add “sent by email,” write “The link we emailed you expires tomorrow.”

Merge headings that introduce sentence fragments. In longer docs, keep numbered steps when order matters, bullets for independent choices, and tables for comparisons. Don't pad a list to reach three items.

## Deliver the text itself

Before: “Here's a cleaner version you can paste: ‘The server returned 503. A retry may work.’ Let me know if you'd like a shorter version.”

After: “The server returned 503. A retry may work.”

Return standalone copy directly, without a preamble, fence, or edit notes unless asked for notes or a summary. Keep placeholders, button labels, and length limits.

For a PR, lead with the effect, keep the reason, links, and required fields, and distinguish planned checks from completed ones. In docs, preserve commands, flags, examples, and version requirements. In code comments, explain the invariant or the upstream defect or platform quirk that makes the code surprising: “Key order affects the signature.”
