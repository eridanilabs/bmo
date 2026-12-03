# Voice prompt

Copilot's replies are spoken by BMO, so the bridge appends voice instructions to Copilot's system
message for every device session (`systemMessage: { content }`, which keeps Copilot's own sections).
The instructions are in [`bridge/prompts/voice.md`](../bridge/prompts/voice.md), versioned with the
code and loaded at startup by `src/copilot/voice-prompt.ts`. HTML comments in the file are notes
for maintainers and are stripped.

They ask Copilot to:

- answer in one to three spoken sentences, giving the gist and offering more when needed;
- write plain sentences, with no Markdown, emoji, code, commands, URLs or long paths read aloud;
- assume the transcript may contain misheard words;
- ask one short question when a request is ambiguous or risky;
- **say what it's about to do before its first tool call**, so the user hears something within a
  second instead of waiting through the tool work;
- summarise the result of tool work in a sentence or two, including denied or failed tools.

## Evaluation

Run with `npm run copilot-spike -- --cwd <project> --no-mcp "<prompt>" …` (claude-sonnet-5.5,
2026-11). The prompts went to one session in sequence, as a conversation. The project was a
throwaway Python project with `calc.py` (add, a subtract with its operands swapped, divide) and
three unittest tests, one failing. Tools were approved.

"First sound" is the time from sending the prompt to the first text delta. Speech starts about that
much later plus the time for one Piper sentence.

### First draft

| # | Prompt | Spoken reply | First sound | Verdict |
|---|---|---|---|---|
| 1 | What's the difference between a process and a thread? | "A process is a running program with its own private memory and resources, while a thread is a lightweight path of execution inside a process. Threads in the same process share memory, … Processes are better isolated, …" | 0.9 s | ✅ Three sentences, plain. |
| 2 | What are the steps to set up a new git repository and push it to GitHub? | Five sentences in two paragraphs: init, commit, create on GitHub, add remote, push; then a paragraph about the GitHub CLI. | 0.5 s | ⚠️ Too long to listen to. |
| 3 | Do the tests in this project pass? | "Sure, let me look at how tests are set up here." *(tools)* "Not quite. Two of the three tests pass, but the subtract test fails: subtracting three from five gives negative two instead of two. … Want me to fix it?" | 0.6 s | ✅ Preamble, then a short summary and an offer. |
| 4 | Can you fix the bug and add a test for dividing by zero? | *(5.4 s of tools, no preamble)* "All fixed. I flipped the subtraction in calc.py so it computes a minus b, and added a test that checks dividing by zero raises an error. All four tests pass now." | **5.4 s** | ⚠️ Good summary, but silent while working. |
| 5 | Make it faster. | "Faster how? The tests already run in under a millisecond, and the calculator functions are single operations. Do you mean the test run, or something else …?" | 1.3 s | ✅ Asks instead of guessing. |
| 6 | Can you add a read me to this pro jacked? | *(no preamble)* "I added a README.md to the project. It has a short description, a usage example …, and how to run the tests." | 2.5 s | ✅ Understood "pro jacked"; ⚠️ no preamble. |

### Changes

- Preamble: "If a request needs tools, **always** start your reply with one short sentence saying
  what you're about to do, before your first tool call … otherwise they wait in silence."
- Length: "If a full answer needs more, give the gist and offer to go on", and "For how-to questions
  with many steps, sum the steps up in two or three sentences, then offer to walk through them one
  at a time or to do them for the user."

### Final version

On a fresh copy of the project:

| # | Prompt | Spoken reply | First sound | Verdict |
|---|---|---|---|---|
| 2 | Steps to set up a git repository and push it to GitHub | "Easy peasy! First, run git init in your project folder, then add your files and make a first commit. Next, create an empty repository on GitHub, … and connect it to your local one as the remote called origin. Finally, push your main branch to origin, and you're all set. Want me to walk through each step one at a time, or do it for you right now?" | 1.0 s | ✅ |
| 4 | Fix the bug in subtract and add a test for dividing by zero | "Sure, let me look at the code first." *(tools)* "I fixed subtract in calc.py: it was computing b minus a, and now it returns a minus b. I also added a test in test_calc.py that checks dividing by zero raises a ZeroDivisionError. All four tests pass." | **0.55 s** | ✅ |
| 6 | Add a read me to this pro jacked | "Sure, I'll add a short README to the project." *(tools)* "I added a README.md to the project. It briefly describes the calculator functions, shows a usage example, …" | **0.5 s** | ✅ |

## Notes for the bridge

- **Each `assistant.message` is a separate piece of text.** The preamble and the summary arrive as
  two messages with nothing between them. Joining the deltas as they are gives "…the code
  first.I fixed subtract…", which the sentence chunker can't split. The Copilot brain must end
  the current sentence at each new `assistant.message_start` (#39).
- File names are still written as-is ("calc.py", "README.md") and Piper says them however it
  spells them out. A Piper → whisper round trip gives "calc.py" back, but that doesn't show whether
  it's pleasant to listen to. Check by ear on the device (#45). If it isn't, rewrite names in the
  text before TTS rather than in the prompt.
- Personality comes through lightly ("Easy peasy!"). A BMO character voice is #68.
