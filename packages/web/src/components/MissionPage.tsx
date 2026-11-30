import "../mission.css";
import { ResourcesDialog } from "./Resources";
import "../mission-layout.css";
import "../mission-repo.css";
import "../mission-build.css";
import { PreviewTab } from "./Preview";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, fileUrl, formatBytes, isBlocking, type AgentRecord, type Backlog, type BacklogItem, type DocGate, type GateItem, type GateName, type GateReview, type AgentSummary, type AttachmentRecord, type ModelInfo, type ModelRef, type MissionMeta, type MissionStage, type Question, type Workspace, type WorkspaceDocs } from "../api";
import { navigate, missionHref, timeAgo, useChat, useMission } from "../store";
import { Dialog, Markdown, NavToggle, colorFor } from "./bits";
import { AttachButton, AttachmentTray, pasteInto, Transcript, useAttachments, type Attachments } from "./Chat";
import { ModelSelect, pickerShows, type ModelPicker } from "./ModelPicker";
import { BacklogTab } from "./Backlog";
import { askConfirm, reportError } from "../dialogs";
import { changesFromFlags, ReviewChecklist, reviewFootNote } from "./ReviewChecklist";
import { headingFor, jumpToHeading, outline, wordCount, type OutlineEntry } from "./docOutline";

const STAGES: { id: MissionStage; label: string }[] = [
	{ id: "kickoff", label: "Kickoff" },
	{ id: "discovery", label: "Requirements" },
	{ id: "design", label: "Design" },
	{ id: "planning", label: "Backlog" },
	{ id: "build", label: "Build" },
	{ id: "iterate", label: "Iterate" },
];

const ROLE_COLORS: Record<string, string> = {
	lead: "#7c3aed",
	"product-owner": "#a78bfa",
	architect: "#60a5fa",
	planner: "#2dd4bf",
	worker: "#4ade80",
	reviewer: "#fbbf24",
	designer: "#f472b6",
};
const roleColor = (a: AgentRecord) => ROLE_COLORS[a.role] ?? colorFor(a.role);
const roleTitle = (role: string) => ({ lead: "Lead", "product-owner": "Product Owner", architect: "Architect", planner: "Planner", worker: "Developer", reviewer: "Reviewer", designer: "UX Designer" })[role] ?? role.replace(/(^|-)(\w)/g, (_m, s, c) => `${s ? " " : ""}${c.toUpperCase()}`);
const initials = (name: string) =>
	name
		.split(/\s+/)
		.map((w) => w[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();
/** Drag files onto a form to attach them. */
const dropFiles = (att: Attachments) => ({
	onDragOver: (e: React.DragEvent) => e.dataTransfer.types.includes("Files") && e.preventDefault(),
	onDrop: (e: React.DragEvent) => {
		if (!e.dataTransfer.files.length) return;
		e.preventDefault();
		att.add([...e.dataTransfer.files]);
	},
});

const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

type Tab = "overview" | "requirements" | "design" | "decisions" | "wireframes" | "backlog" | "app" | "repo";
const TABS: { id: Tab; label: string }[] = [
	{ id: "overview", label: "Overview" },
	{ id: "requirements", label: "Requirements" },
	{ id: "design", label: "Design" },
	{ id: "decisions", label: "Decisions" },
	{ id: "wireframes", label: "Wireframes" },
	{ id: "backlog", label: "Backlog" },
	{ id: "app", label: "App" },
	{ id: "repo", label: "Repo" },
];

export function MissionPage({ ws, missionId, tab, models, picker, grants }: { ws: Workspace; missionId: string; tab?: string; models: ModelInfo[]; picker: ModelPicker; grants: WorkspaceDocs["grants"] }) {
	const live = useMission(ws.id, missionId);
	const { mission, state, summaries } = live;
	const [open, setOpen] = useState<string>();
	const [modelMenu, setModelMenu] = useState(false);
	const [resources, setResources] = useState(false);
	const [addAgent, setAddAgent] = useState(false);
	const teamGrants = Object.values(grants.grants).filter((g) => g.holder.kind === "mission" && g.holder.id === missionId).length;
	// Layout: "side" = tiles around the viewer; "team" = all tiles on top, viewer below (resizable split).
	const [layout, setLayout] = useState<"side" | "team">(() => (localStorage.getItem("outpost.mission.layout") === "team" ? "team" : "side"));
	const [split, setSplit] = useState(() => Math.min(0.8, Math.max(0.2, Number(localStorage.getItem("outpost.mission.split")) || 0.5)));
	const bodyRef = useRef<HTMLDivElement>(null);
	const chooseLayout = (l: "side" | "team") => {
		setLayout(l);
		localStorage.setItem("outpost.mission.layout", l);
	};
	// Wide viewer: agent tiles shrink to avatars. Default on for the board and the app; remembered per tab kind.
	const [widePref, setWidePref] = useState<Record<string, boolean>>(() => {
		try {
			return JSON.parse(localStorage.getItem("outpost.viewer.wide") ?? "{}");
		} catch {
			return {};
		}
	});
	const canEdit = ws.role !== "viewer";
	const agents = state.order.map((k) => state.agents[k]!).filter((a) => a && !a.removed);
	const openQuestions = Object.values(state.questions)
		.filter((q) => !q.answeredAt)
		.sort((a, b) => Number(isBlocking(b)) - Number(isBlocking(a)) || a.at - b.at);
	// Non-blocking questions don't stop the agent, so only blocking ones make its tile say "needs you".
	const asking = new Set(openQuestions.filter(isBlocking).map((q) => q.agent));
	const half = Math.ceil(agents.length / 2);
	const current = (TABS.some((t) => t.id === tab) ? tab : "overview") as Tab;
	const totals = Object.values(summaries).reduce((a, s) => ({ tokens: a.tokens + (s.tokens ?? 0), cost: a.cost + (s.cost ?? 0) }), { tokens: 0, cost: 0 });
	const working = Object.values(summaries).filter((s) => s.busy).length;
	const budget = live.budget;
	// The strip can overflow (eight tabs beside the agent tiles): say so, and keep the current tab in view.
	const tabsRef = useRef<HTMLElement>(null);
	const [tabsScroll, setTabsScroll] = useState(false);
	useLayoutEffect(() => {
		const el = tabsRef.current;
		if (!el) return;
		const measure = () => setTabsScroll(el.scrollWidth > el.clientWidth + 2);
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [layout]);
	useLayoutEffect(() => {
		const el = tabsRef.current;
		el?.querySelector("a.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [current, layout]);
	// An agent that stopped on an error is invisible otherwise: its tile says IDLE and the mission looks well.
	const errored = Object.entries(summaries).filter(([, s]) => !!s.error) as [string, { error?: string }][];

	if (!mission) return <div className="main mission-loading">Loading mission…</div>;
	const stageIdx = STAGES.findIndex((s) => s.id === mission.stage);

	const wide = layout === "side" && (widePref[current] ?? (current === "backlog" || current === "app"));
	const toggleWide = () => {
		const next = { ...widePref, [current]: !wide };
		setWidePref(next);
		localStorage.setItem("outpost.viewer.wide", JSON.stringify(next));
	};
	// What each agent is on during the build: the task it develops, or the one it reviews.
	const taskOf = (key: string) =>
		Object.values(live.backlog.items).find((t) => t.type === "task" && ((t.status === "review" && t.reviewer === key) || (t.assignee === key && (t.status === "doing" || t.status === "blocked"))));
	const tiles = (list: AgentRecord[]) =>
		list.map((a, i) =>
			wide ? (
				<AgentMini key={a.key} agent={a} summary={summaries[a.key]} asking={asking.has(a.key)} task={taskOf(a.key)} onOpen={() => setOpen(a.key)} />
			) : (
				<AgentTile key={a.key} agent={a} summary={summaries[a.key]} asking={asking.has(a.key)} task={taskOf(a.key)} index={i} onOpen={() => setOpen(a.key)} />
			),
		);

	const viewer = (
		<section className="viewer" aria-label="Artifacts">
			<nav className="viewer-tabs" ref={tabsRef} data-scrollable={tabsScroll ? "1" : undefined}>
				{TABS.map((t) => (
					<a key={t.id} href={missionHref(ws.id, missionId, t.id === "overview" ? undefined : t.id)} className={current === t.id ? "on" : ""}>
						{t.label}
						{t.id === "overview" && openQuestions.length > 0 && <span className="vt-badge">{openQuestions.length}</span>}
						{(t.id === "requirements" || t.id === "design") && state.gates?.[t.id]?.status === "pending" && <span className="vt-badge gate" title="Waiting for your approval">!</span>}
						{t.id === "requirements" && Object.keys(state.attachments ?? {}).length > 0 && (
							<span className="vt-count" title="Attachments">
								<svg viewBox="0 0 16 16" aria-hidden>
									<path d="M10.5 4.5 5.4 9.6a1.4 1.4 0 0 0 2 2l5.3-5.3a2.8 2.8 0 0 0-4-4L3.3 7.7a4.2 4.2 0 0 0 6 6l4.2-4.2" />
								</svg>
								{Object.keys(state.attachments ?? {}).length}
							</span>
						)}
						{t.id === "backlog" && (live.backlog.approval.status === "pending" || !!live.backlog.pendingReview?.items.length) && <span className="vt-badge gate" title="Waiting for your approval">!</span>}
					</a>
				))}
				<span className="grow" />
				{tabsScroll && (
					<button className="vt-more" onClick={() => (tabsRef.current ? (tabsRef.current.scrollLeft += 120) : undefined)} title="More tabs" aria-label="More tabs">
						›
					</button>
				)}
				{layout === "side" && <button className="vt-wide" onClick={toggleWide} title={wide ? "Show the agent tiles" : "Expand: shrink the agent tiles to avatars"} aria-pressed={wide}>
					{wide ? "⤡" : "⤢"}
				</button>}
			</nav>
			{live.backlog.approval.status === "pending" && current !== "backlog" && (
				<a className="viewer-ask" href={missionHref(ws.id, missionId, "backlog")}>
					<span className="va-dot" /> The backlog is waiting for your approval — open Backlog
				</a>
			)}
			{openQuestions.some(isBlocking) && current !== "overview" && (
				<a className="viewer-ask" href={missionHref(ws.id, missionId)}>
					<span className="va-dot" /> {state.agents[openQuestions.find(isBlocking)!.agent]?.name ?? "An agent"} is waiting for your answer — open Overview
				</a>
			)}
			<div className="viewer-body">
				{current === "overview" && <Overview ws={ws} mission={mission} live={live} questions={openQuestions} canEdit={canEdit} onOpenAgent={setOpen} />}
				{current === "requirements" && (
					<DocTab
						ws={ws.id}
						missionId={missionId}
						path="docs/requirements.md"
						tick={live.repoTick}
						empty="The product owner hasn't published requirements yet."
						before={(text) => (
							<>
								<GateBar ws={ws.id} missionId={missionId} gate="requirements" g={state.gates?.requirements} hasGates={!!state.gates} canEdit={canEdit} blockers={openQuestions.filter(isBlocking).length} docText={text} />
								<AttachmentStrip wsId={ws.id} attachments={Object.values(state.attachments ?? {}).sort((a, b) => a.at - b.at)} />
							</>
						)}
					/>
				)}
				{current === "design" && (
					<DocTab
						ws={ws.id}
						missionId={missionId}
						path="docs/design.md"
						tick={live.repoTick}
						empty="The architect publishes the design once requirements are approved."
						before={(text) => <GateBar ws={ws.id} missionId={missionId} gate="design" g={state.gates?.design} hasGates={!!state.gates} canEdit={canEdit} blockers={openQuestions.filter(isBlocking).length} docText={text} />}
					/>
				)}
				{current === "decisions" && <DecisionsTab ws={ws.id} missionId={missionId} tick={live.repoTick} />}
				{current === "wireframes" && <WireframesTab ws={ws.id} missionId={missionId} tick={live.repoTick} />}
				{current === "backlog" && <BacklogTab wsId={ws.id} missionId={missionId} backlog={live.backlog} agents={agents} canEdit={canEdit} blockers={openQuestions.filter(isBlocking)} feedback={state.feedback ?? {}} gatesLeft={state.gates ? (["requirements", "design"] as GateName[]).filter((g) => state.gates![g]?.status !== "approved") : []} />}
				{current === "app" && <PreviewTab wsId={ws.id} missionId={missionId} preview={live.preview} canEdit={canEdit} feedback={state.feedback ?? {}} backlog={live.backlog} />}
				{current === "repo" && <RepoTab ws={ws.id} missionId={missionId} tick={live.repoTick} />}
			</div>
		</section>
	);

	return (
		<div className="main mission">
			<header className="mission-head">
				<NavToggle />
				<div className="ph-title">
					<div className="ph-kicker mono">
						mission · {timeAgo(mission.createdAt)} ·{" "}
						<button className="ph-model" onClick={() => canEdit && setModelMenu(!modelMenu)} disabled={!canEdit} title={canEdit ? "Change the mission's default model" : "The mission's default model"}>
							{mission.model.provider}/{mission.model.modelId}
							{canEdit && " ▾"}
						</button>
					</div>
					{modelMenu && <MissionModelMenu ws={ws} mission={mission} agents={agents} models={models} picker={picker} onClose={() => setModelMenu(false)} />}
					{resources && (
						<ResourcesDialog
							ws={ws}
							holder={{ kind: "mission", id: missionId }}
							grants={grants}
							roles={[...new Set(agents.map((x) => x.role))].map((r) => ({ id: r, title: roleTitle(r) }))}
							onClose={() => setResources(false)}
						/>
					)}
					<h1 title={mission.goal}>{mission.name}</h1>
				</div>
				<ol className="ph-stages" aria-label="Stage">
					{STAGES.map((s, i) => (
						<li key={s.id} className={i < stageIdx ? "done" : i === stageIdx ? "now" : ""}>
							<span className="dot" />
							{s.label}
						</li>
					))}
				</ol>
				<div className="ph-meta mono">
					<span>
						<b>{working}</b>/{agents.length} working
					</span>
					<span>{fmtTokens(totals.tokens)} tok</span>
					{totals.cost > 0 && (
						<span className={budget?.over ? "ph-cost over" : undefined} title={budget?.cap ? `Budget: $${budget.spent.toFixed(2)} of $${budget.cap.toFixed(2)}` : "Spent so far across the team"}>
							${totals.cost.toFixed(totals.cost < 1 ? 3 : 2)}
							{budget?.cap ? ` / $${budget.cap.toFixed(0)}` : ""}
						</span>
					)}
				</div>
				<div className="ph-layout" role="group" aria-label="Layout">
					<button className={layout === "side" ? "on" : ""} onClick={() => chooseLayout("side")} title="Agents beside the artifact viewer" aria-pressed={layout === "side"}>
						<svg viewBox="0 0 20 14" aria-hidden>
							<rect x="0.5" y="0.5" width="4" height="13" rx="1" />
							<rect x="6" y="0.5" width="8" height="13" rx="1" className="fill" />
							<rect x="15.5" y="0.5" width="4" height="13" rx="1" />
						</svg>
						Side
					</button>
					<button className={layout === "team" ? "on" : ""} onClick={() => chooseLayout("team")} title="All agents on top, activity and artifacts below" aria-pressed={layout === "team"}>
						<svg viewBox="0 0 20 14" aria-hidden>
							<rect x="0.5" y="0.5" width="5.5" height="3.5" rx="1" />
							<rect x="7.25" y="0.5" width="5.5" height="3.5" rx="1" />
							<rect x="14" y="0.5" width="5.5" height="3.5" rx="1" />
							<rect x="0.5" y="5.5" width="19" height="8" rx="1" className="fill" />
						</svg>
						Team
					</button>
				</div>
				{canEdit && (
					<button className="btn small ph-btn" onClick={() => setAddAgent(true)} title="Add an agent to this team: a role and a brief, and it starts working">
						＋ Agent
					</button>
				)}
				{canEdit && (
					<button className="btn small ph-btn" onClick={() => setResources(true)} title="External services the team (or some roles) may use: Airlocks and workspace connections">
						🔑 Resources{teamGrants ? ` · ${teamGrants}` : ""}
					</button>
				)}
				{addAgent && <AddAgentDialog ws={ws} missionId={missionId} onClose={() => setAddAgent(false)} />}
				{canEdit && (
					<div className="ph-actions">
						<button className="btn small ph-btn" disabled={!working} onClick={() => void askConfirm({ title: "Stop every agent's current work?", confirmLabel: "Stop them", danger: true }).then((ok) => {
							if (ok) void api.post(`/api/w/${ws.id}/missions/${missionId}/stop`, {}).catch(reportError);
						})}>
							■ Stop all
						</button>
						<button
							className="btn small ph-btn ghost"
							onClick={async () => {
								if (!(await askConfirm({ title: `Archive "${mission.name}"?`, body: "Agents stop; the repository stays on disk.", confirmLabel: "Archive" }))) return;
								await api.del(`/api/w/${ws.id}/missions/${missionId}`);
								navigate(`#/w/${ws.id}`);
							}}
						>
							Archive
						</button>
					</div>
				)}
			</header>

			{errored.length > 0 && (
				<div className="mission-alert" role="status">
					<span className="ma-dot" />
					<b>
						{errored.length} agent{errored.length === 1 ? "" : "s"} stopped on an error
					</b>
					<span className="muted">— {errored.map(([k, e]) => `${state.agents[k]?.name ?? k}: ${e.error}`).join(" · ").slice(0, 220)}</span>
					<span className="grow" />
					<button className="btn small" onClick={() => errored[0] && setOpen(errored[0][0])}>
						Open {state.agents[errored[0]![0]]?.name.split(" ")[0] ?? "agent"}
					</button>
				</div>
			)}
			<div
				ref={bodyRef}
				className={`mission-body ${layout} ${wide ? "wide" : ""}`}
				style={layout === "team" ? { gridTemplateRows: `minmax(0, ${split}fr) 12px minmax(0, ${1 - split}fr)` } : undefined}
			>
				{layout === "side" ? (
					<>
						<TileGrid label="Agents" count={Math.max(1, half)} mini={wide}>
							{tiles(agents.slice(0, half))}
							{agents.length === 0 && <div className="tile-empty">The lead is getting ready…</div>}
						</TileGrid>
						{viewer}
						<TileGrid label="More agents" count={agents.length - half} mini={wide}>
							{tiles(agents.slice(half))}
						</TileGrid>
					</>
				) : (
					<>
						<TileGrid label="Agents" count={Math.max(1, agents.length)}>
							{tiles(agents)}
							{agents.length === 0 && <div className="tile-empty">The lead is getting ready…</div>}
						</TileGrid>
						<div
							className="splitter"
							role="separator"
							aria-orientation="horizontal"
							title="Drag to resize · double-click to reset"
							onPointerDown={(e) => {
								const body = bodyRef.current;
								if (!body) return;
								e.preventDefault();
								const rect = body.getBoundingClientRect();
								let last = split;
								const move = (ev: PointerEvent) => {
									last = Math.min(0.8, Math.max(0.2, (ev.clientY - rect.top) / rect.height));
									setSplit(last);
								};
								const up = () => {
									removeEventListener("pointermove", move);
									removeEventListener("pointerup", up);
									document.body.classList.remove("resizing-rows");
									localStorage.setItem("outpost.mission.split", String(last));
								};
								document.body.classList.add("resizing-rows");
								addEventListener("pointermove", move);
								addEventListener("pointerup", up);
							}}
							onDoubleClick={() => (setSplit(0.5), localStorage.setItem("outpost.mission.split", "0.5"))}
						>
							<span />
						</div>
						{viewer}
					</>
				)}
			</div>

			{open && state.agents[open] && <AgentDrawer ws={ws} missionId={missionId} agent={state.agents[open]!} summary={summaries[open]} questions={openQuestions.filter((q) => q.agent === open)} canEdit={canEdit} models={models} picker={picker} onClose={() => setOpen(undefined)} />}
		</div>
	);
}

// ------------------------------------------------------------------ tiles

// ------------------------------------------------------------------ tile grid

const TILE_MIN_W = 180;
const TILE_MIN_H = 150;
const TILE_GAP = 10;
/** Preferred tile shape (width / height); text reads best in slightly wide tiles. */
const TILE_ASPECT = 1.2;

/**
 * The grid of `n` tiles that fills a W×H area best: every column count is tried (tiles at least
 * TILE_MIN_W wide, TILE_MIN_H tall); the one whose tiles are largest at roughly TILE_ASPECT wins.
 * When nothing fits the height, rows get TILE_MIN_H and the area scrolls, with as few rows as fit.
 */
export function bestGrid(n: number, W: number, H: number): { cols: number; rows: number; fill: boolean } {
	if (n <= 0 || W <= 0 || H <= 0) return { cols: 1, rows: 1, fill: true };
	const maxCols = Math.max(1, Math.min(n, Math.floor((W + TILE_GAP) / (TILE_MIN_W + TILE_GAP))));
	let best: { cols: number; rows: number; fill: boolean; score: number } | undefined;
	for (let cols = 1; cols <= maxCols; cols++) {
		const rows = Math.ceil(n / cols);
		const w = (W - (cols - 1) * TILE_GAP) / cols;
		const h = (H - (rows - 1) * TILE_GAP) / rows;
		if (h < TILE_MIN_H) continue;
		// Usable area of a tile at the preferred shape, minus a little per empty cell.
		const score = Math.min(w, h * TILE_ASPECT) * Math.min(h, w / TILE_ASPECT) * (1 - (rows * cols - n) * 0.04);
		if (!best || score > best.score) best = { cols, rows, fill: true, score };
	}
	return best ?? { cols: maxCols, rows: Math.ceil(n / maxCols), fill: false };
}

/** A section of agent tiles that sizes its grid to fill the space it's given. */
function TileGrid({ label, count, mini, children }: { label: string; count: number; mini?: boolean; children: React.ReactNode }) {
	const ref = useRef<HTMLElement>(null);
	const [grid, setGrid] = useState<React.CSSProperties>();
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || mini) return setGrid(undefined);
		const fit = () => {
			// Only fill when the area has a fixed height; stacked narrow layouts just flow.
			if (getComputedStyle(el).overflowY === "visible") return setGrid(undefined);
			const pad = 4;
			const g = bestGrid(count, el.clientWidth - pad, el.clientHeight - pad);
			setGrid({ gridTemplateColumns: `repeat(${g.cols}, minmax(0, 1fr))`, gridTemplateRows: g.fill ? `repeat(${g.rows}, minmax(0, 1fr))` : `repeat(${g.rows}, ${TILE_MIN_H}px)` });
		};
		fit();
		const ro = new ResizeObserver(fit);
		ro.observe(el);
		return () => ro.disconnect();
	}, [count, mini]);
	return (
		<section ref={ref} className={`tiles ${mini ? "mini" : ""}`} aria-label={label} style={grid}>
			{children}
		</section>
	);
}

/** An agent as an avatar with a live status dot (wide viewer). */
function AgentMini({ agent, summary, asking, task, onOpen }: { agent: AgentRecord; summary?: AgentSummary; asking: boolean; task?: BacklogItem; onOpen: () => void }) {
	const s = summary ?? { busy: false, status: "idle", tail: "", tokens: 0, cost: 0, queued: 0, updatedAt: 0 };
	const state = asking && !s.busy ? "asking" : s.status === "error" ? "error" : s.busy ? "busy" : "idle";
	return (
			<button className={`agent-mini ${state}`} style={{ ["--role" as any]: roleColor(agent) }} onClick={onOpen} title={`${agent.name} (${roleTitle(agent.role)}) — ${asking && !s.busy ? "needs you" : s.busy ? (s.activity ?? s.status) : "idle"}`}>
				<span className="at-glyph">{initials(agent.name)}</span>
				<i />
				{task && <span className="at-mini-task">{task.id}</span>}
			</button>
	);
}

function AgentTile({ agent, summary, asking, task, index, onOpen }: { agent: AgentRecord; summary?: AgentSummary; asking: boolean; task?: BacklogItem; index: number; onOpen: () => void }) {
	const s = summary ?? { busy: false, status: "idle", tail: "", tokens: 0, cost: 0, queued: 0, updatedAt: 0 };
	const state = asking && !s.busy ? "asking" : s.status === "error" ? "error" : s.busy ? "busy" : "idle";
	const label = asking && !s.busy ? "needs you" : s.status === "tool" ? "working" : s.status === "error" ? "error" : s.busy ? s.status : "idle";
	const tailRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (tailRef.current) tailRef.current.scrollTop = tailRef.current.scrollHeight;
	}, [s.tail]);
	return (
		<button className={`agent-tile ${state}`} style={{ ["--role" as any]: roleColor(agent), animationDelay: `${index * 50}ms` }} onClick={onOpen} title={`Open ${agent.name}'s transcript`}>
			<div className="at-head">
				<span className="at-glyph">{initials(agent.name)}</span>
				<span className="at-names">
					<span className="at-name">{agent.name}</span>
					<span className="at-role">{roleTitle(agent.role)}</span>
				</span>
			</div>
			<div className="at-status">
				<span className={`at-state ${state}`}>
					<i />
					{label}
				</span>
				<span className="at-activity mono">{s.error && state === "error" ? s.error : (s.activity ?? "")}</span>
			</div>
			{task && (
				<div className={`at-task ${task.status}`} title={`${task.status === "review" ? "Reviewing" : task.status === "blocked" ? "Blocked on" : "Working on"} ${task.id}: ${task.title}`}>
					<span className="mono">
						{task.status === "review" ? "review " : task.status === "blocked" ? "blocked " : ""}
						{task.id}
					</span>
					<span>{task.title}</span>
				</div>
			)}
			<div className="at-tail" ref={tailRef}>
				{s.tail || <span className="at-muted">{s.busy ? "…" : "Waiting for work"}</span>}
			</div>
			<div className="at-foot mono">
				<span>
					{fmtTokens(s.tokens)} tok
					{(s.cost ?? 0) > 0 ? ` · $${s.cost.toFixed(2)}` : ""}
				</span>
				{s.queued > 0 && <span>{s.queued} queued</span>}
				<span className="at-key">@{agent.key}</span>
			</div>
		</button>
	);
}

// ------------------------------------------------------------------ agent drawer

function AgentDrawer({ ws, missionId, agent, summary, questions, canEdit, models, picker, onClose }: { ws: Workspace; missionId: string; agent: AgentRecord; summary?: AgentSummary; questions: Question[]; canEdit: boolean; models: ModelInfo[]; picker: ModelPicker; onClose: () => void }) {
	const chat = useChat(ws.id, agent.conversationId);
	const att = useAttachments(ws.id);
	const [text, setText] = useState("");
	const [err, setErr] = useState("");
	const scroller = useRef<HTMLDivElement>(null);
	const pinned = useRef(true);
	useEffect(() => {
		const el = scroller.current;
		if (el && pinned.current) el.scrollTop = el.scrollHeight;
	}, [chat.entries.length, chat.live]);
	useEffect(() => {
		const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, []);
	const send = async () => {
		const t = text.trim();
		if ((!t && !att.ids().length) || att.uploading) return;
		setErr("");
		try {
			await api.post(`/api/w/${ws.id}/missions/${missionId}/agents/${agent.key}/messages`, { text: t, files: att.ids() });
			setText("");
			att.clear();
		} catch (e: any) {
			setErr(e.message);
		}
	};
	return (
		<>
			<div className="scrim" onClick={onClose} />
			<aside className="agent-drawer" style={{ ["--role" as any]: roleColor(agent) }} role="dialog" aria-label={`${agent.name} transcript`}>
				<header className="ad-head">
					<span className="at-glyph">{initials(agent.name)}</span>
					<div className="grow">
						<div className="ad-name">{agent.name}</div>
						<div className="mono muted ad-sub">
							{roleTitle(agent.role)} · @{agent.key} · {fmtTokens(summary?.tokens ?? 0)} tok
							{(summary?.cost ?? 0) > 0 ? ` · $${summary!.cost.toFixed(2)}` : ""} ·
							<ModelSelect
								className="ad-model"
								models={models}
								picker={picker}
								value={agent.model}
								disabled={!canEdit}
								onChange={(model) => api.patch(`/api/w/${ws.id}/missions/${missionId}/agents/${agent.key}`, { model }).catch((e) => reportError(e.message))}
							/>
						</div>
					</div>
					{summary?.busy && canEdit && (
						<button className="btn small" onClick={() => api.post(`/api/w/${ws.id}/missions/${missionId}/agents/${agent.key}/stop`, {}).catch((e) => reportError(e.message))} title={`Stop ${agent.name} only: the rest of the team keeps working`}>
							■ Stop {agent.name.split(" ")[0]}
						</button>
					)}
					{canEdit && agent.role !== "lead" && (
						<button
							className="btn ghost small"
							title="Take this agent off the team: it stops, its work goes back to the board, and its branch stays on disk"
							onClick={async () => {
								if (!(await askConfirm({ title: `Remove ${agent.name} from the team?`, body: "It stops. Anything it was working on goes back to the board for someone else. Its branch and files are kept.", confirmLabel: "Remove", danger: true }))) return;
								await api.del(`/api/w/${ws.id}/missions/${missionId}/agents/${agent.key}`).catch((e) => reportError(e.message));
								onClose();
							}}
						>
							Remove
						</button>
					)}
					<button className="btn ghost small" onClick={onClose} aria-label="Close">
						✕
					</button>
				</header>
				<details className="ad-brief">
					<summary>Brief</summary>
					<Markdown text={agent.brief} />
				</details>
				<div
					className="ad-transcript"
					ref={scroller}
					onScroll={(e) => {
						const el = e.currentTarget;
						pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
					}}
				>
					{!chat.ready ? <div className="muted" style={{ padding: 20 }}>Loading transcript…</div> : <Transcript state={chat} wsId={ws.id} chatId={agent.conversationId} />}
				</div>
				{questions.length > 0 && (
					<div className="ad-question">
						<b>{agent.name} asks:</b> {questions.at(-1)!.text}
					</div>
				)}
				{canEdit && (
					<form
						className="ad-compose"
						{...dropFiles(att)}
						onSubmit={(e) => {
							e.preventDefault();
							send();
						}}
					>
						<div className="ad-tray">
							<AttachmentTray att={att} />
						</div>
						<textarea
							onPaste={(e) => pasteInto(e, att)}
							rows={2}
							value={text}
							placeholder={questions.length ? "Answer…" : summary?.busy ? `Steer ${agent.name}…` : `Message ${agent.name}…`}
							onChange={(e) => setText(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.shiftKey) {
									e.preventDefault();
									send();
								}
							}}
							autoFocus
						/>
						<div className="ad-actions">
							<AttachButton att={att} />
							<button className="btn primary small" disabled={(!text.trim() && !att.ids().length) || att.uploading}>
								Send
							</button>
						</div>
						{err && <div className="err">{err}</div>}
					</form>
				)}
			</aside>
		</>
	);
}

// ------------------------------------------------------------------ mission model

function MissionModelMenu({ ws, mission, agents, models, picker, onClose }: { ws: Workspace; mission: MissionMeta; agents: AgentRecord[]; models: ModelInfo[]; picker: ModelPicker; onClose: () => void }) {
	const [model, setModel] = useState<ModelRef>(mission.model);
	const [all, setAll] = useState(false);
	const [busy, setBusy] = useState(false);
	const mixed = agents.filter((a) => a.model && (a.model.provider !== mission.model.provider || a.model.modelId !== mission.model.modelId));
	useEffect(() => {
		const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
		addEventListener("keydown", key);
		return () => removeEventListener("keydown", key);
	}, []);
	const save = async () => {
		setBusy(true);
		try {
			await api.patch(`/api/w/${ws.id}/missions/${mission.id}`, { model, applyToAgents: all });
			onClose();
		} catch (e: any) {
			reportError(e.message);
			setBusy(false);
		}
	};
	return (
		<div className="pm-menu" role="dialog" aria-label="Mission model">
			<div className="label">Default model for this mission</div>
			<ModelSelect models={models} picker={picker} value={model} onChange={setModel} />
			<label className="pm-all">
				<input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
				<span>
					Also switch all {agents.length} current agent{agents.length === 1 ? "" : "s"}
					<span className="muted"> — otherwise only agents added from now on{mixed.length ? `; ${mixed.length} already use${mixed.length === 1 ? "s" : ""} a different model` : ""}</span>
				</span>
			</label>
			<div className="row" style={{ justifyContent: "flex-end" }}>
				<button className="btn ghost small" onClick={onClose}>
					Cancel
				</button>
				<button className="btn primary small" disabled={busy || (!all && model.provider === mission.model.provider && model.modelId === mission.model.modelId)} onClick={save}>
					Save
				</button>
			</div>
			<div className="pm-hint muted">Set one agent's model in its drawer (click its tile). The lead can also pick a model per agent when it adds one.</div>
		</div>
	);
}

// ------------------------------------------------------------------ viewer tabs

function Overview({ ws, mission, live, questions, canEdit, onOpenAgent }: { ws: Workspace; mission: MissionMeta; live: ReturnType<typeof useMission>; questions: Question[]; canEdit: boolean; onOpenAgent: (k: string) => void }) {
	const { state } = live;
	// What the feed shows. Agent-to-agent messages are the bulk of a long mission's activity and the least of
	// the user's business, so they are off by default and one click away.
	const [peer, setPeer] = useState(false);
	const [filter, setFilter] = useState<"all" | "work" | "you" | "problems">("all");
	const isWork = (k: string) => k === "publish" || k === "stage" || k === "team";
	// Missions from before `peer` existed logged agent-to-agent messages the same way they log everything else;
	// they read the same ("A → B: …"), so the filter recognises them too rather than showing three weeks of noise.
	const isPeer = (a: { peer?: boolean; kind: string; text: string }) => !!a.peer || (a.kind === "message" && a.text.includes("→"));
	const activity = [...state.activity]
		.reverse()
		.filter((a) => (peer || !isPeer(a)) && (filter === "all" || (filter === "work" ? isWork(a.kind) : filter === "you" ? a.kind === "question" || a.kind === "user" : a.kind === "error")));
	const hidden = state.activity.filter((a) => isPeer(a) && !peer).length;
	return (
		<div className="ov">
			<blockquote className="ov-goal">
				<div className="label">Goal</div>
				{mission.goal}
			</blockquote>
			{(["requirements", "design"] as GateName[])
				.filter((g) => state.gates?.[g]?.status === "pending")
				.map((g) => (
					<a key={g} className="ov-gate" href={missionHref(ws.id, mission.id, g)}>
						<i />
						<span>
							<b>The {g} {g === "design" ? "is" : "are"} waiting for your approval.</b>{" "}
							{state.gates![g]!.items?.length
								? `${state.gates![g]!.items!.length} point${state.gates![g]!.items!.length === 1 ? "" : "s"} to settle${state.gates![g]!.items!.length > 1 ? " — each one on its own" : ""}.`
								: state.gates![g]!.summary
									? `${state.gates![g]!.summary!.replace(/[*`#>]/g, "").slice(0, 160)}${state.gates![g]!.summary!.length > 160 ? "…" : ""}`
									: ""}
						</span>
						<span className="ov-gate-go">Review →</span>
					</a>
				))}
			{(live.backlog.approval.status === "pending" || !!live.backlog.pendingReview?.items.length) && <BacklogReviewCard ws={ws} mission={mission} backlog={live.backlog} />}
			<Readiness questions={questions} />
			{questions.length > 0 && (
				<div className="ov-questions">
					{questions.map((q) => (
						<QuestionCard key={q.id} ws={ws} missionId={mission.id} q={q} agent={state.agents[q.agent]} canEdit={canEdit} onOpen={() => onOpenAgent(q.agent)} />
					))}
				</div>
			)}
			{live.backlog.build?.retro && <RetroCard ws={ws.id} missionId={mission.id} path={live.backlog.build.retro} tick={live.repoTick} />}
			<div className="ov-activity">
				<div className="ov-activity-head">
					<span className="label">Activity</span>
					<div className="ov-filters" role="group" aria-label="Filter activity">
						{(["all", "work", "you", "problems"] as const).map((f) => (
							<button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)} aria-pressed={filter === f}>
								{f === "all" ? "Everything" : f === "work" ? "Work" : f === "you" ? "Needs you" : "Problems"}
							</button>
						))}
						<button className={peer ? "on" : ""} onClick={() => setPeer(!peer)} aria-pressed={peer} title="Messages the agents send each other">
							Agent talk{hidden ? ` (${hidden})` : ""}
						</button>
					</div>
				</div>
				{!activity.length && <p className="muted ov-empty-activity">Nothing here{filter !== "all" || !peer ? " with this filter" : " yet"}.</p>}
				<ol>
					{activity.map((a, i) => {
						const ag = a.agent ? state.agents[a.agent] : undefined;
						return (
							<li key={`${a.at}-${i}`} className={`act-${a.kind}`}>
								<span className="act-dot" style={{ background: ag ? roleColor(ag) : "var(--line-2)" }} />
								<span className="act-text">{a.text}</span>
								<span className="act-at mono">{timeAgo(a.at)}</span>
							</li>
						);
					})}
				</ol>
			</div>
		</div>
	);
}

/** Approve or send back the requirements or the design (M2). */
function GateBar({ ws, missionId, gate, g, hasGates, canEdit, blockers, docText }: { ws: string; missionId: string; gate: GateName; g?: DocGate; hasGates: boolean; canEdit: boolean; blockers: number; docText?: string }) {
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	// Only a request with no items needs typing: with items, "Request changes" sends them as they are.
	const [writing, setWriting] = useState(false);
	const [note, setNote] = useState("");
	// Verdicts clicked before the server answers, so a checklist of twelve doesn't feel sticky.
	const [local, setLocal] = useState<Record<string, GateReview>>({});
	if (!hasGates) return null;
	const label = gate === "requirements" ? "Requirements" : "Design";
	const act = async (what: "approve" | "changes", comment?: string) => {
		setBusy(true);
		setErr("");
		try {
			await api.post(`/api/w/${ws}/missions/${missionId}/gates/${gate}/${what}`, comment ? { comment } : undefined);
			setWriting(false);
			setNote("");
		} catch (e: any) {
			setErr(e.message);
		} finally {
			setBusy(false);
		}
	};
	const review = { ...(g?.reviews ?? {}), ...local };
	const items = g?.items ?? [];
	const flagged = items.filter((it) => review[it.id]?.verdict === "changes");
	// Ticking "Looks right" is the only thing that keeps an item out of the change request.
	const open = items.filter((it) => review[it.id]?.verdict !== "ok");
	const verdict = async (id: string, v?: "ok" | "changes", note?: string) => {
		setErr("");
		const previous = local[id];
		setLocal((l) => ({ ...l, [id]: v ? { verdict: v, ...(v === "changes" && note ? { note } : {}), by: "", at: Date.now() } : (undefined as any) }));
		try {
			await api.post(`/api/w/${ws}/missions/${missionId}/gates/${gate}/review`, { item: id, verdict: v ?? "clear", note });
		} catch (e: any) {
			setLocal((l) => ({ ...l, [id]: previous as any }));
			setErr(e.message);
		}
	};
	if (!g) return <div className="gate-bar idle">{label}: not submitted for your approval yet. The lead asks when they're ready.</div>;
	if (g.status === "approved")
		return (
			<div className="gate-bar ok">
				<b>✓ {label} approved</b> by {g.decidedBy} {g.decidedAt ? timeAgo(g.decidedAt) : ""}
				{g.comment && <span className="muted"> · “{g.comment}”</span>}
			</div>
		);
	if (g.status === "changes")
		return (
			<div className="gate-bar changes">
				<b>Changes requested</b> by {g.decidedBy}: “{g.comment}” <span className="muted">· the team is revising</span>
			</div>
		);
	// The lead can paste its whole document into the request; the checklist is what matters, so it comes first
	// and the prose is one line to unfold.
	const longSummary = (g.summary ?? "").length > 320;
	return (
		<div className="gate-bar pending">
			<div className="gate-head">
				<b>{label}: waiting for your approval</b>
				<span className="muted">
					· {g.requestedBy} {g.requestedAt ? timeAgo(g.requestedAt) : ""}
					{g.commit ? ` · main @ ${g.commit}` : ""}
				</span>
			</div>
			{blockers > 0 && <div className="gate-block">Not ready: {blockers} blocking question{blockers === 1 ? " is" : "s are"} open on the Overview tab.</div>}
			{items.length > 0 ? (
				<ReviewChecklist items={items} reviews={review} disabled={!canEdit || busy} onVerdict={verdict} what="The document is on the tab around this card." headings={outline(docText ?? "")} />
			) : (
				g.summary && (
					<div className="gate-summary">
						<Markdown text={g.summary} />
					</div>
				)
			)}
			{g.summary && items.length > 0 && (
				<details className="gate-request" open={!longSummary}>
					<summary>{longSummary ? "What the lead said about it" : "What the lead said about it"}</summary>
					<div className="gate-summary">
						<Markdown text={g.summary} />
					</div>
				</details>
			)}
			{canEdit && (
				<div className="gate-foot">
					<span className="muted">{items.length ? reviewFootNote(items, review) : ""}</span>
					<div className="gate-actions">
						<button
							className="btn small"
							disabled={busy}
							onClick={() => {
								const notes = items.length ? changesFromFlags(items, review) : "";
								if (notes) act("changes", notes);
								else setWriting(true);
							}}
							title={flagged.length ? "Sends the items you flagged, with your notes" : "Say what should change — or flag items above and send those"}
						>
							{flagged.length ? `Send ${flagged.length} change${flagged.length === 1 ? "" : "s"}` : "Request changes"}
						</button>
						<button className="btn primary small" disabled={busy || blockers > 0 || flagged.length > 0} title={flagged.length ? "You flagged items above: send those to the team, or mark them as fine" : blockers ? "Blocking questions are open (Overview)" : undefined} onClick={() => act("approve")}>
							Approve {gate}
						</button>
					</div>
				</div>
			)}
			{writing && (
				<form
					className="gate-changes"
					onSubmit={(e) => {
						e.preventDefault();
						if (note.trim()) act("changes", note.trim());
					}}
				>
					<textarea className="input" rows={4} autoFocus placeholder={`What should change in the ${gate}?`} value={note} onChange={(e) => setNote(e.target.value)} />
					<div className="row" style={{ justifyContent: "flex-end" }}>
						<button type="button" className="btn ghost small" onClick={() => setWriting(false)}>
							Cancel
						</button>
						<button className="btn primary small" disabled={busy || !note.trim()}>
							Send to the team
						</button>
					</div>
				</form>
			)}
			{err && <div className="err">{err}</div>}
		</div>
	);
}

/** Add an agent to a running mission: the same roles the lead can pick, with the brief written by hand. */
function AddAgentDialog({ ws, missionId, onClose }: { ws: Workspace; missionId: string; onClose: () => void }) {
	const [roles, setRoles] = useState<{ id: string; title: string; summary: string }[]>([]);
	const [role, setRole] = useState("worker");
	const [name, setName] = useState("");
	const [brief, setBrief] = useState("");
	const [start, setStart] = useState(true);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	useEffect(() => {
		api.get(`/api/w/${ws.id}/mission-roles`).then((r) => setRoles(r.roles)).catch(() => setRoles([]));
	}, [ws.id]);
	const chosen = roles.find((r) => r.id === role);
	const add = async () => {
		setBusy(true);
		setErr("");
		try {
			await api.post(`/api/w/${ws.id}/missions/${missionId}/agents`, { role, title: chosen?.title, name: name || undefined, brief, start });
			onClose();
		} catch (e: any) {
			setErr(e.message);
			setBusy(false);
		}
	};
	return (
		<Dialog onClose={onClose} className="np-dialog">
			<h2>Add an agent</h2>
			<p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
				It joins with its own conversation, its own git worktree and the role's instructions. The brief is everything it knows: what to do, where, and who to report to — agents can't see the mission's other conversations.
			</p>
			<label className="label">Role</label>
			<div className="role-chips">
				{roles.map((r) => (
					<button key={r.id} type="button" className={role === r.id ? "on" : ""} onClick={() => setRole(r.id)} title={r.summary}>
						{r.title}
					</button>
				))}
			</div>
			{chosen && <p className="muted" style={{ fontSize: 12.5, margin: "6px 0 0" }}>{chosen.summary}</p>}
			<div className="row" style={{ gap: 10, marginTop: 10 }}>
				<div className="grow">
					<label className="label">Name (optional)</label>
					<input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={chosen?.title ?? "from the role"} maxLength={40} />
				</div>
				<label className="np-check" title="Brief it now; uncheck to add it quietly and message it later">
					<input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} /> Start it now
				</label>
			</div>
			<label className="label" style={{ marginTop: 10 }}>
				Brief
			</label>
			<textarea className="input" rows={5} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder={"What this agent should do, in this mission's terms. e.g. \"Review every task the developers hand in against docs/design.md; run the test command; send back concrete notes.\""} />
			{err && <div className="err">{err}</div>}
			<div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
				<button className="btn ghost" onClick={onClose}>
					Cancel
				</button>
				<button className="btn primary" disabled={busy || brief.trim().length < 10} onClick={add}>
					{busy ? "Adding…" : "Add agent"}
				</button>
			</div>
		</Dialog>
	);
}

/** The latest build's retrospective (facts by outpost, lessons by the lead). */
function RetroCard({ ws, missionId, path, tick }: { ws: string; missionId: string; path: string; tick: number }) {
	const file = useRepoFile(ws, missionId, path, tick);
	const waiting = !!file?.text && /_Waiting for the lead._/.test(file.text);
	return (
		<details className="ov-retro">
			<summary>
				<span className="label">Retrospective</span> <span className="mono muted">{path}</span>
				{waiting && <span className="muted"> · lessons pending</span>}
			</summary>
			{file?.text ? <Markdown text={file.text} /> : <div className="muted">Loading…</div>}
		</details>
	);
}

/** Whether the team may be approved to build: not while a blocking question is open. */
/** The backlog asks for approval the same way the documents do: say it here, settle it on the Backlog tab. */
function BacklogReviewCard({ ws, mission, backlog }: { ws: Workspace; mission: MissionMeta; backlog: Backlog }) {
	const a = backlog.approval;
	const pending = a.status === "pending";
	const review = pending ? { items: a.items ?? [], reviews: a.reviews ?? {} } : { items: backlog.pendingReview?.items ?? [], reviews: backlog.pendingReview?.reviews ?? {} };
	const settled = review.items.filter((it) => review.reviews[it.id]?.verdict === "ok").length;
	const flagged = review.items.filter((it) => review.reviews[it.id]?.verdict === "changes").length;
	const said = pending ? a.summary : backlog.pendingRequest?.summary;
	const n = review.items.length;
	return (
		<a className="ov-gate" href={missionHref(ws.id, mission.id, "backlog")}>
			<i />
			<span>
				<b>{pending ? "The backlog is waiting for your approval." : `${n || "New"} item${n === 1 ? "" : "s"} added after approval ${n === 1 ? "is" : "are"} waiting for you.`}</b>{" "}
				{n
					? `${n} decision${n === 1 ? "" : "s"} to settle${settled ? ` · ${settled} looked at` : ""}${flagged ? ` · ${flagged} flagged` : ""}.`
					: said
						? `${said.replace(/[*`#>]/g, "").slice(0, 160)}${said.length > 160 ? "…" : ""}`
						: ""}
			</span>
			<span className="ov-gate-go">Review →</span>
		</a>
	);
}

function Readiness({ questions }: { questions: Question[] }) {
	const blocking = questions.filter(isBlocking).length;
	const other = questions.length - blocking;
	if (!questions.length) return null;
	return (
		<div className={`ov-ready ${blocking ? "no" : "yes"}`}>
			<i />
			{blocking ? (
				<span>
					<b>Not ready to build:</b> {blocking} blocking question{blocking === 1 ? "" : "s"} open. Nothing can be approved until {blocking === 1 ? "it's" : "they're"} answered or dismissed.
				</span>
			) : (
				<span>
					<b>No blocking questions.</b> {other} non-blocking question{other === 1 ? "" : "s"} open; the team works on its stated assumption{other === 1 ? "" : "s"}.
				</span>
			)}
		</div>
	);
}

function QuestionCard({ ws, missionId, q, agent, canEdit, onOpen }: { ws: Workspace; missionId: string; q: Question; agent?: AgentRecord; canEdit: boolean; onOpen: () => void }) {
	const [answer, setAnswer] = useState("");
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const att = useAttachments(ws.id);
	const base = `/api/w/${ws.id}/missions/${missionId}`;
	const blocking = isBlocking(q);
	const run = async (work: () => Promise<unknown>) => {
		setBusy(true);
		setErr("");
		try {
			await work();
		} catch (e: any) {
			setErr(e.message);
		} finally {
			setBusy(false);
		}
	};
	const send = (text: string) =>
		run(async () => {
			await api.post(`${base}/agents/${q.agent}/messages`, { text, files: att.ids(), questionId: q.id });
			setAnswer("");
			att.clear();
		});
	const hasFiles = att.ids().length > 0;
	return (
		<div className={`q-card ${blocking ? "blocking" : "nonblocking"}`} style={{ ["--role" as any]: agent ? roleColor(agent) : "var(--signal)" }}>
			<div className="q-who">
				<span className="at-glyph">{initials(agent?.name ?? "?")}</span>
				<b>{agent?.name ?? q.agent}</b> {blocking ? "needs your answer" : "asks (meanwhile it keeps going)"}
				<span className={`q-flag ${blocking ? "blocking" : "nonblocking"}`} title={blocking ? "The agent waits for your answer, and nothing can be approved to build until it's answered" : "The agent continues on its assumption"}>
					{blocking ? "Blocking" : "Non-blocking"}
				</span>
				<span className="mono muted">· {timeAgo(q.at)}</span>
				<button className="btn ghost small" onClick={onOpen} style={{ marginLeft: "auto" }}>
					Open transcript
				</button>
			</div>
			<Markdown text={q.text} />
			{!blocking && q.assumption && (
				<div className="q-assume">
					<span className="label">Assuming</span> {q.assumption}
				</div>
			)}
			{canEdit && (
				<form
					className="q-answer"
					{...dropFiles(att)}
					onSubmit={(e) => {
						e.preventDefault();
						if (answer.trim() || hasFiles) send(answer.trim());
					}}
				>
					<textarea rows={2} className="input" placeholder="Your answer… (paste or drop files to attach)" value={answer} onChange={(e) => setAnswer(e.target.value)} onPaste={(e) => pasteInto(e, att)} />
					<AttachmentTray att={att} />
					<div className="row">
						<button type="button" className="btn small" disabled={busy || att.uploading} onClick={() => send(answer.trim() ? `Approved. ${answer.trim()}` : "Approved. Go ahead.")} title={answer.trim() ? "Approve, with your note and any attached files" : "Approve"}>
							Approve
						</button>
						<AttachButton att={att} label="📎 Attach" />
						<button type="button" className="btn ghost small" disabled={busy} onClick={() => run(() => api.patch(`${base}/questions/${q.id}`, { blocking: !blocking }))} title={blocking ? "Let the agent continue on its best assumption" : "Make the agent wait for your answer, and hold approvals"}>
							{blocking ? "Not blocking" : "Make blocking"}
						</button>
						<button
							type="button"
							className="btn ghost small"
							disabled={busy}
							onClick={() => run(() => api.post(`${base}/questions/${q.id}/dismiss`, { note: answer.trim() || undefined }))}
							title="Close it without an answer; the agent proceeds on its own judgement (your text, if any, goes along as a note)"
						>
							Dismiss
						</button>
						<span className="grow" />
						{err && <span className="err">{err}</span>}
						<button className="btn primary small" disabled={busy || att.uploading || (!answer.trim() && !hasFiles)}>
							Send answer
						</button>
					</div>
				</form>
			)}
		</div>
	);
}

function useRepoFile(ws: string, missionId: string, path: string | undefined, tick: number) {
	const [file, setFile] = useState<{ text?: string; binary?: boolean; size: number } | null | undefined>(undefined);
	useEffect(() => {
		if (!path) return setFile(undefined);
		let live = true;
		api.get(`/api/w/${ws}/missions/${missionId}/file?path=${encodeURIComponent(path)}`).then(
			(f) => live && setFile(f),
			() => live && setFile(null),
		);
		return () => {
			live = false;
		};
	}, [ws, missionId, path, tick]);
	return file;
}

function useRepoFiles(ws: string, missionId: string, tick: number) {
	const [files, setFiles] = useState<string[]>();
	useEffect(() => {
		let live = true;
		api.get(`/api/w/${ws}/missions/${missionId}/files`).then((r) => live && setFiles(r.files), () => live && setFiles([]));
		return () => {
			live = false;
		};
	}, [ws, missionId, tick]);
	return files;
}

function DocTab({ ws, missionId, path, tick, empty, before }: { ws: string; missionId: string; path: string; tick: number; empty: string; before?: (text: string) => React.ReactNode }) {
	const file = useRepoFile(ws, missionId, path, tick);
	const entries = useMemo(() => (file?.text ? outline(file.text) : []), [file?.text]);
	const words = useMemo(() => (file?.text ? wordCount(file.text) : 0), [file?.text]);
	if (file === undefined) return <div className="muted pad">Loading…</div>;
	if (file === null || !file.text)
		return (
			<>
				{before && <div className="doc doc-before">{before("")}</div>}
				<Placeholder icon="✎" title={path} text={empty} />
			</>
		);
	return (
		<article className="doc">
			{before?.(file.text)}
			<div className="doc-path mono">
				{path} · on main · {words.toLocaleString()} words
				{words > 2500 && <span className="doc-long"> · long: the outline on the right is the way in</span>}
			</div>
			<div className="doc-split">
				<div className="doc-body">
					<Markdown text={file.text} />
				</div>
				{entries.length > 2 && (
					<nav className="doc-toc" aria-label={`Contents of ${path}`}>
						<div className="label">Contents</div>
						<ol>
							{entries.map((e) => (
								<li key={e.index} className={`lv${e.level}`}>
									<a
										href={`#${path}#${e.index}`}
										onClick={(ev) => {
											ev.preventDefault();
											jumpToHeading(e.index);
										}}
									>
										{e.text}
									</a>
								</li>
							))}
						</ol>
					</nav>
				)}
			</div>
		</article>
	);
}

/** The user's attachments as one compact strip: what the requirements were written from. */
function AttachmentStrip({ wsId, attachments }: { wsId: string; attachments: AttachmentRecord[] }) {
	if (!attachments.length) return null;
	return (
		<div className="att-strip">
			<span className="label">Attachments</span>
			{attachments.map((a) => (
				<a key={a.name} className="att-chip" href={fileUrl(wsId, a.fileId, /^image\/|^text\/|pdf$/.test(a.mime))} target="_blank" rel="noreferrer" title={`${a.original} · ${a.mime} · ${formatBytes(a.size)} · added by ${a.by}`}>
					{/^image\/(png|jpeg|gif|webp)$/.test(a.mime) ? <img src={fileUrl(wsId, a.fileId, true)} alt="" /> : <span className="att-ext">{(/\.([a-z0-9]{1,5})$/i.exec(a.name)?.[1] ?? "file").toUpperCase()}</span>}
					<span className="att-name">{a.name}</span>
					<span className="att-size mono">{formatBytes(a.size)}</span>
				</a>
			))}
			<span className="att-note muted">kept outside the repo · read by the team</span>
		</div>
	);
}

function DecisionsTab({ ws, missionId, tick }: { ws: string; missionId: string; tick: number }) {
	const files = useRepoFiles(ws, missionId, tick);
	const records = useMemo(() => (files ?? []).filter((f) => /^docs\/decisions\/.+\.md$/i.test(f)).sort(), [files]);
	const [sel, setSel] = useState<string>();
	const path = sel && records.includes(sel) ? sel : records.at(-1);
	const file = useRepoFile(ws, missionId, path, tick);
	if (!files) return <div className="muted pad">Loading…</div>;
	if (!records.length) return <Placeholder icon="⚖" title="Decision records" text="Every significant choice (stack, architecture, trade-offs) is recorded in docs/decisions/ and shows up here." />;
	return (
		<div className="dr">
			<div className="dr-list">
				{records.map((f) => {
					const base = f.replace(/^docs\/decisions\//, "").replace(/\.md$/i, "");
					const [, num, slug] = /^(\d+)-?(.*)$/.exec(base) ?? [, "", base];
					return (
						<button key={f} className={f === path ? "on" : ""} onClick={() => setSel(f)} title={f}>
							<span className="mono">{num}</span> {(slug ?? base).replace(/-/g, " ")}
						</button>
					);
				})}
			</div>
			{file?.text ? (
				<article className="doc">
					<div className="doc-path mono">{path} · on main</div>
					<Markdown text={file.text} />
				</article>
			) : (
				<div className="muted pad">Loading…</div>
			)}
		</div>
	);
}

function WireframesTab({ ws, missionId, tick }: { ws: string; missionId: string; tick: number }) {
	const files = useRepoFiles(ws, missionId, tick);
	const frames = useMemo(() => (files ?? []).filter((f) => /^docs\/wireframes\/.+\.html?$/i.test(f)), [files]);
	const [sel, setSel] = useState<string>();
	const path = sel && frames.includes(sel) ? sel : frames[0];
	const file = useRepoFile(ws, missionId, path, tick);
	if (!files) return <div className="muted pad">Loading…</div>;
	if (!frames.length) return <Placeholder icon="▭" title="Wireframes" text="Screens drawn as HTML in docs/wireframes/ show up here." />;
	return (
		<div className="wf">
			<div className="wf-list">
				{frames.map((f) => (
					<button key={f} className={f === path ? "on" : ""} onClick={() => setSel(f)}>
						{f.replace(/^docs\/wireframes\//, "").replace(/\.html?$/i, "")}
					</button>
				))}
			</div>
			{/* Agent-written HTML: sandboxed, no same-origin, so it can't reach outpost. */}
			{file?.text ? <iframe className="wf-frame" sandbox="allow-scripts" srcDoc={file.text} title={path} /> : <div className="muted pad">Loading…</div>}
		</div>
	);
}

type TreeNode = { name: string; path: string; dir: boolean; children: TreeNode[] };

function buildTree(files: string[]): TreeNode[] {
	const root: TreeNode = { name: "", path: "", dir: true, children: [] };
	for (const f of files) {
		let node = root;
		const parts = f.split("/");
		parts.forEach((part, i) => {
			const path = parts.slice(0, i + 1).join("/");
			const dir = i < parts.length - 1;
			let child = node.children.find((c) => c.name === part && c.dir === dir);
			if (!child) node.children.push((child = { name: part, path, dir, children: [] }));
			node = child;
		});
	}
	const sort = (n: TreeNode) => {
		n.children.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
		n.children.forEach(sort);
	};
	sort(root);
	return root.children;
}

/** main's files as a collapsible tree; top-level folders start open. */
function RepoTree({ files, selected, onSelect }: { files: string[]; selected?: string; onSelect: (path: string) => void }) {
	const tree = useMemo(() => buildTree(files), [files]);
	const [open, setOpen] = useState<Set<string>>(() => new Set(["app", "docs"]));
	// Reveal the selected file's folders.
	useEffect(() => {
		if (!selected) return;
		const parts = selected.split("/").slice(0, -1);
		setOpen((s) => new Set([...s, ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))]));
	}, [selected]);
	const toggle = (path: string) =>
		setOpen((s) => {
			const n = new Set(s);
			if (!n.delete(path)) n.add(path);
			return n;
		});
	const rows: React.ReactNode[] = [];
	const walk = (nodes: TreeNode[], depth: number) => {
		for (const n of nodes) {
			const isOpen = open.has(n.path);
			rows.push(
				<button
					key={`${n.dir ? "d" : "f"}:${n.path}`}
					className={`rt-row ${n.dir ? "rt-dir" : "rt-file"} ${n.path === selected ? "on" : ""}`}
					style={{ paddingLeft: 8 + depth * 14 }}
					onClick={() => (n.dir ? toggle(n.path) : onSelect(n.path))}
					title={n.path}
					aria-expanded={n.dir ? isOpen : undefined}
				>
					<span className="rt-caret" aria-hidden>
						{n.dir ? (isOpen ? "▾" : "▸") : ""}
					</span>
					<span className="rt-name">{n.dir ? `${n.name}/` : n.name}</span>
					{n.dir && !isOpen && <span className="rt-count">{countFiles(n)}</span>}
				</button>,
			);
			if (n.dir && isOpen) walk(n.children, depth + 1);
		}
	};
	walk(tree, 0);
	return <div className="rt">{rows.length ? rows : <div className="muted" style={{ padding: 8, fontSize: 13 }}>No files yet</div>}</div>;
}

const countFiles = (n: TreeNode): number => (n.dir ? n.children.reduce((a, c) => a + countFiles(c), 0) : 1);

function RepoTab({ ws, missionId, tick }: { ws: string; missionId: string; tick: number }) {
	const files = useRepoFiles(ws, missionId, tick);
	const [sel, setSel] = useState<string>();
	const file = useRepoFile(ws, missionId, sel, tick);
	const [log, setLog] = useState<{ hash: string; subject: string; at: number; files: number }[]>([]);
	useEffect(() => {
		api.get(`/api/w/${ws}/missions/${missionId}/log`).then((r) => setLog(r.log), () => {});
	}, [ws, missionId, tick]);
	return (
		<div className="repo">
			<div className="repo-files">
				<div className="rt-head">
					<span className="label">Files on main</span>
					{sel && (
						<button className="rt-history" onClick={() => setSel(undefined)}>
							History
						</button>
					)}
				</div>
				<RepoTree files={(files ?? []).filter((f) => !f.endsWith(".gitkeep"))} selected={sel} onSelect={setSel} />
			</div>
			<div className="repo-view">
				{sel ? (
					file === undefined ? (
						<div className="muted pad">Loading…</div>
					) : file?.text !== undefined ? (
						/\.md$/i.test(sel) ? (
							<article className="doc">
								<Markdown text={file.text} />
							</article>
						) : (
							<pre className="repo-code">{file.text}</pre>
						)
					) : (
						<div className="muted pad">{file ? `Binary file, ${file.size} bytes` : "Not found"}</div>
					)
				) : (
					<div className="repo-log">
						<div className="label">History of main</div>
						{log.map((c) => (
							<div key={c.hash} className="commit">
								<span className="mono">{c.hash}</span>
								<span className="grow">{c.subject}</span>
								<span className="mono muted">
									{c.files ? `${c.files} file${c.files === 1 ? "" : "s"} · ` : ""}
									{timeAgo(c.at)}
								</span>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

function Placeholder({ icon, title, text }: { icon: string; title: string; text: string }) {
	return (
		<div className="ph-empty">
			<div className="ph-icon">{icon}</div>
			<div className="ph-etitle">{title}</div>
			<p>{text}</p>
		</div>
	);
}

// ------------------------------------------------------------------ new mission

export function NewMissionDialog({ ws, models, picker, defaultModel, onClose }: { ws: Workspace; models: ModelInfo[]; picker: ModelPicker; defaultModel?: ModelRef; onClose: () => void }) {
	// Real models only; the offline demo model just in case nothing else is configured.
	const real = models.filter((m) => pickerShows(picker, m) && m.provider !== "outpost-demo");
	const shown = real.length ? real : models.filter((m) => m.provider === "outpost-demo");
	const initial = defaultModel && shown.some((m) => m.provider === defaultModel.provider && m.id === defaultModel.modelId) ? `${defaultModel.provider}/${defaultModel.modelId}` : shown[0] ? `${shown[0].provider}/${shown[0].id}` : "";
	const [goal, setGoal] = useState("");
	const att = useAttachments(ws.id);
	const [name, setName] = useState("");
	const [model, setModel] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState("");
	const create = async () => {
		setBusy(true);
		setErr("");
		try {
			const [provider, ...rest] = model.split("/");
			const r = await api.post(`/api/w/${ws.id}/missions`, { goal, name: name || undefined, model: model ? { provider, modelId: rest.join("/") } : undefined, files: att.ids() });
			onClose();
			navigate(missionHref(ws.id, r.mission.id));
		} catch (e: any) {
			setErr(e.message);
			setBusy(false);
		}
	};
	return (
		<Dialog onClose={onClose} className="np-dialog">
			<h2>New mission</h2>
			<p className="muted" style={{ margin: "0 0 14px", fontSize: 13.5 }}>
				Describe what you want built. A lead agent forms a team; you approve the requirements and the backlog, then the team builds it in a new git repo while you watch.
			</p>
			<label className="label">Goal</label>
			<div {...dropFiles(att)}>
			<textarea
				className="input"
				rows={5}
				autoFocus
				value={goal}
				onChange={(e) => setGoal(e.target.value)}
				onPaste={(e) => pasteInto(e, att)}
				placeholder={"e.g. A web app for booking our 6 meeting rooms: see free slots for today and the week, book with one click, cancel your own bookings. Sign-in with a simple name is fine."}
			/>
			<AttachmentTray att={att} />
			<div className="np-attach">
				<AttachButton att={att} className="btn small" label="📎 Attach files" />
				<span className="muted">Specs, mockups, screenshots, data — any format. Kept with the mission (outside the git repo) for the whole team to read.</span>
			</div>
			</div>
			<div className="row" style={{ gap: 10, marginTop: 10 }}>
				<div className="grow">
					<label className="label">Name (optional)</label>
					<input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="from the goal" maxLength={80} />
				</div>
				<div className="grow">
					<label className="label">Model for the team</label>
					<select className="input" value={model} onChange={(e) => setModel(e.target.value)}>
						{shown.map((m) => (
							<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
								{m.provider} · {m.name}
							</option>
						))}
					</select>
				</div>
			</div>
			{!real.length && <div className="np-warn">No model provider is configured, so the team can only use the offline demo model, which can't do real work. Add a key under Settings → Model providers.</div>}
			<div className="np-warn">Agents run shell commands on this machine, inside the mission's folder in the Outpost data directory.</div>
			{err && <div className="err">{err}</div>}
			<div className="row" style={{ justifyContent: "flex-end", marginTop: 14 }}>
				<button className="btn ghost" onClick={onClose}>
					Cancel
				</button>
				<button className="btn primary" disabled={busy || att.uploading || goal.trim().length < 8 || !model} onClick={create}>
					{busy ? "Starting…" : "Start mission"}
				</button>
			</div>
		</Dialog>
	);
}
