# Contributing

Thanks for helping! Bug reports, fixes and new tools are all welcome.

## How changes get in

`main` is protected: every change, including the maintainer's, goes through a pull request.

1. **Find or open an issue (recommended).** Look for [`good first issue`](https://github.com/Rudrasamadhiya/expo-mcp-bridge/labels/good%20first%20issue) and [`help wanted`](https://github.com/Rudrasamadhiya/expo-mcp-bridge/labels/help%20wanted). Comment that you're taking it so nobody duplicates work. Small fixes (typos, docs) can skip the issue.
2. **Fork and branch.** Name the branch after the change, e.g. `fix/tap-offset` or `feat/new-tool`.
3. **Open a pull request** against `main`. The template asks for a linked issue (`Closes #123`); it's optional but helps track progress.
4. **CI must pass** on Linux, macOS and Windows, and review comments must be resolved.
5. **Squash merge.** The maintainer merges; your commits become one commit with you as the author.

Dependency updates come from Dependabot and follow the same rules.

## Setup

```bash
git clone https://github.com/Rudrasamadhiya/expo-mcp-bridge
cd expo-mcp-bridge
npm install
npm test
```

The tests render the real `<AgentBridge />` in Node with a fake `react-native` (`test/fake-rn.cjs`), start the real MCP server over stdio, and drive it with an MCP client. You don't need a phone to run them.

## Layout

| Path | What |
|---|---|
| `client/` | Runs inside the app. Plain CommonJS, no build step, so Metro and Node can both load it. |
| `client/tree.js` | Walks the React fiber tree → compact snapshot, and resolves refs back to live elements |
| `client/capture.js` | Console, error and network capture |
| `server/` | Runs on the developer's computer: the MCP server (`mcp.mjs`), WebSocket hub (`hub.mjs`), adb helper, CLI |
| `skill/SKILL.md` | Agent instructions copied into projects by `init` |

## Trying a change in a real app

```bash
npm pack
cd ../your-expo-app
npm i --no-save ../expo-mcp-bridge/expo-mcp-bridge-<version>.tgz
npx expo start --clear     # --clear is needed after reinstalling, or Metro can't find the package
```

## Guidelines

- Keep tool output short. Every token we return is paid for by the agent.
- Add a test in `test/e2e.test.mjs` for any new behaviour.
- The client must never crash the host app. Wrap anything that touches React internals in try/catch.

## Releasing

1. Bump `version` in `package.json`. Client and server both read it from there.
2. Add an entry to `CHANGELOG.md`.
3. Open a PR with those changes; after it merges, `npm publish` and create a GitHub release `v<version>`.
