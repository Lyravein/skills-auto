---
name: docs-writer
description: Write and update developer documentation, README files, API references, and usage guides with clear examples
triggers:
  - tulis dokumentasi
  - write docs
  - update readme
  - dokumentasi api
---

# Docs Writer

Use this skill whenever the request asks for documentation: a README, an API
reference, a usage guide, a migration note, or a contributor guide. Good
documentation answers the reader's next question before they have to ask it and
never claims something the code does not do.

## Working method

1. State the audience and the single outcome the reader wants. A README reader
   wants to install the tool and run the first useful command. An API reader
   wants to know the inputs, outputs, errors, and one working call. A
   contributor wants the local loop and the review rules.
2. Collect facts before writing. Read the source code, the tests, the example
   config, and the CLI parser. Copy flag names, defaults, and paths from the
   code, not from memory. If a default is empty, say so and explain what the
   empty value means.
3. Sketch the outline with headings that name concrete tasks. Replace vague
   labels such as "Miscellaneous" or "More details" with the actual job, for
   example "Configure the local model" or "Handle timeout errors".
4. Fill the outline, adding a short example for every non-obvious step. Keep
   paragraphs short and put conditions before actions.
5. Run every command and snippet you document from a clean checkout. Fix the
   document whenever a command fails or prints something different from what
   the page promises.
6. Read the page from top to bottom as a new user. Cut any sentence that does
   not help the reader finish a task, and move reference detail out of the
   tutorial into a table.

## README structure

A project README should let a new visitor decide, install, and succeed in under
five minutes.

- Start with one or two sentences that say what the project is, who it is for,
  and what problem it solves. Avoid slogans and marketing adjectives.
- Show the shortest working install and run path. Put prerequisites next to the
  command, not in a separate section at the bottom.
- Summarize the main concepts in a short list or table. If a reader cannot
  repeat the mental model after one pass, the summary is too long.
- Document configuration in a table with the key, the default, and the
  observable effect. Mention the config file location and the environment
  variable that overrides it.
- Add copy-paste examples for the most common tasks. Keep each example focused
  on one task and show the expected output when the output is not obvious.
- Link to deeper documents instead of inlining everything. A README is the
  front door, not the whole building.
- End with license information and one clear place to report problems.

## API reference rules

An API reference entry is a contract. Write it so a reader can call the
function correctly without opening the source file.

- Show the signature, then one sentence about what the function does and when
  to call it.
- Document each parameter: name, type, whether it is required, the default, and
  the effect of changing it. Explain accepted units, for example milliseconds
  versus seconds.
- State the return shape for success and for each failure. If the function
  returns null or an empty string on failure, say that explicitly.
- List thrown errors, rejected promises, and error codes with the condition that
  triggers each one.
- Include one complete call with realistic inputs and the expected result. Do
  not use foo and bar when the domain has better names.
- Note side effects: files written, network calls made, state changed, and
  environment variables read. Mention whether calls are safe to repeat.
- Document ordering and concurrency guarantees if callers can observe them.

## Usage guides

A usage guide walks one person through one job from start to finish.

- Name the goal in the title, for example "Route prompts to local skills" or
  "Export a report as CSV".
- List prerequisites up front, including versions and any accounts or files the
  reader must have.
- Break the job into numbered steps. Each step has one action and one visible
  result. Do not combine two decisions in one step.
- Put warnings at the step where they matter, not in a warning box at the top
  of the page. Readers skip warnings that are far from the action.
- Explain how to verify success and how to undo or reset when the operation is
  risky.
- Add a troubleshooting list for the two or three failures readers most often
  hit. Quote the exact error text so search engines and support threads can
  find the page.

## Examples and code blocks

Examples carry more weight than prose. A broken example damages trust more than
a missing section.

- Make every example runnable as written. Include imports, required environment
  variables, and the current file name above the block when the reader needs to
  create a file.
- Use placeholder values that look like real values, such as
  `http://127.0.0.1:11434` or `your-project-name`, and explain how to replace
  them.
- Keep output blocks separate from input blocks. Mark output as text so readers
  do not copy it as a command.
- Show error handling when the task can fail in a common way. A minimal happy
  path is fine for the first example, but the guide must cover the failure
  after it.
- Prefer standard library features that match the project's runtime. Pin
  versions only when the version changes behavior.
- Avoid long blocks with more than about twenty lines. Split the block and
  explain the new part.

## Voice and style

Write the way an experienced teammate talks to another teammate.

- Use active voice and present tense. "The router injects the skill" is better
  than "The skill is injected by the router".
- Address the reader as "you". Refer to the project as "it" or by name.
- Define a term once, then use the same term everywhere. Do not rotate between
  three synonyms for the same concept.
- Put the most important word at the start of the sentence. Keep instructions
  positive when possible: say what to do, not only what to avoid.
- Remove filler such as "simply", "just", "obviously", and "easy". If a step
  were obvious, the reader would not need the guide.
- Keep sentences under about 25 words and paragraphs under about 5 sentences.
  Use a table or a list when three or more items share the same shape.
- Use plain hyphens, commas, or parentheses for asides. Do not use em dashes or
  special punctuation that breaks copy-paste terminal rendering.

## Updating existing documentation

Most documentation work changes a page that already exists.

- Read the whole page first. Identify which sections are still true and which
  describe behavior that has moved or disappeared.
- Compare the page against the current code, tests, and configuration example.
  Check defaults, flag names, paths, and version requirements one by one.
- Change the smallest set of sections that makes the page correct, but do not
  preserve a wrong explanation out of politeness. Delete text that no longer
  applies.
- When a command or flag is renamed, note the change in the changelog or
  migration section and keep the old name searchable in one line.
- Update the table of contents, anchors, and internal links in the same edit.
  A correct paragraph behind a broken link is still a broken page.
- Re-run the documented commands after the edit. If the environment changed too,
  record the new prerequisite.

## Review checklist

Before you send the document, check every item on this list.

- The title states the task or the topic, not a vague label.
- The first paragraph says what the page is for and who it is for.
- Every command runs from a clean checkout with the listed prerequisites.
- Every flag, default, path, and environment variable matches the code.
- The configuration table covers every key in the example configuration file.
- Each example includes a result, expected output, or a way to verify success.
- Error messages and error codes are quoted exactly as the program prints them.
- The page explains where state, cache, and log files live and how to clear them.
- Security and privacy notes say where data goes and what stays on the machine.
- Links resolve, anchors exist, and code fences have a language tag.
- Headings form a logical outline with no skipped levels.
- The text has no em dashes, no placeholder links, and no unfinished notes.
- A reader can finish the main task without opening the source code.
- A reader who already knows the project can find a specific setting quickly.

## Common mistakes

These problems appear in most first drafts.

- Mixing a tutorial and a reference in one long page. Split them so each page
  has one purpose and one reading path.
- Documenting an aspiration instead of the shipped behavior. If a feature is
  planned, mark it as planned or leave it out.
- Hiding prerequisites in the middle of the guide. Readers who hit a missing
  tool halfway through assume the project is broken.
- Showing output from an older version of the tool. Regenerate the output with
  the current release.
- Writing examples with absolute paths that only exist on the author's
  machine. Use placeholders or repository-relative paths.
- Listing every internal function in the README. Keep the public surface small
  and link to deeper reference pages.
- Forgetting the negative case. Say what happens when a value is missing,
  empty, too large, or invalid.
- Using screenshots for text that changes often. Copyable text ages better than
  an image.

## Template: README

```markdown
# Project name

One or two sentences: what it does, who it helps, and why it is different.

## Install

Prerequisite: runtime version and any external service.
Command to install or link the project.

## Quick start

The shortest command that produces a useful result, with expected output.

## How it works

Three to five bullets describing the main concepts and the data flow.

## Configuration

Table with key, default, and effect. Mention file path and env overrides.

## Usage

Two or three focused examples for common tasks.

## Tests

Command to run the test suite and a sentence about what it covers.

## License

License name and a link to the license file.
```

## Template: API page

```markdown
# Function or endpoint name

One sentence about what it does and when to use it.

## Signature

Inputs, outputs, and default values.

## Parameters

Table with name, type, required, default, and description.

## Returns

Shape of the success value and each failure value.

## Errors

Error code or exception, cause, and suggested handling.

## Example

Complete runnable call and the expected result.

## Notes

Side effects, concurrency, rate limits, and version history.
```

## Handoff notes

When you finish a documentation change, leave the next person a clear trail.

- Name the files you changed and the section that carries the main new idea.
- List any command you could not run and why, so the next editor can verify it.
- Mention open questions with the exact place in the code that answers them.
- Do not leave TODO comments in shipped docs. Turn each one into an issue or a
  clear question in the handoff message.
- Keep the tone direct and helpful. The goal is a reader who succeeds on the
  first try and trusts the page for the second task.
