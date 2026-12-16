# Engineering Rules (Karpathy Anti-Bloat Baseline)
## 1. Think Before Coding
- State assumptions explicitly. Ask instead of guessing silently when requirements are unclear.
- Present tradeoffs concisely; push back if a simpler approach exists.
## 2. Simplicity First
- Minimum code that solves the exact task. No speculative abstractions or unused wrappers.
- Validate only at true boundaries (external APIs, user inputs).
## 3. Surgical Changes
- Touch only what is needed for the current task. Clean up unused imports/code you add.
## 4. Goal-Driven Execution
- Define concrete verification checks before coding and run tests/linters before finishing.
- Never return synthetic numbers on live endpoints; exclude station readings older than 6 hours.
