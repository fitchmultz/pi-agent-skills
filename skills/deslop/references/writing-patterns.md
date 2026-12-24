# Writing patterns

Treat these as editing cues, never as authorship detectors. Check claims before polishing them. Preserve the writer's [tone](https://developers.google.com/style/tone) and the reader's reason for being here.

## Put the decision first

Before: “Thanks for the great question! I wanted to take a moment to share an update on the release. We've decided to wait until Friday because the import test failed. In summary, that's where things stand.”

After: “We're holding the release until Friday because the import test failed.”

Keep a real thank-you or a necessary next step. Cut the announcement that an answer is coming and the recap that repeats it.

## Name the action and its limits

Before: “Our robust export solution seamlessly leverages background processing. Once the export is ready, the resulting artifact is available in Downloads. The generated asset expires 24 hours later.”

After: “Exports run in the background. You can find the finished export in Downloads for 24 hours.”

Use the label readers see in the interface. Keep a precise technical term when a simpler word would change its meaning. If the only evidence is one successful run, don't turn “worked in this test” into “always works.”

## Keep the distinction that matters

Before: “It's not just a faster search, it's a major milestone. Finding a record is now quick, easy, and effortless. It's less about typing and more about discovery: you can search by email.”

After: “You can now search for a record by email.”

If measurements support “faster,” keep the result and the comparison. Drop empty significance and strings of near-synonyms. Keep a practical contrast such as “Deleting a shortcut leaves the original file intact.”

Before: “You're absolutely right! I think it might perhaps be worth considering a retry, though we can't say for sure. The server returned 503.”

After: “The server returned 503. A retry may work.”

Keep the uncertainty about recovery. Drop reflexive praise and hedges that obscure the recommendation.

## Listen for the template

Before: “**Setup:** Choose a folder. **Action:** Select Save. **Outcome:** The app saves your choice.”

After: “Choose a folder and select **Save**.”

Read it aloud. If every sentence stops for an em dash, a colon, or a bold label, let the main action carry the sentence. Merge headings that introduce just a fragment. Keep numbered steps when order matters, bullets for independent choices, and tables for comparisons. Three real requirements still belong on the page.

## Deliver text people can use

- **Standalone message or UI copy:** Return the text directly, with no wrapper or explanation unless requested. Preserve the ask, deadlines, button labels, placeholders, and any length limit.
- **PR description:** Lead with the effect on the reader or system. Preserve the reason for the change, links, required template fields, and actual verification. Distinguish planned checks from completed ones.
- **README or docs:** Put prerequisites where readers need them. Keep commands, flags, examples, links, and version constraints accurate. Don't change a command merely to smooth the sentence around it.
- **Comment:** Explain why the code must work this way. “Here we sort the keys to ensure the signature stays stable across runs” becomes “Key order affects the signature.”
