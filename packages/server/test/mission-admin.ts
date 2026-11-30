/**
 * Running a mission as its owner: the things the mission page lets you do when the agent team is not enough.
 *  - stop one agent without stopping the rest, and stop everything on purpose
 *  - remove an agent: its work goes back to the board, not into limbo
 *  - archive and unarchive a mission (archive used to be a one-way door in the UI)
 *  - rename it, and add an agent with a brief you wrote yourself
 *  - see what a mission is waiting on you for (the sidebar badge and the home digest)
 *  - a budget that stops the team instead of being a number in a header
 * No model is called: agents are scripted and the tools are driven directly.
 * Run: pnpm --filter @outpost/server test -- mission-admin
 */
import { check, finish, until } from "./lib/harness.ts";

const { users, workspaces } = await import("../src/kernel/system-db.ts");
const { Workspace } = await import("../src/kernel/workspace.ts");
const { config } = await import("../src/config.ts");
const { addItems } = await import("../src/missions/backlog.ts");
const { MissionDoc } = await import("../src/missions/docs.ts");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const u = users.create("madmin", "password123");
const ws = await Workspace.get(workspaces.create("madmin", u.id).id);
const pm = ws.missions;
pm.build.nudges = false;
const p = await pm.create(u, { goal: "Admin surface regression mission", model: { provider: "outpost-demo", modelId: "demo" } });
await pm.stopAll(p.id);
const lead = (await pm.state(p.id)).agents.lead!;

// ------------------------------------------------------------------ stopping one agent
console.log("stopping");
await pm.addAgent(p.id, { role: "worker", brief: "wait for a task", start: false });
const worker = Object.values((await pm.state(p.id)).agents).find((a) => a.role === "worker")!;
const rejects = async (fn: () => Promise<unknown>) => fn().then(() => undefined, (e: Error) => e.message);

await pm.stopAgent(p.id, worker.key);
check("an agent can be stopped on its own", (await pm.state(p.id)).activity.some((a) => a.kind === "user" && new RegExp(`${worker.name} was stopped`).test(a.text)));
check("stopping someone who isn't on the team is a 404", /No agent "ghost"/.test((await rejects(() => pm.stopAgent(p.id, "ghost"))) ?? ""));
check("the lead is still there after a worker is stopped", !(await pm.state(p.id)).agents.lead!.removed);

// ------------------------------------------------------------------ removing an agent
console.log("removing");
await pm.editBacklog(p.id, (b) => void addItems(b, [{ ref: "f", type: "feature", title: "Core" }, { ref: "pb", type: "pbi", parent: "f", title: "Thing" }, { type: "task", parent: "pb", title: "Held task" }], "planner"));
const held = Object.values((await pm.backlog(p.id)).items).find((i) => i.type === "task")!;
await pm.updateItem(p.id, held.id, { status: "doing", assignee: worker.key }, u);
const gone = await pm.removeAgent(p.id, worker.key, u);
const after = await pm.backlog(p.id);
check("removing an agent takes it off the team", (await pm.state(p.id)).agents[worker.key]!.removed === true);
check("the task it held goes back to the board, unassigned and unbriefed", gone.released.join() === held.id && after.items[held.id]!.status === "todo" && !after.items[held.id]!.assignee && !after.items[held.id]!.briefed, after.items[held.id]);
check("the item's history says why it moved", (after.items[held.id]!.history ?? []).some((h) => /left the team/.test(h.text)), after.items[held.id]!.history);
check("the feed names who left and who did it", (await pm.state(p.id)).activity.some((a) => new RegExp(`${u.displayName} removed ${worker.name}`).test(a.text)), (await pm.state(p.id)).activity.slice(-2));
check("the lead cannot remove itself", /archive the mission instead/.test((await rejects(() => pm.removeAgent(p.id, "lead", u))) ?? ""));
check("removing the same agent twice is a 404", /No agent/.test((await rejects(() => pm.removeAgent(p.id, worker.key, u))) ?? ""));

// ------------------------------------------------------------------ adding an agent the user wrote
console.log("adding");
const added = await pm.addAgent(p.id, { role: "reviewer", brief: "Review what the developers hand in; run the mission's test command.", start: false, from: { name: u.displayName, key: `user:${u.id}` } });
const convo = await ws.harness.conversation(Number(added.conversationId) as any, ctx);
check("an agent can be added with the user's own brief", (await pm.state(p.id)).agents[added.key]!.brief.includes("Review what the developers"), added.brief);
check("and it knows its role", (await pm.state(p.id)).agents[added.key]!.role === "reviewer");
check("the user-added agent has a conversation of its own", !!convo);

// ------------------------------------------------------------------ what is waiting on the user
console.log("waiting");
let waiting = await pm.waitingOn(p.id);
check("a mission with nothing pending waits for nothing", waiting.length === 0, waiting);
await pm.editBacklog(p.id, (b) => void (b.approval = { status: "pending", requestedBy: "Planner", requestedAt: Date.now() }));
waiting = await pm.waitingOn(p.id);
check("a pending backlog approval is waiting on the user", waiting.join() === "backlog", waiting);
await ws.harness.commit(async (tx: any) => {
	const st = await tx.doc(MissionDoc, p.id, null);
	st.gates = { requirements: { status: "pending", requestedBy: "Lead", requestedAt: Date.now() } };
}, ctx);
waiting = await pm.waitingOn(p.id);
check("a pending document gate is waiting too, and comes first", waiting[0] === "requirements" && waiting.includes("backlog"), waiting);
await ws.harness.commit(async (tx: any) => {
	const st = await tx.doc(MissionDoc, p.id, null);
	st.gates.requirements.status = "approved";
	st.questions.q1 = { id: "q1", agent: "lead", text: "Which one?", at: Date.now() };
}, ctx);
waiting = await pm.waitingOn(p.id);
check("an open question is counted, in words", waiting.some((w) => /1 question/.test(w)), waiting);
const listed = await pm.list();
check("the list carries that for the sidebar", (listed.find((m) => m.id === p.id)?.waiting ?? []).length > 0, listed.find((m) => m.id === p.id)?.waiting);

// ------------------------------------------------------------------ archive is not a one-way door
console.log("archive");
await pm.archive(p.id);
check("an archived mission is out of the list", !(await pm.list()).some((m) => m.id === p.id));
check("and is still listed as archived", (await pm.listArchived()).some((m) => m.id === p.id));
const back = await pm.unarchive(p.id);
check("unarchive puts it back", !(await pm.listArchived()).some((m) => m.id === p.id) && (await pm.list()).some((m) => m.id === p.id), back);
check("its preview hostname is back too", pm.slugOf(p.id) === back.slug, [pm.slugOf(p.id), back.slug]);

// ------------------------------------------------------------------ rename
console.log("rename");
const renamed = await pm.rename(p.id, "  A better name  ", u);
check("a mission can be renamed, trimmed", renamed.name === "A better name", renamed.name);
check("the rename shows in the feed", (await pm.state(p.id)).activity.some((a) => /renamed the mission/.test(a.text)));
check("an empty name is refused", /needs a name/.test((await rejects(() => pm.rename(p.id, "   ", u))) ?? ""));

// ------------------------------------------------------------------ the budget stops the team
console.log("budget");
const cap = config.missionBudget;
const summary = { busy: false, status: "idle" as const, tail: "", tokens: 1000, cost: 50, queued: 0, updatedAt: Date.now() };
pm.summaries.set(p.id, { lead: summary });
(config as any).missionBudget = 10;
const b = pm.budget(p.id);
check("spend and cap are reported for the header", b.cap === 10 && b.spent >= 10 && b.over, b);
const refused = await rejects(() => pm.deliver(p.id, "lead", { from: "x", fromKey: "outpost", text: "go", kind: "message" }));
check("nothing wakes an agent past the budget", /spent \$50\.00 of its \$10\.00 budget/.test(refused ?? ""), refused);
check("the user can still message the team to ask what happened", !(await rejects(() => pm.deliver(p.id, "lead", { from: u.displayName, fromKey: `user:${u.id}`, text: "what happened?", kind: "user" }))));
await until("the budget notice", async () => (await pm.state(p.id)).activity.some((a) => /Budget reached/.test(a.text)));
check("the mission says so once, in the feed", (await pm.state(p.id)).activity.filter((a) => /Budget reached/.test(a.text)).length === 1);
(config as any).missionBudget = cap;
pm.summaries.delete(p.id);

await finish();
