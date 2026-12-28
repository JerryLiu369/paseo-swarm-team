# Paseo Swarm Team

A [Paseo](https://paseo.sh) plugin that turns any session into the coordinator of a team of agents. The coordinator splits a task and starts workers as ordinary Paseo sessions, and the team works in parallel while talking on a shared board. You watch and steer from a panel next to the chat.

![Overview](assets/overview.png)

What it does, how it works, and what data it touches: see [OVERVIEW.md](OVERVIEW.md) ([中文](OVERVIEW.zh-CN.md)).

## Install

Search for **Paseo Swarm Team** in the Paseo plugin gallery, or install from this repository:

```sh
paseo plugin add git:JerryLiu369/paseo-swarm-team
```

Requires Paseo 0.22.3 or later.

The plugin ID is `paseo-swarm-team` since 0.2.0; 0.1.0 used `paseo-swarm`, which another plugin ([maci0/paseo-swarm](https://github.com/maci0/paseo-swarm)) already uses. If you ran 0.1.0, remove it before installing, and move `~/.paseo/plugin-data/paseo-swarm/` to `~/.paseo/plugin-data/paseo-swarm-team/` to keep its boards.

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
paseo plugin disable paseo-swarm-team  # only if the gallery copy is enabled
paseo plugin add "$PWD" --id paseo-swarm-team-dev
paseo plugin reload paseo-swarm-team-dev  # after editing
```

The checkout and gallery copy share board files and register the same commands. Stop active swarms before switching and enable only one copy at a time. To return to the gallery copy, run `paseo plugin disable paseo-swarm-team-dev` followed by `paseo plugin enable paseo-swarm-team`. Each installation keeps its own panel settings.

Paseo compiles the TypeScript itself. There is no build step. Installs do not get `node_modules`, so plugin code may import only what Paseo provides, types included. `tests/install.test.ts` checks this.

| Path | What it holds |
| --- | --- |
| `index.server.ts`, `server/` | Swarm runtime, agent tools, board watcher, stall checks |
| `index.client.tsx`, `client/` | `/paseo-swarm`, the swarm panel, settings |
| `client/locales/` | Interface text in English and Simplified Chinese |
| `shared/` | RPC contracts and settings shared by both sides |
| `tests/` | Unit tests (`node:test` via `tsx`) |

## Credits

The swarm panel started from [wadwings/paseo-antigravity-swarm](https://github.com/wadwings/paseo-antigravity-swarm) (MIT, notice in [LICENSES/](LICENSES/)). The coordination protocol follows the swarm design of Antigravity CLI.

## License

[MIT](LICENSE)
