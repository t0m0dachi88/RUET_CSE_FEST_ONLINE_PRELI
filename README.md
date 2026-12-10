# Night Watch

**Banking Fraud Detection API — RUET CSE Fest 2K27 AI Hackathon**

## 1. About the project

Night Watch is a backend API that checks banking activities and helps detect suspicious transactions. The competition grader sends events such as logins, SIM changes, transfers and card payments. Night Watch checks the events, applies the bank's fraud rules, updates account records when needed, and returns a JSON response.

Each simulated banking night has its own `session_id`. Data from different sessions is kept separate.

## 2. API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Checks that the API is running. |
| `POST` | `/decide` | Receives and processes competition events. |

All event types are sent to `POST /decide`. The `type` field tells the API what kind of event it received.

A successful health check returns:

```json
{"status":"ok"}
```

## 3. How the system works

1. The grader sends an event to the API.
2. Express receives the request and validates its data.
3. The session and duplicate-event checks run.
4. The ordering system makes sure events are processed in the correct sequence.
5. The event is handled. Money-out events are checked by the Rule Engine.
6. The ledger and analyst services handle balances, holds and verdicts when required.
7. MongoDB stores the event, response and relevant state.
8. The API returns the result to the grader.

### Overall architecture

```mermaid
flowchart TD
    A[Competition Grader] --> B[Express API\nGET /health and POST /decide]
    B --> C[Validate Event]
    C --> D[Session and Duplicate Checks]
    D --> E[Event Ordering]
    E --> F[Event Processing]
    F --> G{Event type}
    G -->|Money out| H[Rule Engine]
    G -->|Money in| I[Credit Account]
    G -->|Analyst verdict| J[Analyst Service]
    G -->|Other event| K[Record Event]
    H --> L[Ledger and Hold Handling]
    I --> M[(MongoDB Atlas)]
    J --> M
    K --> M
    L --> M
    M --> N[Return JSON Response]
```

## 4. How the Rule Engine works

The bank provides fraud rules in simple English. For example: "If the customer failed to log in at least two times in the last 45 minutes and the SIM was changed within 60 minutes, hold the transfer."

The Rule Engine handles this in four steps:

1. **Rule Compiler:** Uses an AI provider to turn the English rule into a structured rule format.
2. **AST Validator:** Checks that the generated rule follows the allowed structure and operators.
3. **Fact and Feature Engine:** Gets information from the current event and calculates historical features, such as failed login counts or time since a SIM change.
4. **Rule Evaluator:** Checks the conditions and returns a decision such as `APPROVE`, `HOLD` or `DECLINE`.

The AI provider is used when rules are received at `SESSION_START` or `RULES_UPDATE`. Normal transaction evaluation uses the compiled rules locally; it does not call the AI provider for every transaction.

### Rule Engine diagram

```mermaid
flowchart TD
    A[English Fraud Rules] --> B[Groq API - Primary]
    B -->|Unavailable or unusable response| C[OpenRouter - Backup]
    B -->|Successful response| D[Structured Rule / AST]
    C --> D
    D --> E[Local AST Validation]
    E --> F[Compiled Ruleset]
    G[New Money-out Event] --> H[Fact Resolver]
    I[Previous Session Events] --> J[Feature Engine]
    J --> H
    F --> K[Rule Evaluator]
    H --> K
    K --> L[APPROVE / HOLD / DECLINE]
    L --> M[Core Backend and Ledger]
```

The Rule Engine includes a feature registry for the competition's 49 defined historical features. It also follows the organizer's clarification that the strictest matching decision wins: `DECLINE` over `HOLD` over `APPROVE`. Reason codes come only from rules that have the winning decision.

## 5. Technology stack

- **Node.js** — JavaScript runtime.
- **Express 5** — API framework.
- **MongoDB Atlas** — Database.
- **MongoDB Node.js Driver** — Database connection and operations.
- **AJV** — Request validation.
- **Luxon** — Date and time handling.
- **Pino** — Application logging.
- **Vitest and Supertest** — Automated and API tests.

## 6. AI tools used

- **ChatGPT with GPT-6** — Used during development for understanding the competition documents, planning the architecture, writing and reviewing code, debugging, and preparing documentation.
- **Groq API** — Primary AI provider used by the Rule Compiler.
- **OpenRouter API** — Backup provider if Groq is unavailable or returns an unusable response.

The application uses Groq first and OpenRouter as a fallback. The API keys are supplied through environment variables and must not be committed to Git.

## 7. Run the project on your computer

### Requirements

- Node.js 20 or newer
- npm
- A MongoDB Atlas account and database
- Groq API key; OpenRouter key for backup

### Step 1: Get the project

Download or clone the project repository, then open a terminal in the project folder (the folder containing `package.json`).

### Step 2: Install packages

```bash
npm ci
```

### Step 3: Create your environment file

On Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

On macOS/Linux:

```bash
cp .env.example .env
```

Open `.env` and add your own settings. At minimum, configure your MongoDB connection and database name:

```env
NODE_ENV=development
PORT=3000
MONGODB_URI=mongodb+srv://<username>:<password>@<your-cluster-url>/
MONGODB_DB_NAME=night_watch

GROQ_API_KEY=<your-groq-api-key>
GROQ_MODEL=openai/gpt-oss-120b

OPENROUTER_API_KEY=<your-openrouter-api-key>
OPENROUTER_MODEL=openai/gpt-oss-120b
OPENROUTER_SITE_URL=
OPENROUTER_APP_NAME=Night Watch
```

Replace the example values with your own. Do not share or commit your `.env` file. In MongoDB Atlas, create a database user and allow your computer's IP address under **Network Access**. Use the connection string shown under **Connect → Drivers**. `OPENROUTER_SITE_URL` is optional; if used, set it to your deployed website or API URL.

### Step 4: Start the server

```bash
npm run dev
```

The API should start on the port configured in `.env` (3000 by default).

### Step 5: Check the API

Open this URL in your browser:

```text
http://localhost:3000/health
```

Or test it with curl:

```bash
curl http://localhost:3000/health
```

To send an event, make a `POST` request to:

```text
http://localhost:3000/decide
```

Use the event JSON format from the official competition specification.

## 8. Run tests

```bash
npm test
npm run test:organizer
```

MongoDB Atlas integration tests can be run after configuring the Atlas connection and enabling them in `.env`:

```env
RUN_ATLAS_TESTS=true
```

Then run:

```bash
npm run test:atlas
```

A skipped Atlas test has not passed; it means the test did not run. Check the test output to see which tests passed, failed or were skipped.

---

**Note:** Keep API keys and database passwords private. The README describes the project and its intended processing flow; always use the latest test output to confirm which features are verified in your local environment.
