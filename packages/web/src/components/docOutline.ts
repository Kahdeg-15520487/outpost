/**
 * Reading a mission document on the page it is reviewed on.
 *
 * The documents a team writes run to thousands of words, so the tab needs a way in that isn't "scroll": an
 * outline built from the Markdown's own headings, and a word count that says how big the thing is. Nothing here
 * parses Markdown properly — it reads the heading lines exactly as `Markdown` will render them (h2..h4, h1 being
 * the document title), so an outline entry can be matched to the element the browser drew.
 */

export type OutlineEntry = { level: number; text: string; index: number };

/** Headings the outline offers, in document order, with the index of the element they render as. */
export function outline(markdown: string): OutlineEntry[] {
	const out: OutlineEntry[] = [];
	let fenced = false;
	for (const raw of markdown.split("\n")) {
		const line = raw.replace(/\r$/, "");
		if (/^\s*(```|~~~)/.test(line)) {
			fenced = !fenced;
			continue;
		}
		if (fenced) continue;
		const m = /^(#{2,4})\s+(.+?)\s*#*\s*$/.exec(line);
		if (!m) continue;
		out.push({ level: m[1]!.length, text: m[2]!.replace(/[*`_]/g, "").trim(), index: out.length });
	}
	return out;
}

export const wordCount = (markdown: string) => (markdown.match(/[^\s#*-]+/g) ?? []).length;

const norm = (s: string) =>
	s
		.toLowerCase()
		.replace(/[`*_#>:\u2014\u2013-]/g, " ")
		.replace(/\s+/g, " ")
		.trim();

/**
 * The heading an item is about, if there is one: the item's title appears in a heading, or the heading in it.
 * Short titles ("R2", "Scope") would match half the document, so they have to be long enough to mean something.
 */
export function headingFor(title: string, entries: OutlineEntry[], section?: string): OutlineEntry | undefined {
	// An item that names its section is exact: the lead knows which heading it means, so don't guess.
	if (section) {
		const want = norm(section);
		const exact = entries.find((e) => norm(e.text) === want) ?? entries.find((e) => norm(e.text).includes(want));
		if (exact) return exact;
	}
	const t = norm(title);
	if (t.length < 8) return undefined;
	const words = t.split(" ").filter((w) => w.length > 3);
	let best: { e: OutlineEntry; score: number } | undefined;
	for (const e of entries) {
		const h = norm(e.text);
		let score = 0;
		if (h && t.includes(h) && h.length >= 8) score = h.length;
		else if (h.includes(t)) score = t.length;
		else if (words.length) {
			const hits = words.filter((w) => h.includes(w)).length;
			score = hits >= Math.ceil(words.length * 0.75) ? hits : 0;
		}
		if (score && (!best || score > best.score)) best = { e, score };
	}
	return best?.e;
}

/** Scroll the n-th rendered heading of the document into view (the order `outline` counted in). */
export function jumpToHeading(index: number) {
	const el = document.querySelectorAll<HTMLElement>(".doc-body h2, .doc-body h3, .doc-body h4")[index];
	el?.scrollIntoView({ block: "start", behavior: "smooth" });
	el?.animate?.([{ background: "rgba(124, 58, 237, .16)" }, { background: "transparent" }], { duration: 1200 });
}
