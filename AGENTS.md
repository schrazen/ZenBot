# Project: zen (ZenBot)

ZenBot — cloud-powered personal AI Discord assistant with persistent memory and multi-provider LLM support (Groq, Gemini). Node.js (CommonJS), discord.js ^14.26.4, dotenv, pdf-parse.

## Paths
- Filesystem root: `D:\xamp awawawa\htdocs\zen`
- Discord bot — no web URL and not XAMPP-served
- Entry: `index.js` (`npm start` → `node index.js`); bot logic in `src\bot.js`
- Source: `src\{handlers, services, utils}`
- Runtime data: `data\` (persistent memory/state — treat as runtime data, don't hand-edit unless asked)
- Deploy: `deploy\`; scripts: `scripts\`
- Legacy/scratch: `legacy\`, `scratch\` — do not treat as active code unless the task targets them

## Rules
- Only edit files inside this project folder.
- Never read, print, or edit `.env` or any credential file; never paste Discord bot tokens or LLM API keys into logs or replies.
- Do not hand-edit `node_modules\` or `.venv\`.
- Avoid running the live bot (`npm start`) unless the user wants a live Discord connection; prefer offline syntax checks first.

## Verify
- `node --check <changed-file>` for syntax; check `package.json` for test/lint scripts and report actual output.
