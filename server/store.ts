import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Files follow agy's native swarm layout, so the board engine can read them unchanged. */
export const DATA_ROOT = path.join(
  process.env.PASEO_HOME ?? path.join(homedir(), ".paseo"),
  "plugin-data",
  "paseo-swarm-team",
);

export const COORDINATOR = "coordinator";

export interface Member {
  conversation_id: string;
  role: "coordinator" | "worker";
  model: string;
  applied_model: string;
  desired_state: "RUNNING" | "KILLED";
  phase: "RUNNING" | "KILLED";
  wake_mode: "working" | "mentions";
  workspace_mode: "inherit" | "share";
  killed: boolean;
  last_read_seq: number;
  /** Highest post this member was woken for, so one post never wakes it twice. */
  last_nudged_seq: number;
  /** Calls through this post must not restart a canceled or failed turn. */
  paused?: { reason: "canceled" | "failed"; seq: number };
  added_by?: string;
  /** The provider takes no system prompt: each wake-up repeats how to use the board. */
  protocol_in_message?: boolean;
}

export interface Post {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: "brief" | "failed" | "stall";
  mentions: string[];
}

export type SwarmPhase = "working" | "waiting_user" | "done";

export interface Plan {
  goal?: { title: string; line?: string };
  tasks?: Record<string, string>;
  threads?: { id: string; title: string; goal?: string; tasks: string[] }[];
}

interface SwarmFile {
  version: 1;
  backend: "paseo";
  swarm_id: string;
  created_at: string;
  status: "running" | "stopped";
  phase: SwarmPhase;
  /** Board head at which the user was told about a stall. */
  stall_notified?: number;
}

const pad = (n: number) => String(n).padStart(2, "0");
function localTime(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function writeJson(file: string, value: unknown) {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(temporary, file);
}

/** One swarm's state: held in memory, written through to disk. This process is the only writer. */
export class Swarm {
  title = "";
  members: Record<string, Member> = {};
  posts: Post[] = [];

  private constructor(
    readonly root: string,
    readonly dir: string,
    readonly info: SwarmFile,
  ) {}

  static dir(id: string, root = DATA_ROOT) {
    return path.join(root, "brain", id, ".system_generated", "swarm");
  }

  static load(id: string, root = DATA_ROOT): Swarm | null {
    const dir = Swarm.dir(id, root);
    if (!existsSync(path.join(dir, "swarm.json"))) return null;
    const read = (name: string) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    const swarm = new Swarm(root, dir, read("swarm.json"));
    const roster = read("members.json");
    swarm.title = roster.title;
    swarm.members = roster.members;
    const board = path.join(dir, "board.jsonl");
    if (existsSync(board)) {
      const data = readFileSync(board);
      const end = data.lastIndexOf("\n") + 1;
      swarm.posts = data.toString("utf8", 0, end).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      // A crash can leave an incomplete post, or just omit the final newline.
      if (end < data.length) {
        try {
          swarm.posts.push(JSON.parse(data.toString("utf8", end)));
        } catch {
          truncateSync(board, end);
          return swarm;
        }
        appendFileSync(board, "\n");
      }
    }
    return swarm;
  }

  static create(id: string, coordinator: Member, root = DATA_ROOT): Swarm {
    const dir = Swarm.dir(id, root);
    mkdirSync(dir, { recursive: true });
    const swarm = new Swarm(root, dir, {
      version: 1,
      backend: "paseo",
      swarm_id: id,
      created_at: new Date().toISOString(),
      status: "running",
      phase: "working",
    });
    swarm.members[COORDINATOR] = coordinator;
    swarm.saveMembers();
    swarm.saveInfo();
    return swarm;
  }

  get id() {
    return this.info.swarm_id;
  }
  get running() {
    return this.info.status === "running";
  }
  get head() {
    return this.posts.at(-1)?.seq ?? 0;
  }

  live(): [string, Member][] {
    return Object.entries(this.members).filter(([, member]) => !member.killed);
  }

  nameOf(agentId: string): string | undefined {
    return Object.keys(this.members).find((name) => this.members[name].conversation_id === agentId);
  }

  append(post: Omit<Post, "seq" | "time">): Post {
    const full = { seq: this.head + 1, ...post, time: localTime() };
    appendFileSync(path.join(this.dir, "board.jsonl"), `${JSON.stringify(full)}\n`);
    this.posts.push(full);
    // Your own post is not unread to you.
    const author = this.members[post.agent];
    if (author && author.last_read_seq === full.seq - 1) {
      author.last_read_seq = full.seq;
      this.saveMembers();
    }
    return full;
  }

  unread(name: string): Post[] {
    const after = this.members[name].last_read_seq;
    return this.posts.filter((post) => post.seq > after && post.agent !== name);
  }

  saveMembers() {
    writeJson(path.join(this.dir, "members.json"), { title: this.title, members: this.members });
  }
  saveInfo() {
    writeJson(path.join(this.dir, "swarm.json"), this.info);
  }
  savePlan(plan: Plan) {
    writeJson(path.join(this.dir, "plan.json"), plan);
  }
  loadPlan(): Plan {
    const file = path.join(this.dir, "plan.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }
}

export function newMember(input: Pick<Member, "conversation_id" | "role" | "model"> & Partial<Member>): Member {
  return {
    applied_model: input.model,
    desired_state: "RUNNING",
    phase: "RUNNING",
    wake_mode: "mentions",
    workspace_mode: "inherit",
    killed: false,
    last_read_seq: 0,
    last_nudged_seq: 0,
    ...input,
  };
}
