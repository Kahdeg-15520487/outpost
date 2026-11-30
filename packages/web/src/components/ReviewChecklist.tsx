import { useState } from "react";
import type { GateItem, GateReview } from "../api";
import { headingFor, jumpToHeading, type OutlineEntry } from "./docOutline";
import { Markdown } from "./bits";

/**
 * A review in pieces: one row per thing the user is being asked to settle, each with "looks right" or "change this",
 * and the count of how far along it is. The requirements, the design, the backlog and the items added after it all
 * ask the same question, so they ask it with the same card.
 */
export function ReviewChecklist({ items, reviews, disabled, onVerdict, what, headings }: { items: GateItem[]; reviews: Record<string, GateReview>; disabled: boolean; onVerdict: (id: string, verdict?: "ok" | "changes", note?: string) => void; what?: string; /** When the review is of a document on this tab: item titles can point at the section they are about. */ headings?: OutlineEntry[] }) {
	const settled = items.filter((it) => reviews[it.id]?.verdict === "ok").length;
	const flagged = items.filter((it) => reviews[it.id]?.verdict === "changes").length;
	return (
		<>
			<div className="gate-count">
				{settled} of {items.length} looked at{flagged ? ` · ${flagged} change${flagged === 1 ? "" : "s"} requested` : ""}
				<span className="muted"> — say what's fine and what isn't, then approve or send it back.{what ? ` ${what}` : ""}</span>
			</div>
			<ol className="gate-items">
				{items.map((it, i) => (
					<ReviewItem key={it.id} item={it} index={i} review={reviews[it.id]} disabled={disabled} onChange={onVerdict} heading={headings?.length ? headingFor(it.title, headings, it.section) : undefined} />
				))}
			</ol>
		</>
	);
}

/**
 * One decision point: fine, or it needs changing. The verdict is stored as it is clicked — a review of a long
 * document, or of a plan, is not something to lose on a reload — while the thing itself is decided once, at the
 * bottom, because a document on `main` is one file and a backlog is one plan.
 */
export function ReviewItem({ item, index, review, disabled, onChange, heading }: { item: GateItem; index: number; review?: GateReview; disabled: boolean; onChange: (id: string, verdict?: "ok" | "changes", note?: string) => void; heading?: OutlineEntry }) {
	const [note, setNote] = useState(review?.verdict === "changes" ? (review.note ?? "") : "");
	const saved = review?.note ?? "";
	const flagged = review?.verdict === "changes";
	return (
		<li className={`gri${review?.verdict === "ok" ? " ok" : ""}${flagged ? " changes" : ""}`}>
			<div className="gri-head">
				<span className="gri-n">{index + 1}</span>
				<span className="gri-title">
					{item.title}
					{heading && (
						<button type="button" className="gri-jump" onClick={() => jumpToHeading(heading.index!)} title={`Read “${heading.text}” in the document`}>
							§
						</button>
					)}
				</span>
				<span className="gri-acts">
					<button type="button" className={`btn tiny ghost${review?.verdict === "ok" ? " on" : ""}`} disabled={disabled} aria-pressed={review?.verdict === "ok"} title="This is fine" onClick={() => onChange(item.id, review?.verdict === "ok" ? undefined : "ok")}>
						✓ Looks right
					</button>
					<button type="button" className={`btn tiny ghost${flagged ? " on warn" : ""}`} disabled={disabled} aria-pressed={flagged} title="Say what should change" onClick={() => onChange(item.id, flagged ? undefined : "changes")}>
						✎ Change this
					</button>
				</span>
			</div>
			{item.detail && (
				<div className="gri-detail">
					<Markdown text={item.detail} />
				</div>
			)}
			{flagged && (
				<div className="gri-note">
					<textarea className="input" rows={2} placeholder="What should change?" value={note} onChange={(e) => setNote(e.target.value)} disabled={disabled} />
					<button type="button" className="btn tiny" disabled={disabled || note.trim() === saved} onClick={() => onChange(item.id, "changes", note.trim())}>
						Save note
					</button>
				</div>
			)}
		</li>
	);
}

/**
 * The line under the items in every review, in the same words everywhere: flagging an item holds Approve, and
 * "Request changes" sends the items you flagged (with your notes) — nothing else. Marking an item as fine is
 * optional; approving is how you say the rest reads well.
 */
export function reviewFootNote(items: GateItem[], reviews: Record<string, GateReview>) {
	const flagged = items.filter((it) => reviews[it.id]?.verdict === "changes").length;
	const settled = items.filter((it) => reviews[it.id]?.verdict === "ok").length;
	if (flagged) return `Approve is off until ${flagged} flagged item${flagged === 1 ? " is" : "s are"} fine or sent to the team. Request changes sends ${flagged === 1 ? "that item" : "those items"} and your notes.`;
	if (settled === items.length) return "Every item is marked as fine — approve when you're ready.";
	if (settled) return `Request changes sends only the items you flag${settled ? ` (${items.length - settled} left)` : ""}; nothing has to be ticked to approve.`;
	return "Nothing has to be ticked — flag what's wrong (Request changes sends just those), or approve the lot.";
}

/** What "Request changes" starts with: the items already flagged, so the note can just be refined. */
export function changesFromFlags(items: GateItem[], reviews: Record<string, GateReview>) {
	return items
		.filter((it) => reviews[it.id]?.verdict === "changes")
		.map((it) => `- **${it.title}**${reviews[it.id]?.note ? `: ${reviews[it.id]!.note}` : ""}`)
		.join("\n");
}
