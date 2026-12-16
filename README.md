# NexiPi

<p align="center">
  <img src="LOGO/NexiPi%203D%20Logo%20on%20Black.png" alt="NexiPi 3D Logo" width="600">
</p>

<p align="center">
  <strong>An extensible, modular AI coding agent for Visual Studio Code</strong>
</p>

<p align="center">
  <a href="#-features"><strong>Features</strong></a> •
  <a href="#-architecture"><strong>Architecture</strong></a> •
  <a href="#-quick-start"><strong>Quick Start</strong></a> •
  <a href="#-packages"><strong>Packages</strong></a> •
  <a href="#-development"><strong>Development</strong></a> •
  <a href="#-configuration"><strong>Configuration</strong></a> •
  <a href="#-contributing"><strong>Contributing</strong></a> •
  <a href="#-contributor-rewards"><strong>Contributor Rewards</strong></a> •
  <a href="#-contributors"><strong>Contributors</strong></a> •
  <a href="#-license"><strong>License</strong></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-5.3-blue?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18.0.0-green?logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/pnpm-%3E%3D8.10.0-orange?logo=pnpm&logoColor=white" alt="pnpm">
  <img src="https://img.shields.io/badge/VS%20Code-%5E1.85.0-purple?logo=visual-studio-code&logoColor=white" alt="VS Code">
  <img src="https://img.shields.io/badge/Turbo-1.11-red?logo=turborepo&logoColor=white" alt="Turbo">
  <img src="https://img.shields.io/badge/License-Apache%202.0-blue?logo=apache" alt="License">
  <img src="https://img.shields.io/github/contributors/your-org/nexipi?logo=github" alt="Contributors">
  <img src="https://img.shields.io/github/last-commit/your-org/nexipi?logo=github" alt="Last Commit">
</p>

<p align="center">
  <strong>v0.0.1</strong> • Early access — breaking changes may occur
</p>

---

## ✨ Features

| Feature                        | Description                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------- |
| 🤖 **AI-Powered Coding**       | Intelligent code generation, refactoring, and analysis using LLMs            |
| 🔌 **Extensible Architecture** | Plugin-based design with clean separation of concerns                        |
| 📦 **Monorepo Structure**      | Managed with Turborepo for fast, incremental builds                          |
| 🎯 **TypeScript-First**        | Strict typing across all packages with Zod validation                        |
| 🧪 **Comprehensive Testing**   | Unit, integration, and E2E tests with Vitest                                 |
| 🔧 **VS Code Native**          | Deep integration with VS Code APIs and UI                                    |
| 💾 **Persistence Layer**       | SQLite-backed conversation and state management                              |
| 🎨 **React UI**                | Modern, accessible webview-based interface                                   |
| ⚡ **Streaming Support**       | Real-time token streaming for responsive UX                                  |
| 🛡️ **Secure by Default**       | Credential management and input sanitization                                 |
| 🔐 **Trusted Editing**         | Propose/apply edits with user approval workflow and authorization boundaries |
| 🖥️ **Terminal Execution**      | Run terminal commands through a trusted approval workflow                    |

---

## 🏗 Architecture

```
nexipi/
├── 📱 apps/
│   └── vscode-extension/          # VS Code extension host & entry point
├── 📦 packages/
│   ├── core/                      # Core agent runtime, LLM orchestration, tool execution engine
│   ├── shared/                    # Shared TypeScript types, utilities, constants, streaming helpers
│   ├── models/                    # Chat models, credentials, model registry, streaming, tool execution
│   ├── persistence/               # SQLite persistence, repositories, conversation storage
│   ├── workspace/                 # Workspace discovery, analysis, editing, ranking, tools
│   └── ui/                        # React-based webview UI components & hooks
└── ⚙️  Root config (turbo, eslint, prettier, typescript)
```

### Dependency Graph

```mermaid
graph TD
    A[vscode-extension] --> B[@nexipi/core]
    A --> C[@nexipi/models]
    A --> D[@nexipi/persistence]
    A --> E[@nexipi/shared]
    A --> F[@nexipi/ui]
    A --> G[@nexipi/workspace]

    B --> E
    C --> B
    C --> D
    C --> E
    D --> E
    G --> B
    G --> E
    F --> E
```

### Package Detail

**`packages/core`** — `src/` contains `engine.ts` (agent execution engine), `tasks.ts` (task queue & concurrency), `events.ts` (event emitter system), `config.ts` (configuration management), `sanitize.ts` (input sanitization), `logger.ts` (structured logging), `errors.ts` (error classes), `version.ts` (version info). Tests colocated as `*.test.ts`.

**`packages/shared`** — `src/` contains `types.ts` (core type definitions), `constants.ts` (application constants), `streaming.ts` (streaming utilities), `chat.ts` (chat-related types).

**`packages/models`** — `src/` contains `registry.ts` (model provider registry), `chat.ts` (chat completion logic), `credentials.ts` (credential management), `persistence-adapter.ts`, `streaming.ts` (streaming implementation), `errors.ts`, `types.ts`. Exposes a `tools` subpath with `executor.ts`, `registry.ts`, `schemas.ts`, `service.ts`, `types.ts`, `execution/`.

**`packages/persistence`** — `src/` contains `PersistenceService.ts`, `PersistenceServiceWrapper.ts`, `repositories.ts`, `port.ts` (port interface), plus repository implementations for conversations, messages, proposals, approvals, and integrity checks. Tests and an integration test colocated.

**`packages/workspace`** — `src/` contains:

- `analysis/` — project analyzer, manifest registry, monorepo detector, monorepo package expander
- `discovery/` — workspace discovery, workspace provider, file discovery, file metadata
- `editing/` — approval lifecycle, contracts, diff, writable file system, trusted approval service
- `events/` — workspace events
- `ignore/` — ignore engine
- `orchestration/` — workspace scan orchestrator
- `ranking/` — context budget, context selector, relevance ranker, relevance signals, task classifier
- `tools/` — searcher, reader, lister, path security, syntax-aware finder, lexical finder, regex engine, schemas, contracts, adapters
- `index.ts`, `types.ts`

**`packages/ui`** — `src/` contains `main.tsx`, `App.tsx`, components (`ApprovalPanel`, `ChatArea`, `Composer`, `Header`, `StatusIndicator`, `WelcomeScreen`), `hooks/` (`useChat`), `styles/`, `types/`.

**`apps/vscode-extension`** — `src/` contains `extension.ts` (extension entry point, tool registration, workspace adapter management), `logger.ts`, `test-setup.ts`, `test-utils/`, `tools/` (terminal, editing), `workspace/` (workspace manager, VS Code providers). `resources/nexipi-icon.svg`, `scripts/copy-wasm.mjs`.

---

## 🚀 Quick Start

### Prerequisites

| Tool        | Version  | Install                                                 |
| ----------- | -------- | ------------------------------------------------------- |
| **Node.js** | ≥ 18.0.0 | [nodejs.org](https://nodejs.org/)                       |
| **pnpm**    | ≥ 8.10.0 | `npm install -g pnpm`                                   |
| **Git**     | Latest   | [git-scm.com](https://git-scm.com/)                     |
| **VS Code** | ≥ 1.85.0 | [code.visualstudio.com](https://code.visualstudio.com/) |

### Installation

```bash
# Clone the repository
git clone https://github.com/your-org/nexipi.git
cd nexipi

# Install all dependencies
pnpm install

# Install git hooks (husky)
pnpm prepare

# Build all packages
pnpm build

# Launch VS Code with the extension
code .
# Press F5 to start debugging the extension
```

---

## 📦 Packages

### Core Packages

| Package                                           | Version | Description                                                              | Key Features                                                                            |
| ------------------------------------------------- | ------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| **[@nexipi/core](./packages/core)**               | `0.0.1` | Core agent runtime, LLM orchestration, tool execution engine             | Task queue, concurrency control, event system, sanitization                             |
| **[@nexipi/shared](./packages/shared)**           | `0.0.1` | Shared TypeScript types, utilities, constants, streaming helpers         | Zod schemas, type guards, streaming utilities, chat types                               |
| **[@nexipi/models](./packages/models)**           | `0.0.1` | Model registry, chat completions, credentials management, tool execution | Multi-provider support, streaming, persistence integration, tool executor               |
| **[@nexipi/persistence](./packages/persistence)** | `0.0.1` | SQLite-backed persistence layer with repository pattern                  | Conversations, messages, proposals, approvals, integrity checks, migrations             |
| **[@nexipi/workspace](./packages/workspace)**     | `0.0.1` | Workspace discovery, analysis, editing, ranking, tools                   | Manifest registry, project analyzer, monorepo detection, ignore engine, trusted editing |
| **[@nexipi/ui](./packages/ui)**                   | `0.0.1` | React-based webview UI components and hooks                              | Composer, chat area, status indicator, welcome screen, approval panel                   |

### Applications

| App                                             | Version | Description                                                   |
| ----------------------------------------------- | ------- | ------------------------------------------------------------- |
| **[vscode-extension](./apps/vscode-extension)** | `0.0.1` | VS Code extension entry point, commands, views, configuration |

---

## 🛠 Development

### Available Scripts

```bash
# ─────────────────────────────────────────────
# Development
# ─────────────────────────────────────────────
pnpm dev              # Run all packages in watch mode
pnpm dev --filter=@nexipi/core    # Watch single package

# ─────────────────────────────────────────────
# Building
# ─────────────────────────────────────────────
pnpm build            # Build all packages (respects dependencies)
pnpm build --filter=@nexipi/core  # Build single package

# ─────────────────────────────────────────────
# Testing
# ─────────────────────────────────────────────
pnpm test             # Run all tests
pnpm test --filter=@nexipi/core   # Test single package
pnpm test:watch       # Watch mode for tests

# ─────────────────────────────────────────────
# Code Quality
# ─────────────────────────────────────────────
pnpm typecheck        # TypeScript type checking across all packages
pnpm lint             # ESLint across all packages
pnpm format           # Prettier formatting
pnpm format:check     # Check formatting without writing

# ─────────────────────────────────────────────
# VS Code Extension
# ─────────────────────────────────────────────
cd apps/vscode-extension
pnpm run package      # Create .vsix package
pnpm run vscode:prepublish  # Pre-publish build
```

### Turbo Commands

```bash
# Run task across all packages with dependency graph
turbo run build
turbo run test
turbo run lint

# Run only changed packages since main
turbo run build --filter=...[origin/main]

# Show dependency graph
turbo run build --dry-run
```

---

## ⚙️ Configuration

### VS Code Settings

Configure NexiPi through VS Code settings (`settings.json`):

```json
{
  "nexipi.enabled": true,
  "nexipi.logLevel": "info"
}
```

| Setting           | Type                                     | Default  | Description                  |
| ----------------- | ---------------------------------------- | -------- | ---------------------------- |
| `nexipi.enabled`  | `boolean`                                | `true`   | Enable/disable the extension |
| `nexipi.logLevel` | `"debug" \| "info" \| "warn" \| "error"` | `"info"` | Output channel verbosity     |

### Environment Variables

Create a `.env` file at the root:

```env
# LLM Provider API Keys (choose one or more)
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
GOOGLE_AI_API_KEY=...

# Optional: Custom model endpoints
OPENAI_BASE_URL=https://api.openai.com/v1
ANTHROPIC_BASE_URL=https://api.anthropic.com
```

### Extension Commands

| Command                  | Title                    | Keybinding |
| ------------------------ | ------------------------ | ---------- |
| `nexipi.start`           | NexiPi: Start            | —          |
| `nexipi.showOutput`      | NexiPi: Show Output      | —          |
| `nexipi.showInformation` | NexiPi: Show Information | —          |
| `nexipi.focusSidebar`    | NexiPi: Focus Sidebar    | —          |

Access via Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`).

---

## 🧪 Testing Strategy

Tests are colocated with source in each package (`packages/*/src/**/*.test.ts` and `packages/ui/src/**/*.test.tsx`), and E2E extension tests live in `apps/vscode-extension/src/extension.test.ts`. There is no separate root `tests/` directory.

```
├── Unit Tests           # Vitest, per-package (*.test.ts / *.test.tsx)
├── Integration Tests    # Cross-package (*.integration.test.ts)
├── E2E Tests            # VS Code extension (apps/vscode-extension/src/extension.test.ts)
└── Type Tests           # TypeScript compiler API (tsc --noEmit)
```

Run specific test suites:

```bash
# Core engine tests
pnpm --filter=@nexipi/core test

# Persistence integration tests
pnpm --filter=@nexipi/persistence test -- --reporter=verbose

# UI component tests
pnpm --filter=@nexipi/ui test

# Extension E2E tests
pnpm --filter=nexipi test
```

---

## 🔧 Troubleshooting

| Issue                    | Solution                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Extension not activating | Ensure VS Code ≥ 1.85.0, run `pnpm build`, then press F5 to start debugging                                      |
| API key not recognized   | Verify `.env` exists at the repo root with a valid `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GOOGLE_AI_API_KEY` |
| Build failures           | Run `pnpm install` then `pnpm build`. Clean `node_modules` and retry if needed                                   |
| Streaming not working    | Confirm your LLM provider supports streaming and check network connectivity                                      |
| TypeScript errors        | Run `pnpm typecheck` and ensure strict mode is enabled in `tsconfig.json`                                        |
| Tests failing            | Run `pnpm test` and inspect package-specific test output                                                         |

---

## ❓ FAQ

### Which LLM providers are supported?

OpenAI, Anthropic, and Google AI via API keys in `.env`. Custom endpoints can be set with `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL`.

### How does persistence work?

Conversations and state are stored in a SQLite-backed persistence layer under `packages/persistence`.

### Can I use local models?

Not out of the box. Point `OPENAI_BASE_URL` at a local inference server (e.g., Ollama, LM Studio) that exposes an OpenAI-compatible API.

### How do I contribute?

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, branch naming, and pull request guidelines.

### Where are releases tracked?

See [CHANGELOG.md](CHANGELOG.md) for version history and release notes.

---

## 📁 Project Structure Details

<details>
<summary><strong>Click to expand full directory tree</strong></summary>

```
nexipi/
├── .github/                    # GitHub workflows, issue templates
├── .vscode/                    # VS Code workspace settings
├── apps/
│   └── vscode-extension/
│       ├── src/
│       │   ├── extension.ts    # Extension entry point
│       │   ├── logger.ts
│       │   ├── test-setup.ts   # Test configuration
│       │   ├── test-utils/
│       │   ├── tools/          # Terminal & editing tool integrations
│       │   └── workspace/      # VS Code workspace providers
│       ├── resources/
│       │   └── nexipi-icon.svg # Extension icon
│       ├── scripts/
│       │   └── copy-wasm.mjs   # WASM binary copy script
│       └── package.json
├── packages/
│   ├── core/
│   │   ├── src/
│   │   │   ├── engine.ts       # Agent execution engine
│   │   │   ├── tasks.ts        # Task queue & concurrency
│   │   │   ├── events.ts       # Event emitter system
│   │   │   ├── config.ts       # Configuration management
│   │   │   ├── sanitize.ts     # Input sanitization
│   │   │   ├── logger.ts       # Structured logging
│   │   │   ├── errors.ts       # Error classes
│   │   │   └── version.ts      # Version info
│   │   └── package.json
│   ├── shared/
│   │   ├── src/
│   │   │   ├── types.ts        # Core type definitions
│   │   │   ├── constants.ts    # Application constants
│   │   │   ├── streaming.ts    # Streaming utilities
│   │   │   └── chat.ts         # Chat-related types
│   │   └── package.json
│   ├── models/
│   │   ├── src/
│   │   │   ├── registry.ts     # Model provider registry
│   │   │   ├── chat.ts         # Chat completion logic
│   │   │   ├── credentials.ts  # Credential management
│   │   │   ├── persistence-adapter.ts
│   │   │   ├── streaming.ts    # Streaming implementation
│   │   │   ├── errors.ts       # Model-specific errors
│   │   │   └── types.ts
│   │   ├── src/tools/          # Tool executor, registry, schemas, service
│   │   └── package.json
│   ├── persistence/
│   │   ├── src/
│   │   │   ├── PersistenceService.ts
│   │   │   ├── repositories.ts # Repository implementations
│   │   │   ├── port.ts         # Port interface
│   │   │   └── PersistenceServiceWrapper.ts
│   │   └── package.json
│   ├── workspace/
│   │   ├── src/
│   │   │   ├── analysis/       # Project analysis, manifest registry, monorepo detection
│   │   │   ├── discovery/      # Workspace discovery & provider
│   │   │   ├── editing/        # Approval lifecycle, diff, writable file system
│   │   │   ├── events/         # Workspace events
│   │   │   ├── ignore/         # Ignore engine
│   │   │   ├── orchestration/  # Workspace scan orchestrator
│   │   │   ├── ranking/        # Context budget, relevance ranker, task classifier
│   │   │   ├── tools/          # Searcher, reader, lister, path security, syntax-aware finder
│   │   │   ├── index.ts
│   │   │   └── types.ts
│   │   └── package.json
│   └── ui/
│       ├── src/
│       │   ├── App.tsx
│       │   ├── components/
│       │   │   ├── ApprovalPanel.tsx
│       │   │   ├── ChatArea.tsx
│       │   │   ├── Composer.tsx
│       │   │   ├── Header.tsx
│       │   │   ├── StatusIndicator.tsx
│       │   │   └── WelcomeScreen.tsx
│       │   ├── hooks/
│       │   │   └── useChat.ts
│       │   ├── styles/
│       │   │   └── main.css
│       │   ├── types/
│       │   └── main.tsx
│       ├── index.html
│       └── package.json
├── turbo.json                  # Turborepo pipeline config
├── pnpm-workspace.yaml         # PNPM workspace config
├── tsconfig.json               # Root TypeScript config
├── .eslintrc.js                # ESLint config
├── .prettierrc                 # Prettier config
├── CONTRIBUTING.md             # Contribution guidelines
├── CHANGELOG.md                # Release history and version notes
├── CONTRIBUTORS.md             # Detailed contributor impact log
├── README.md                   # This file
└── LICENSE                     # Apache License 2.0
```

</details>

---

## 🤝 Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details.

### Quick Contribution Checklist

- [ ] Fork the repository
- [ ] Create a feature branch: `git checkout -b feature/amazing-feature`
- [ ] Install dependencies: `pnpm install`
- [ ] Make your changes with tests
- [ ] Run quality checks: `pnpm build && pnpm test && pnpm typecheck && pnpm lint`
- [ ] Format code: `pnpm format`
- [ ] Commit with conventional commits: `git commit -m "feat: add amazing feature"`
- [ ] Push and open a Pull Request
- [ ] Look for issues labeled `good first issue` or `help wanted` for starter tasks

### Branch Naming Convention

| Prefix      | Purpose               |
| ----------- | --------------------- |
| `feature/`  | New features          |
| `fix/`      | Bug fixes             |
| `docs/`     | Documentation updates |
| `refactor/` | Code refactoring      |
| `test/`     | Test additions        |
| `chore/`    | Maintenance tasks     |

---

## 💰 Contributor Rewards

We believe in recognizing and rewarding valuable contributions. **When NexiPi achieves commercial success**, contributors will be compensated based on their impact:

| Contribution Type     | Reward Criteria                                            |
| --------------------- | ---------------------------------------------------------- |
| 🎯 **Core Features**  | Major feature implementation, architecture decisions       |
| 🐛 **Bug Fixes**      | Critical fixes, security patches, performance improvements |
| 📚 **Documentation**  | Comprehensive guides, API docs, tutorials                  |
| 🧪 **Testing**        | Test coverage improvements, E2E test suites                |
| 🎨 **UI/UX**          | Design improvements, accessibility, user experience        |
| 🔧 **Infrastructure** | CI/CD, build optimization, developer tooling               |
| 🤝 **Community**      | Code reviews, issue triage, mentoring, advocacy            |

### How It Works

1. **Track Contributions** — All PRs, issues, reviews, and discussions are logged
2. **Impact Scoring** — Contributions weighted by complexity, impact, and maintenance burden
3. **Revenue Sharing** — Upon commercialization (SaaS, enterprise licenses, marketplace), a contributor pool is distributed proportionally
4. **Transparency** — Quarterly reports on project health, revenue, and distribution

> **Note**: This is a statement of intent. Specific terms, percentages, and legal structure will be formalized via a Contributor License Agreement (CLA) and token/equity framework before monetization. Early contributors will be prioritized.

### Early Contributors

| Contributor     | Focus | Impact                                 |
| --------------- | ----- | -------------------------------------- |
| _Be the first!_ | —     | Open an issue or PR to get listed here |

> This table is manually curated for high-impact early contributors. The full list is below.

---

## 👥 Contributors

We recognize all contributions — code, docs, design, testing, ideas, and more.

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->
<table>
  <tbody>
    <tr>
      <td align="center"><a href="https://github.com/your-org/nexipi/graphs/contributors"><img src="https://contrib.rocks/image?repo=your-org/nexipi" width="100px;" alt="Contributors"/><br /><sub><b>All Contributors</b></sub></a></td>
    </tr>
  </tbody>
</table>
<!-- markdownlint-restore -->
<!-- prettier-ignore-end -->
<!-- ALL-CONTRIBUTORS-LIST:END -->

This project follows the [all-contributors](https://allcontributors.org) specification. Contributions of any kind are welcome.

See [CONTRIBUTORS.md](CONTRIBUTORS.md) for the detailed impact log used for reward tracking.

---

## 📄 License

This project is licensed under the [Apache License 2.0](LICENSE) — see [LICENSE](LICENSE) for details.

---

## 🙏 Acknowledgments

- Built with [Turborepo](https://turbo.build/) for monorepo management
- Powered by [TypeScript](https://www.typescriptlang.org/) and [Zod](https://zod.dev/)
- UI built with [React](https://react.dev/) and [Vite](https://vitejs.dev/)
- Testing with [Vitest](https://vitest.dev/) and [Testing Library](https://testing-library.com/)
- VS Code Extension API by [Microsoft](https://code.visualstudio.com/api)

---

<p align="center">
  Made with ❤️ by the NexiPi Team
</p>

<p align="center">
  <a href="https://github.com/your-org/nexipi/stargazers">⭐ Star us on GitHub</a> •
  <a href="https://github.com/your-org/nexipi/issues">🐛 Report Bug</a> •
  <a href="https://github.com/your-org/nexipi/discussions">💬 Discussions</a>
</p>
