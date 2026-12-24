# Paseo Swarm

A [Paseo](https://paseo.sh) plugin that turns any session into the coordinator of a team of agents. The coordinator splits a task and starts workers as ordinary Paseo sessions, and the team works in parallel while talking on a shared board. You watch and steer from a panel next to the chat.

![Overview](assets/overview.png)

What it does, how it works, and what data it touches: see [OVERVIEW.md](OVERVIEW.md) ([中文](OVERVIEW.zh-CN.md)).

## Install

From the Paseo plugin gallery once it is listed, or from this repository:

```sh
paseo plugin add git:JerryLiu369/paseo-swarm
```

Requires Paseo 0.22.3 or later.

## Use

In any session's chat, or in a new session before its first message:

```
/paseo-swarm add CSV export to the reports page, with docs and a review
```

Open the board from the swarm button in the session header, the composer pill, or **Open Swarm Board** in the Command Center.

| Board | Graph | Members |
| --- | --- | --- |
| ![Board](assets/board.png) | ![Graph](assets/graph.png) | ![Members](assets/members.png) |

## Develop

```sh
npm install
npm run typecheck
npm test
paseo plugin add "$PWD"            # load your checkout
paseo plugin reload paseo-swarm    # after editing
```

Paseo compiles the TypeScript itself; there is no build step.

| Path | What it holds |
| --- | --- |
| `index.server.ts`, `server/` | Swarm runtime, agent tools, board watcher, stall checks |
| `index.client.tsx`, `client/` | `/paseo-swarm`, the swarm panel, settings |
| `shared/` | RPC contracts and settings shared by both sides |
| `tests/` | Unit tests (`node:test` via `tsx`) |

## Credits

The swarm panel started from [wadwings/paseo-antigravity-swarm](https://github.com/wadwings/paseo-antigravity-swarm) (MIT, notice in [LICENSES/](LICENSES/)). The coordination protocol follows the swarm design of Antigravity CLI.

## License

[MIT](LICENSE)
