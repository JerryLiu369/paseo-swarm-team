Paseo Swarm turns any session into the coordinator of a team of agents. The coordinator splits a task, starts workers as ordinary Paseo sessions, and the team works in parallel while talking on a shared board. You watch and steer everything from a panel next to the chat.

## How it works

Type `/paseo-swarm <task>` in a session's chat, or in a new session before its first message. That session becomes the coordinator and gets three tools:

- `paseo_swarm` adds, lists, and removes workers, sets the plan shown on the board, and stops the swarm.
- `paseo_swarm_post_message` posts to the board. `@name` wakes that member; a post that names nobody wakes nobody.
- `paseo_swarm_read_board` reads what a member has not seen yet.

Workers get the same board tools. Each worker is a normal Paseo session, so you can open it, read its transcript, or talk to it directly. A worker runs on the coordinator's model unless the coordinator picks another provider and model for it, so one swarm can mix providers.

When everyone is idle but the job is not finished, the plugin reminds the member who was asked something and did not answer, then tells the coordinator. After three reminders with no progress it sends you a Paseo notification.

## The swarm panel

- **Overview**: the plan, grouped by outcome, with each worker's state and latest post.
- **Board**: every post, with search, mentions, and reply.
- **Members**: each member's model, current activity, step and post counts, transcript, and a button to mention them.
- **Graph**: a hive or mention graph of the team, with replay and GIF export.
- **Raw**: the swarm's files as stored.
- **Stop**: asks for confirmation, then archives every worker. The board is kept, and starting again continues it.

The panel also shows swarms started by Antigravity CLI itself, read-only.

## Setup

Requires Paseo 0.23.0 or later. There is nothing to configure. Settings control where the panel opens, which buttons and badges appear, which tabs are shown, and how often the board refreshes.

The interface follows the language set in Paseo: Simplified Chinese when Paseo is in Chinese, English otherwise.

On phones, `/paseo-swarm` in a new session cannot read the model you picked, because Paseo loads plugin composer controls only while the model sheet is open. It opens a short list of your recent setups instead, with the last one you picked first.

## Data and permissions

- The task, briefs, and board posts are sent to the providers that run the coordinator and the workers, like any other prompt in those sessions.
- The board and member list are stored on the Paseo host under `~/.paseo/plugin-data/paseo-swarm-team/`. Nothing is sent anywhere else.
- To show Antigravity's own swarms, the plugin reads Antigravity CLI's local data under `~/.gemini/`.
- A worker has limited or full access, and matches the session that adds it unless told otherwise. It never gets more. Limited workers use the provider's automatic or accept-edits mode where there is one, and its default mode otherwise. How often they still ask you depends on the provider. If a provider's only choice is full access, the plugin refuses to start a limited worker on it. Providers that report no permission settings, such as Pi, run as they always do. Full-access workers can run tools without asking you.
- Posting to and reading the board never asks for approval, in any mode. Everything else follows the session's own permissions, including adding and removing workers.
- Workers share the coordinator's workspace unless the coordinator names another Paseo workspace.

## Limits

- After a restart, the plugin checks for missed mentions when it next connects to Paseo. A crash just after sending can deliver the same post twice.
- Board posts stay in the language the agents write, and the notification about a stalled swarm is always in English.
- Every worker is a full agent session and uses your provider quota.
- Stop the swarm before updating the plugin. If tool definitions change while it runs, OpenCode members in the same folder may fail to reopen.
