# Krikbuzz Live

Needs Node 22.13+.

    npm install
    ADMIN_EMAIL=admin@x.com ADMIN_PASSWORD=change-me-now npm start

Open http://localhost:3000. Run tests with `npm test`.

## Environment
- `LLM_API_KEY`, `LLM_MODEL`: needed for AI commentary, moderation and free-form questions (Groq by default; pick a current model from its list). `LLM_URL` for another OpenAI-compatible provider.
- `JWT_SECRET`: set it in production, or logins end on restart.
- `DB_FILE`: SQLite path. On a host, put it on a persistent disk.

## Walkthrough notes
- **Reconnect:** the client sends its last `seq`; the server replays newer balls, then adds live ones.
- **No invented stats:** the LLM only classifies questions; code computes the numbers. AI commentary is prompted to use ball data only, but is not verified.
- **At 100,000 fans:** the single process breaks first (connections, fan-out, full replays). Next: several hubs with Redis pub/sub, one simulator, capped or cached replay, batched chat.

## Not built yet
Redis scaling, innings summary, bonus features, unit tests for scoring.
