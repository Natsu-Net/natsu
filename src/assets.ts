/**
 * The asset pipeline: chunking, minification and deduplication.
 *
 * Three things, and each one is a different kind of waste:
 *
 * 1. **Chunking.** A site's stylesheet is written for the whole site, and
 *    every page pays for all of it. Given the markup a page actually
 *    rendered, `uwu-template`'s analyser drops the rules that cannot match,
 *    and what is left is that page's own chunk. With `chunking: "families"`
 *    the sheet is instead cut once into a core and families that every page
 *    shares (`docs/css-chunks.md`).
 * 2. **Minification.** JavaScript goes through `Bun.build`, CSS through a
 *    deliberately dull minifier that removes only what is provably not
 *    needed.
 * 3. **Deduplication.** Two kinds. Shared code between script entry points
 *    becomes one chunk both of them import, which is `Bun.build`'s code
 *    splitting. And two pages whose markup needs the same rules produce
 *    byte-identical CSS, so they get one file and one cache entry — chunks
 *    are addressed by the hash of their contents, so that falls out rather
 *    than being arranged.
 *
 * Every chunk's name carries its hash, which is what makes a year-long
 * `immutable` cache safe: a changed file is a different URL.
 *
 *   const assets = new Assets({
 *     outDir: "public/_a",
 *     styles: { site: ["public/assets/css/site.css"] },
 *     scripts: { site: "public/assets/js/site.js" },
 *     rewrite: { "/assets/css/site.css": "site", "/assets/js/site.js": "site" },
 *   });
 *   await assets.build();
 *   app.use(assets.middleware());
 *
 * Templates keep the paths they already have; `rewrite` says which of them
 * the pipeline owns, and pages go out pointing at the chunks.
 *
 * With `navigate` on, the same middleware answers page navigations: a click
 * fetches only the head and the regions of the next page, cut from the page
 * this pipeline just pointed at its chunks (see `src/navigate.ts`).
 */

import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, brotliCompressSync, constants, gzip, gzipSync } from "node:zlib";
import {
	type CSSPartition,
	type DocumentProfile,
	type FamilyOptions,
	type PartitionReport,
	type ScriptClasses,
	type SelectorNeeds,
	chunksFor,
	familiesNeedingOnly,
	partitionCSS,
	profileDocument,
	segmentCSS,
	scriptClasses,
	selectorNames,
	selectorNeeds,
	shakeCSS,
	splitCSS,
} from "uwu-template/assets";
import { cssClasses, planClassNames, renameAndProfile, renameCSSClasses } from "uwu-template/assets/mangle";
import { minifyCSS } from "uwu-template/assets/minify";
import { rewriteScriptClasses } from "uwu-template/assets/script-classes";
import { mediaType, rewriteCssUrls } from "./assets/binary.ts";
import { blockMatcher } from "./assets/blocklist.ts";
import { buildChunkGraph, chunkManifest, chunksMeta } from "./assets/chunks.ts";
import type {
	AssetBody,
	AssetRule,
	BlockMatcher,
	BundleMeta,
	ChunkGraph,
	DiscoveredRef,
	DiscoverOptions,
	Discovery,
	FirstLoadOptions,
	HeldAsset,
	JsonValue,
	PrebuildResult,
	PrebuiltOptions,
	PrefetchChunksOptions,
	RemoteOptions,
	RemoteRef,
} from "./assets/contract.ts";
import { criticalPass, warmSignal } from "./assets/critical.ts";
import { discoverAssets } from "./assets/discover.ts";
import { headTagsOf, insertHeadTags, renderHeadTags } from "./assets/head.ts";
import { loadPrebuilt, optionsFingerprint, writePrebuilt } from "./assets/prebuilt.ts";
import { modulePreloads } from "./assets/preload.ts";
import { resolveRemote, withoutIntegrity } from "./assets/remote.ts";
import { addVary, negotiate } from "./compress.ts";
import { config } from "./config.ts";
import type { Context, Middleware } from "./context.ts";
import { log } from "./logger.ts";
import { scriptNonce, stylePolicy } from "./csp.ts";
import { LAZY_LOADER_HEAD, type NavigateOptions, Navigation, RUNTIME_ENTRY, isDocument } from "./navigate.ts";
import { type CachedPage, type Filled, filledOf } from "./page-cache.ts";
import { PWA_ENTRY, Pwa, type PwaOptions } from "./pwa.ts";
import { type PageShape, PageShapes } from "./page-shape.ts";

export interface AssetsOptions {
	/** Where built chunks are written. Created if it is not there. */
	outDir: string;
	/** URL prefix the chunks are served from. */
	publicPath?: string;
	/**
	 * Minify. Off in development by default, where a readable stack trace is
	 * worth more than the bytes. `{ styles, scripts }` turns each on alone.
	 */
	minify?: boolean | { styles?: boolean; scripts?: boolean };
	/**
	 * Module entry points, by name: the name is what `url()` takes.
	 *
	 * These are bundled together with code splitting, so a module two of them
	 * import ships once as a chunk both of them pull in.
	 */
	scripts?: Record<string, string>;
	/**
	 * Entry points for plain `<script src>` tags, by name.
	 *
	 * A classic script is not a module, so it cannot be handed an `import`,
	 * which is exactly what code splitting would give it. These are built one
	 * at a time as self-contained bundles: minified and hashed, never split.
	 */
	classicScripts?: Record<string, string>;
	/**
	 * Files served exactly as they are, by name, under a URL that carries
	 * their hash: vendor code that is already minified, where rebuilding it
	 * would risk the code and save nothing, but a year-long cache still pays.
	 */
	files?: Record<string, string>;
	/** Stylesheets, by name: the files are concatenated in order. */
	styles?: Record<string, string[]>;
	/**
	 * Selectors to keep in every chunk however the markup looks.
	 *
	 * A page's markup only shows what the server rendered, so anything a
	 * script adds later — `is-open`, `is-playing` — has to be named here or
	 * the rule that styles it is dropped as unreachable.
	 */
	safelist?: Array<string | RegExp>;
	/**
	 * Rename classes to short names in the stylesheets and in every page that
	 * goes out. `scripts` and `markup` are files or directories: every class
	 * a script names, builds from a fragment, or reads from an attribute
	 * keeps its name, because scripts are not rewritten. An entry starting
	 * with `!` leaves that path out. See
	 * `uwu-template/assets/mangle` for the rules.
	 */
	mangle?: {
		scripts?: string[];
		markup?: string[];
		keep?: Array<string | RegExp>;
		literals?: boolean;
		readable?: boolean;
	};
	/**
	 * Load only what the page's markup can match up front. The rules that
	 * only the safelist keeps — an open menu, a dialog, a toast — go in a
	 * second chunk that a few hundred bytes of inline script links the first
	 * time the visitor interacts or one of those classes appears.
	 */
	lazyStyles?: boolean | {
		/**
		 * Safelisted names whose rules stay in the page's own chunk: state a
		 * script toggles on an element already there (`/^is-/`), which it may
		 * act on — focus, measure — before a lazy stylesheet could arrive.
		 */
		eager?: Array<string | RegExp>;
		/**
		 * Safelisted names kept in the page's own chunk only on pages whose
		 * markup carries the class named by the key: for what a script draws
		 * as soon as the page loads, like a player's controls on the one page
		 * that has a player. Deferring those would draw them unstyled for a
		 * moment, and keeping them everywhere would load them everywhere.
		 */
		whenPresent?: Record<string, Array<string | RegExp>>;
	};
	/** Skip the per-page narrowing and serve the whole stylesheet. */
	wholeStylesheets?: boolean;
	/**
	 * How a stylesheet is cut for the pages that link it. `"page"`, the
	 * default, gives each page the slice its markup can match: the least to
	 * download for one page, and nothing shared, since two kinds of page
	 * rarely match the same slice. `"families"` cuts each sheet once, at
	 * build, into a core every page links and a few families of rules that
	 * pages share, so a visitor fetches each one once (see `docs/css-chunks.md`).
	 */
	chunking?: "page" | "families" | FamilyChunking;
	/**
	 * How many page shapes keep their chunk in memory (default 1000). Past
	 * that the oldest shape is forgotten and its chunk is served from
	 * `outDir`; a page of that shape builds it again.
	 */
	maxPageShapes?: number;
	/**
	 * The paths as templates already write them, mapped to the entry that
	 * replaces them.
	 *
	 *   rewrite: { "/assets/css/site.css": "site", "/assets/js/site.js": "site" }
	 *
	 * A page goes out with the hashed URL in place of the plain one, and for a
	 * stylesheet with that page's own narrowed chunk. Stated here rather than
	 * inferred, so nothing is rewritten by surprise.
	 */
	rewrite?: Record<string, string>;
	/**
	 * Page navigation: a link click fetches only the parts of the next page
	 * that change, and a small runtime swaps them in. Pages opt in by marking
	 * regions (`<main id="main" data-natsu-region>`), routes by `navigable()`.
	 * The runtime is built with the other entries and linked from the head of
	 * every page with a region. See `src/navigate.ts`.
	 */
	navigate?: boolean | NavigateOptions;
	pwa?: PwaOptions;
	discover?: DiscoverOptions;
	block?: AssetRule[];
	remote?: boolean | RemoteOptions;
	prebuilt?: boolean | PrebuiltOptions;
	firstLoad?: FirstLoadOptions;
	prefetchChunks?: boolean | PrefetchChunksOptions;
}

/** The `"families"` chunking, with its settings. */
export interface FamilyChunking extends Omit<FamilyOptions, "samples"> {
	mode: "families";
	/**
	 * Page templates or rendered pages (files or directories; `!` leaves a
	 * path out), whose classes show which families written among a sheet's
	 * base styles pay to move (see uwu-template's `partitionCSS`). Defaults to
	 * `mangle.markup`. Without either, only areas move: files that are mostly
	 * families.
	 */
	samples?: string[];
	/**
	 * Scripts the pipeline does not build, by the path pages link them at
	 * (`"/js/menu.js"`), mapped to their source file. A page that links one
	 * gets every family whose classes it can write. The scripts the pipeline
	 * builds are read on their own, with every chunk they import.
	 */
	scripts?: Record<string, string>;
	/**
	 * Link the families a page does not use as `rel="prefetch"`, which the
	 * browser fetches when it is idle; never for a visitor whose browser asks
	 * to save data. Off by default.
	 */
	prefetch?: boolean;
	cut?: "families" | "segments";
	maxLinks?: number;
	link?: "scripts" | "markup";
}

export interface AssetReport {
	/** Entry name -> the URL of its chunk. */
	urls: Record<string, string>;
	/** Bytes in, bytes out, per entry. */
	sizes: Record<string, { from: number; to: number }>;
	/** Shared script chunks `Bun.build` split out. */
	shared: string[];
	/** Classes renamed, and classes that had to keep their names. */
	mangled?: { renamed: number; pinned: number; literals?: number };
	/** Stylesheet name -> how it was cut, with `"families"` chunking. */
	families?: Record<string, PartitionReport & { chunks: Array<{ name: string; url: string; bytes: number }> }>;
	/**
	 * Script entry -> its `mount()` call sites, with `"families"` chunking:
	 * each selector, the chunk it loads and the families that chunk can need;
	 * and the chunks it imports some other way, which count for every page
	 * that loads the entry.
	 */
	mounts?: Record<string, { sites: Array<{ selector: string; chunk: string; families: string[] }>; dynamic: string[] }>;
	skipped?: DiscoveredRef[];
	remote?: { fetched: number; pinned: string[] };
	chunks?: string;
	prebuilt?: boolean;
}

export class Assets {
	private options: Required<Pick<AssetsOptions, "outDir" | "publicPath">> & AssetsOptions;
	private readonly given: AssetsOptions;
	private readonly isBlocked: BlockMatcher;
	private readonly blocking: boolean;
	private readonly remoteUrls = new Set<string>();
	private remoteRefs: RemoteRef[] = [];
	private remoteScripts: string[] = [];
	private remoteStyles: string[] = [];
	private discovery: Discovery | undefined;
	private readonly fileUrls = new Map<string, { url: string; size: number; linked: boolean }>();
	private chunkGraph: ChunkGraph | undefined;
	private chunksTag = "";
	private readonly heldMark = hash(`${Math.random()}${performance.now()}`);
	private buildId = "";
	private literalEdits = false;
	/** Entry name -> public URL. */
	private readonly entries = new Map<string, string>();
	/** Chunk file name -> contents, so the middleware can serve from memory. */
	private readonly files = new Map<string, HeldAsset>();
	/** Chunk file name -> its brotli and gzip bytes, once compressed off the request path. */
	private readonly encoded = new Map<string, Encoded>();
	/** Chunk file name -> its compression while still running. */
	private readonly encoding = new Map<string, Promise<Encoded | undefined>>();
	/** Writes to `outDir` still running. */
	private readonly writes = new Set<Promise<void>>();
	/** Chunk file name -> how many remembered shapes link it. */
	private readonly refs = new Map<string, number>();
	/** Files read back from disk whose names carry no hash of ours to check them against. */
	private readonly unverified = new Set<string>();
	/** Files that are entries (the whole stylesheet, scripts): never forgotten. */
	private readonly pinned = new Set<string>();
	/** Stylesheet name -> its full source, for per-page narrowing. */
	private readonly sources = new Map<string, string>();
	/**
	 * Page profile hash -> the URL of the chunk that covers it and every
	 * file that shape holds in memory, oldest first. A chunk read back from
	 * disk is in here too, under `disk:<file>`, so it is forgotten the same way.
	 */
	private readonly pages = new Map<string, { url: string; files: string[] }>();
	/** Eager chunk URL -> its lazy half and what should load it. */
	private readonly lazy = new Map<string, { url: string; triggers: string[] }>();
	private report: AssetReport = { urls: {}, sizes: {}, shared: [] };
	/** Original class -> short name, when mangling. */
	private classes = new Map<string, string>();
	/** Whether `sources` hold minified CSS, so a page's slice needs no second pass. */
	private sourcesMinified = false;
	/** Stylesheet -> the classes and ids its rules test a page for: all a chunk depends on. */
	private readonly names = new Map<string, { classes: Set<string>; ids: Set<string> }>();
	/** The safelist, with every renamed class it names added by its new name. */
	private safelist: Array<string | RegExp> = [];
	/** Answers whose page went through `rewrite` already (see markRewritten). */
	private readonly rewritten = new WeakSet<Context>();
	/** Answers PageCache filled from a page kept rewritten, and the body it gave. */
	private readonly filled = new WeakMap<Context, { body: string; filled: Filled }>();
	/** Page navigation, when the `navigate` option turns it on. */
	private readonly navigation: Navigation | undefined;
	private readonly pwa: Pwa | undefined;
	/** Reads a page's shape from the class attribute values it has seen before. */
	private shapes = new PageShapes(new Map(), new Map());
	/** Stylesheet name -> its families: the cut, each chunk's URL, every class a family needs. */
	private readonly families = new Map<string, { partition: CSSPartition; urls: string[]; classes: string[] }>();
	/** Script URL path -> the classes it can write, for `"families"` chunking. */
	private readonly scriptUses = new Map<string, ScriptClasses>();
	/** Inline script text -> the classes it can write, the latest few. */
	private readonly inlineUses = new Map<string, ScriptClasses>();
	/** A page's shape and scripts -> the chunks it links, the latest few thousand. */
	private readonly picks = new Map<string, number[]>();
	/** Script entry URL -> its `mount()` call sites (see `learnScripts`). */
	private readonly mountSites = new Map<string, MountSite[]>();
	/** Bun's metafile for the module entries, which ties each output to what it imports and how. */
	private metafile: Metafile | undefined;
	/** A family sheet's core URL -> the URL of its mount manifest, which the core link names. */
	private readonly manifests = new Map<string, string>();

	constructor(options: AssetsOptions) {
		this.given = options;
		this.options = { publicPath: "/_a", ...options };
		this.isBlocked = blockMatcher(options.block);
		this.blocking = Boolean(options.block && options.block.length > 0);
		const navigate = options.navigate;
		if (navigate) this.navigation = new Navigation(navigate === true ? {} : navigate);
		if (options.pwa) {
			if (!this.navigation) throw new TypeError("natsu/assets: pwa needs navigate");
			this.pwa = new Pwa(options.pwa, this.options.publicPath);
		}
	}

	/** Build every entry. Call once at boot. */
	public async build(): Promise<AssetReport> {
		await mkdir(this.options.outDir, { recursive: true });
		if (this.given.prebuilt && (await this.restore())) return this.report;
		return this.buildAll(false);
	}

	public async prebuild(options?: { pin?: boolean }): Promise<PrebuildResult> {
		await mkdir(this.options.outDir, { recursive: true });
		await this.buildAll(options?.pin === true);
		await this.settled();
		const prebuilt = typeof this.given.prebuilt === "object" ? this.given.prebuilt : {};
		const files: Array<{ file: string; body: AssetBody; type: string; br?: Uint8Array; gzip?: Uint8Array }> = [];
		let bytes = 0;
		for (const [file, held] of this.files) {
			const copies = this.encoded.get(file);
			if (copies?.br) await writeFile(join(this.options.outDir, `${file}.br`), copies.br);
			if (copies?.gzip) await writeFile(join(this.options.outDir, `${file}.gz`), copies.gzip);
			bytes += typeof held.body === "string" ? Buffer.byteLength(held.body) : held.body.byteLength;
			files.push({ file, body: held.body, type: held.type, ...(copies?.br && { br: copies.br }), ...(copies?.gzip && { gzip: copies.gzip }) });
		}
		await writePrebuilt(this.options.outDir, {
			natsu: await natsuVersion(),
			fingerprint: optionsFingerprint(this.given),
			buildId: this.buildId,
			entries: this.manifest(),
			files,
			state: this.saveState(),
			...(this.discovery && { discovery: this.discovery }),
			...(prebuilt.manifest !== undefined && { manifest: prebuilt.manifest }),
		});
		return {
			manifest: prebuilt.manifest ?? join(this.options.outDir, PREBUILT_MANIFEST),
			files: files.length,
			bytes,
			...(this.report.remote && { remote: this.report.remote }),
			...(this.report.skipped && { skipped: this.report.skipped }),
		};
	}

	private saveState(): JsonValue {
		return pack({
			styles: [...this.sources.keys()],
			sourcesMinified: this.sourcesMinified,
			classes: this.classes,
			families: this.families,
			scriptUses: this.scriptUses,
			mountSites: this.mountSites,
			manifests: this.manifests,
			rewrite: this.options.rewrite ?? {},
			remoteUrls: this.remoteUrls,
			chunkGraph: this.chunkGraph ?? null,
			chunksTag: this.chunksTag,
			literalEdits: this.literalEdits,
			report: this.report,
		});
	}

	private async restore(): Promise<boolean> {
		const prebuilt = typeof this.given.prebuilt === "object" ? this.given.prebuilt : {};
		const refuse = (why: string): boolean => {
			if (prebuilt.strict) throw new Error(`natsu/assets: prebuilt assets refused: ${why}`);
			log.warn(`[<yellow>assets</yellow>] prebuilt assets not used (${why}), building`);
			return false;
		};
		const loaded = await loadPrebuilt(this.options.outDir, {
			natsu: await natsuVersion(),
			fingerprint: optionsFingerprint(this.given),
			typeOf,
			...(prebuilt.manifest !== undefined && { manifest: prebuilt.manifest }),
		});
		if (!loaded.ok) return refuse(`${loaded.reason}: ${loaded.detail}`);
		let state: SavedState;
		try {
			state = unpack(loaded.manifest.state) as SavedState;
			if (!(state.classes instanceof Map) || !(state.families instanceof Map) || !Array.isArray(state.styles)) throw new Error("state");
			for (const name of state.styles) {
				const held = loaded.files.get(basename(loaded.manifest.entries[name] ?? ""));
				if (typeof held?.body !== "string") throw new Error(name);
			}
		} catch {
			return refuse("shape: the serving state cannot be read");
		}
		this.options = { publicPath: "/_a", ...this.given, rewrite: state.rewrite };
		this.pattern = undefined;
		this.fromPrefix = undefined;
		for (const [file, held] of loaded.files) {
			this.files.set(file, { body: held.body, type: held.type });
			this.pinned.add(file);
			if (held.br || held.gzip) this.encoded.set(file, { ...(held.br && { br: held.br }), ...(held.gzip && { gzip: held.gzip }) });
		}
		this.entries.clear();
		for (const [name, url] of Object.entries(loaded.manifest.entries)) this.entries.set(name, url);
		this.classes = state.classes;
		this.safelist = this.classes.size > 0 ? this.translate(this.options.safelist ?? []) : [...(this.options.safelist ?? [])];
		this.sourcesMinified = state.sourcesMinified === true;
		this.sources.clear();
		this.names.clear();
		for (const name of state.styles) {
			const body = this.files.get(basename(this.entries.get(name)!))!.body as string;
			this.sources.set(name, body);
			this.names.set(name, this.namesOf(body));
		}
		this.shapes = new PageShapes(this.names, this.classes);
		restoreMap(this.families, state.families);
		restoreMap(this.scriptUses, state.scriptUses);
		restoreMap(this.mountSites, state.mountSites);
		restoreMap(this.manifests, state.manifests);
		this.picks.clear();
		this.remoteUrls.clear();
		for (const url of state.remoteUrls ?? []) this.remoteUrls.add(url);
		this.chunkGraph = state.chunkGraph ?? undefined;
		this.chunksTag = typeof state.chunksTag === "string" ? state.chunksTag : "";
		this.literalEdits = state.literalEdits === true;
		this.buildId = loaded.manifest.buildId;
		if (this.navigation) {
			this.navigation.runtime = this.url(RUNTIME_ENTRY);
			this.navigation.buildId = loaded.manifest.buildId;
		}
		this.finishPwa();
		this.report = { ...state.report, urls: Object.fromEntries(this.entries), prebuilt: true };
		return true;
	}

	private async buildAll(pin: boolean): Promise<AssetReport> {
		this.options = { publicPath: "/_a", ...this.given };
		this.pattern = undefined;
		this.fromPrefix = undefined;
		this.remoteUrls.clear();
		this.remoteRefs = [];
		this.remoteScripts = [];
		this.remoteStyles = [];
		this.discovery = undefined;
		this.fileUrls.clear();
		this.chunkGraph = undefined;
		this.chunksTag = "";
		this.literalEdits = false;
		this.report = { urls: {}, sizes: {}, shared: [] };
		this.families.clear();
		this.scriptUses.clear();
		this.picks.clear();
		this.mountSites.clear();
		this.manifests.clear();
		this.metafile = undefined;
		this.safelist = [...(this.options.safelist ?? [])];
		await this.discover();
		await this.fetchRemote(pin);
		const literals = Boolean(this.options.mangle?.literals);
		const modules = literals ? await this.bundleScripts() : undefined;
		const classics = literals ? await this.bundleClassicScripts() : undefined;
		await this.planClasses([...(modules?.outputs ?? []), ...(classics ?? [])].map((output) => output.text));
		await this.loadFiles();
		await this.buildStyles();
		this.shapes = new PageShapes(this.names, this.classes);
		await this.buildScripts(modules);
		await this.buildClassicScripts(classics);
		this.buildFiles();
		await this.learnScripts();
		await this.buildChunks();
		await this.buildPwa();
		await this.buildNavigation();
		await this.buildWatcher();
		this.buildId = this.navigation?.buildId || Bun.hash(JSON.stringify(this.manifest())).toString(36);
		this.finishPwa();
		this.report.urls = Object.fromEntries(this.entries);
		return this.report;
	}

	/** The URL of a named entry, hash and all. */
	public url(name: string): string {
		return this.entries.get(name) ?? "";
	}

	public manifest(): Record<string, string> {
		return Object.fromEntries(this.entries);
	}

	/**
	 * Point a rendered page at its chunks.
	 *
	 * A script becomes its hashed URL; a stylesheet becomes the slice of
	 * itself that this page can use. It happens here, on the way out, because
	 * narrowing needs the markup and the markup does not exist when the head
	 * is written.
	 */
	public rewrite(html: string): string {
		return this.rewritePage(html, undefined);
	}

	private rewritePage(html: string, nonce: string | undefined): string {
		const held = this.blocking && this.classes.size > 0 ? this.holdBlocked(html) : undefined;
		let page = this.rewriteCore(held ? held.html : html, nonce);
		if (held) page = page.replace(held.pattern, (_, index: string) => held.tags[Number(index)] ?? "");
		return this.chunksTag && !page.includes(CHUNKS_META) ? insertHeadTags(page, this.chunksTag) : page;
	}

	private holdBlocked(html: string): { html: string; tags: string[]; pattern: RegExp } | undefined {
		const tags: string[] = [];
		const mark = `natsu-held-${this.heldMark}-`;
		const out = html.replace(BLOCKABLE_TAG, (tag) => {
			const ref = BLOCKABLE_REF.exec(tag);
			const target = ref?.[1] ?? ref?.[2] ?? ref?.[3];
			if (target === undefined || !this.isBlocked(target)) return tag;
			tags.push(tag);
			return `<!--${mark}${tags.length - 1}-->`;
		});
		return tags.length > 0 ? { html: out, tags, pattern: new RegExp(`<!--${mark}(\\d+)-->`, "g") } : undefined;
	}

	private dropIntegrity(page: string): string {
		let out = page;
		for (const url of this.remoteUrls) {
			for (let at = out.indexOf(url); at !== -1; at = out.indexOf(url, at + url.length)) {
				const start = out.lastIndexOf("<", at);
				const end = out.indexOf(">", at);
				if (start === -1 || end === -1) break;
				const tag = out.slice(start, end + 1);
				if (!/^<(?:script|link)[\s/]/i.test(tag)) continue;
				const cleaned = withoutIntegrity(tag);
				if (cleaned === tag) continue;
				out = `${out.slice(0, start)}${cleaned}${out.slice(end + 1)}`;
				at -= tag.length - cleaned.length;
			}
		}
		return out;
	}

	private firstLoad(ctx: Context): void {
		const options = this.options.firstLoad;
		const page = ctx.response.body;
		if (!options || (!options.inline && !options.preload) || typeof page !== "string") return;
		if (ctx.response.headers.get("natsu-island") === "1") return;
		const secure = ctx.url.protocol === "https:" || (ctx.trustProxy && (ctx.request.headers.get("x-forwarded-proto") ?? "").split(",")[0]!.trim().toLowerCase() === "https");
		const signal = warmSignal(ctx.request.headers.get("cookie"), options.cookie ?? "natsu-a", this.buildId, secure);
		if (signal.warm && !signal.setCookie && !WARM_NAME.test(this.buildId)) return;
		addVary(ctx.response.headers, "Cookie");
		if (signal.warm || !signal.setCookie) return;
		const policy = ctx.response.headers.get("content-security-policy");
		let out = page;
		if (options.inline) {
			const maxBytes = typeof options.inline === "object" ? (options.inline.maxBytes ?? 14_000) : 14_000;
			const pass = criticalPass({
				publicPath: this.options.publicPath,
				maxBytes,
				body: (url) => {
					const held = this.files.get(basename(url));
					return typeof held?.body === "string" ? held.body : undefined;
				},
				style: stylePolicy(policy),
				warm: false,
			});
			out = pass.apply(out);
		}
		if (options.preload && this.chunkGraph) {
			const scripts: string[] = [];
			const prefix = `${this.options.publicPath}/`;
			SCRIPT_TAG.lastIndex = 0;
			for (let m = SCRIPT_TAG.exec(out); m; m = SCRIPT_TAG.exec(out)) {
				const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[1] ?? "");
				const url = src?.[1] ?? src?.[2] ?? "";
				if (url.startsWith(prefix)) scripts.push(url);
			}
			const hints = modulePreloads(scripts, this.chunkGraph, out, scriptNonce(policy));
			if (hints) out = insertHeadTags(out, hints);
		}
		ctx.response.headers.append("set-cookie", signal.setCookie);
		const control = ctx.response.headers.get("cache-control");
		if (!control || !/\b(?:private|no-store)\b/i.test(control)) ctx.response.headers.set("cache-control", "private, no-cache");
		ctx.response.body = out;
	}

	/** `rewrite`, with the nonce this answer's CSP allows inline scripts by, if any. */
	private rewriteCore(html: string, nonce: string | undefined): string {
		// Renaming walks the whole page and reads its shape on the way. Without
		// a rename the shape is read only when a stylesheet is narrowed for it:
		// a page linking scripts alone, or `wholeStylesheets`, skips the walk.
		let page = html;
		let shape: PageShape | undefined;
		const renaming = this.classes.size > 0;
		if (renaming) ({ html: page, shape } = this.shapes.renameAndRead(html));
		const pattern = this.rewritePattern();
		if (!pattern) return page;
		// A shape not seen yet has its chunk cut from the whole profile, read
		// just as it was before shapes were read from kept values.
		let profile: DocumentProfile | undefined;
		const profiled = (): DocumentProfile =>
			(profile ??= renaming ? renameAndProfile(html, this.classes).profile : profileDocument(page));
		const resolved = new Map<string, string>();
		/** A family sheet's core URL -> the sheet: its link is followed by its families' once the page is rewritten. */
		const grouped = new Map<string, string>();
		const resolve = (from: string): string => {
			let url = resolved.get(from);
			if (url === undefined) {
				const name = this.options.rewrite?.[from] ?? "";
				if (this.sources.has(name) && !this.options.wholeStylesheets) {
					shape ??= this.shapes.read(page);
					const families = this.families.get(name);
					url = families ? families.urls[0]! : this.styleFor(name, shape, profiled);
					if (families) grouped.set(url, name);
				} else {
					url = this.url(name);
				}
				resolved.set(from, url);
			}
			return url;
		};
		let remote = false;
		let out = this.replaceFroms(page, pattern, (from) => {
			if (this.blocking && this.isBlocked(from)) return undefined;
			const url = resolve(from);
			if (url && this.remoteUrls.has(url)) remote = true;
			return url && url !== from ? url : undefined;
		});
		if (remote) out = this.dropIntegrity(out);
		for (const [core, name] of grouped) out = this.linkFamilies(out, core, this.pick(name, out, shape!));
		if (grouped.size > 0 && this.watcher && !this.navigation && !out.includes(this.watcher)) out = insertHeadTags(out, `<script src="${this.watcher}"${nonce ? ` nonce="${nonce}"` : ""} defer></script>`);
		for (const url of resolved.values()) {
			const lazy = url ? this.lazy.get(url) : undefined;
			if (!lazy) continue;
			let close = -1;
			for (let at = out.indexOf(url); at !== -1 && close === -1; at = out.indexOf(url, at + 1)) {
				const end = out.indexOf(">", at);
				const tag = out.slice(out.lastIndexOf("<", at), end + 1);
				if (end !== -1 && /^<link\b/i.test(tag) && /\brel\s*=\s*["']?stylesheet\b/i.test(tag)) close = end;
			}
			if (close === -1) continue;
			// With navigation on, the link names its lazy half too: a part
			// carries no inline script, so this is how the runtime learns it.
			const attribute = this.navigation ? ` data-natsu-later="${lazy.url}"` : "";
			const tagEnd = out[close - 1] === "/" ? close - 1 : close;
			out = `${out.slice(0, tagEnd)}${attribute}${out.slice(tagEnd, close + 1)}${lazyLoader(lazy.url, lazy.triggers, nonce)}${out.slice(close + 1)}`;
		}
		return out;
	}

	/**
	 * The chunks of the family sheet `name` a page links: the core, then each
	 * family one of whose selectors needs only classes the page carries, the
	 * safelist names or its scripts can write, and every family the module of
	 * a `mount()` whose selector the page may match can write. Remembered by
	 * the page's shape, its scripts and the mounts it matches.
	 */
	private pick(name: string, page: string, shape: PageShape): number[] {
		const families = this.families.get(name)!;
		if (this.familyOptions?.link === "markup") {
			const key = this.shapes.key(name, shape);
			let picked = this.picks.get(key);
			if (!picked) {
				picked = chunksFor(families.partition, families.classes.filter((name) => this.shapes.has(shape, name)));
				if (this.picks.size >= 4096) this.picks.delete(this.picks.keys().next().value!);
				this.picks.set(key, picked);
			}
			return picked;
		}
		const { uses, key: scripts, sites } = this.scriptsOf(page);
		const matched = sites.filter((site) => mayMatch(page, site.needs));
		const key = `${this.shapes.key(name, shape)} ${scripts} ${matched.map((site) => site.id).join(",")}`;
		let picked = this.picks.get(key);
		if (!picked) {
			const present = families.classes.filter((name) => this.shapes.has(shape, name) || this.safe(name));
			picked = chunksFor(families.partition, present, [...uses, ...matched.map((site) => site.classes)]);
			if (this.picks.size >= 4096) this.picks.delete(this.picks.keys().next().value!);
			this.picks.set(key, picked);
		}
		return picked;
	}

	/** Whether the safelist names this class. */
	private safe(name: string): boolean {
		return this.safelist.some((entry) => (typeof entry === "string" ? name === entry || name.includes(entry) : entry.test(name)));
	}

	/**
	 * What the scripts of a page can write: each `<script src>` the pipeline
	 * knows, and each inline script. A script it does not know is not read.
	 */
	private scriptsOf(page: string): { uses: ScriptClasses[]; key: string; sites: MountSite[] } {
		const uses: ScriptClasses[] = [];
		const sites: MountSite[] = [];
		let key = "";
		SCRIPT_TAG.lastIndex = 0;
		for (let m = SCRIPT_TAG.exec(page); m; m = SCRIPT_TAG.exec(page)) {
			const attributes = m[1] ?? "";
			const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
			if (src) {
				const path = (src[1] ?? src[2] ?? src[3] ?? "").replace(/^https?:\/\/[^/]+/i, "").split(/[?#]/)[0]!;
				const use = this.scriptUses.get(path);
				if (use) {
					uses.push(use);
					key += ` ${path}`;
				}
				sites.push(...(this.mountSites.get(path) ?? []));
				continue;
			}
			const body = m[2] ?? "";
			if (!body.trim() || /\stype\s*=\s*["']?(?:application\/(?:ld\+)?json|text\/(?:template|x-template|html))/i.test(attributes)) continue;
			let use = this.inlineUses.get(body);
			if (!use) {
				use = scriptClasses(body);
				if (this.inlineUses.size >= 256) this.inlineUses.delete(this.inlineUses.keys().next().value!);
				this.inlineUses.set(body, use);
			}
			uses.push(use);
			key += ` #${Bun.hash(body).toString(36)}`;
		}
		return { uses, key, sites };
	}

	/**
	 * The page with the stylesheet link to `core` followed by a copy of it for
	 * each family chunk picked, in link order, and with `prefetch` on, a
	 * prefetch link for each family it did not pick.
	 */
	private linkFamilies(page: string, core: string, picked: number[]): string {
		const urls = [...this.families.values()].find((families) => families.urls[0] === core)?.urls;
		if (!urls) return page;
		let tag = "";
		let close = -1;
		for (let at = page.indexOf(core); at !== -1 && close === -1; at = page.indexOf(core, at + 1)) {
			const end = page.indexOf(">", at);
			const candidate = page.slice(page.lastIndexOf("<", at), end + 1);
			if (end !== -1 && /^<link\b/i.test(candidate) && /\brel\s*=\s*["']?stylesheet\b/i.test(candidate)) {
				close = end;
				tag = candidate;
			}
		}
		if (close === -1) return page;
		let links = "";
		for (const n of picked) if (n > 0) links += tag.replace(core, urls[n]!);
		const manifest = this.manifests.get(core);
		if (manifest) {
			const end = page[close - 1] === "/" ? close - 1 : close;
			page = `${page.slice(0, end)} data-natsu-families="${manifest}"${page.slice(end)}`;
			close += ` data-natsu-families="${manifest}"`.length;
		}
		if (this.familyOptions?.prefetch) {
			for (let n = 1; n < urls.length; n++) if (!picked.includes(n)) links += `<link rel="prefetch" href="${urls[n]}" data-natsu-prefetch>`;
		}
		return `${page.slice(0, close + 1)}${links}${page.slice(close + 1)}`;
	}

	/**
	 * An island's answer with the family chunks its markup needs linked at its
	 * start. The runtime fills the island with it, and a stylesheet link in
	 * the body applies as it loads, after every sheet in the head. So the
	 * answer links, from the first family it needs, every family after it in
	 * link order: whichever of them the page has already, the copy that comes
	 * last is in link order, which is the order the copies were made for. A
	 * fragment needing no family is left as it is.
	 */
	private islandStyles(ctx: Context, fragment: string): string {
		if (this.families.size === 0 || ctx.response.headers.get("natsu-island") !== "1" || this.familyOptions?.link === "markup") return fragment;
		const shape = this.shapes.read(fragment);
		let links = "";
		for (const [name, families] of this.families) {
			const from = this.pick(name, fragment, shape)[1];
			if (from === undefined) continue;
			for (let n = from; n < families.urls.length; n++) links += `<link rel="stylesheet" href="${families.urls[n]}">`;
		}
		return links + fragment;
	}

	/**
	 * A page kept rewritten (see PageCache's `prepare`) was rewritten once for
	 * every visitor, before any one answer's nonce existed: its lazy loaders
	 * get this answer's nonce now. Only a script that is byte for byte a
	 * loader `rewrite` writes, right after the link to the chunk it is for,
	 * is given one, so no script of the page's own ever is: the loader this
	 * pipeline remembers writing for that chunk, or, once its shape has been
	 * forgotten (`maxPageShapes`) while the page is still kept, a loader for
	 * that chunk's lazy half whose selector holds no `<`. A selector is the
	 * one part a page could choose, and without a `<` it can neither end the
	 * script early nor (`<!--<script>`) make it run on past its own end.
	 */
	private nonceLoaders(page: string, nonce: string): string {
		let out = page;
		for (let at = out.indexOf(LOADER_START); at !== -1; at = out.indexOf(LOADER_START, at + 1)) {
			if (out.charCodeAt(at - 1) !== 62 /* > */) continue;
			const tag = out.slice(out.lastIndexOf("<", at - 1), at);
			if (!/^<link\b/i.test(tag)) continue;
			const loader = readLoader(out, at);
			if (!loader) continue;
			const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
			const chunk = href?.[1] ?? href?.[2] ?? "";
			const known = this.lazy.get(chunk);
			const ours = (known !== undefined && known.url === loader.url && known.triggers.join(",") === loader.selector) ||
				(!`${loader.selector}${loader.url}`.includes("<") && this.isLazyHalf(chunk, loader.url));
			if (!ours) continue;
			out = `${out.slice(0, at)}${lazyLoader(loader.url, [loader.selector], nonce)}${out.slice(loader.end)}`;
		}
		return out;
	}

	/**
	 * Whether `later` is the name this pipeline gives the lazy half of the
	 * stylesheet chunk at `eager`: `<name>-later.<hash>.css` beside
	 * `<name>.<hash>.css`, under `publicPath`, for a stylesheet it builds.
	 */
	private isLazyHalf(eager: string, later: string): boolean {
		const prefix = `${this.options.publicPath}/`;
		if (!eager.startsWith(prefix) || !later.startsWith(prefix)) return false;
		const name = /^(.+)\.[0-9a-f]{10}\.css$/.exec(eager.slice(prefix.length))?.[1];
		if (name === undefined || !this.sources.has(name)) return false;
		const rest = later.slice(prefix.length);
		return rest.startsWith(`${name}-later.`) && /^[0-9a-f]{10}\.css$/.test(rest.slice(name.length + "-later.".length));
	}

	/**
	 * This answer's page went through `rewrite` already (a page kept rewritten,
	 * see PageCache's `prepare`), so the middleware sends it as it is: a second
	 * pass costs as much as the first, and renames what it already renamed.
	 * Given the `page` PageCache answered, navigation reads the kept page once
	 * rather than every answer (see `Navigation.fullFilled`).
	 */
	public markRewritten(ctx: Context, page?: CachedPage): void {
		this.rewritten.add(ctx);
		const filled = page?.prepared ? filledOf(page) : undefined;
		if (filled) this.filled.set(ctx, { body: page!.body, filled });
	}

	private pattern: RegExp | null | undefined;
	/** What every `rewrite` key starts with, when that lets `replaceFroms` skip the regex. */
	private fromPrefix: string | undefined;

	/**
	 * Every quoted `rewrite` key in `page`, quotes kept, with `to(from)` in its place
	 * (undefined leaves it): what `page.replace(pattern, ...)` does. When the keys share a
	 * prefix (`/assets/`) and hold no quote, it jumps from one prefix to the next with
	 * `indexOf` instead, a fraction of the regex's cost on a long page: the text between
	 * a quote and the next same quote is then the only key that could match there.
	 */
	private replaceFroms(page: string, pattern: RegExp, to: (from: string) => string | undefined): string {
		const prefix = this.fromPrefix;
		if (!prefix) {
			return page.replace(pattern, (match, quote: string, from: string) => {
				const url = to(from);
				return url === undefined ? match : `${quote}${url}${quote}`;
			});
		}
		const froms = this.options.rewrite ?? {};
		let out = "";
		// `copied`: the page up to here is in `out`. `matched`: up to here a key and its
		// quotes were matched, so that closing quote opens nothing (as with the regex).
		let copied = 0;
		let matched = 0;
		for (let at = page.indexOf(prefix); at !== -1; at = page.indexOf(prefix, at + 1)) {
			if (at - 1 < matched) continue;
			const quote = page[at - 1];
			if (quote !== '"' && quote !== "'") continue;
			const end = page.indexOf(quote, at);
			if (end === -1) break;
			const from = page.slice(at, end);
			if (!Object.hasOwn(froms, from)) continue;
			matched = end + 1;
			const url = to(from);
			if (url === undefined) continue;
			out += `${page.slice(copied, at)}${url}`;
			copied = end;
		}
		return copied === 0 ? page : out + page.slice(copied);
	}

	private rewritePattern(): RegExp | null {
		if (this.pattern !== undefined) return this.pattern;
		const froms = Object.keys(this.options.rewrite ?? {}).sort((a, b) => b.length - a.length);
		let prefix = froms[0] ?? "";
		for (const from of froms) {
			let same = 0;
			while (same < prefix.length && same < from.length && prefix[same] === from[same]) same++;
			prefix = prefix.slice(0, same);
		}
		this.fromPrefix = prefix !== "" && !froms.some((from) => from.includes('"') || from.includes("'"))
			? prefix
			: undefined;
		this.pattern = froms.length === 0
			? null
			: new RegExp(`(["'])(${froms.map((from) => from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\1`, "g");
		return this.pattern;
	}

	/**
	 * The chunk of `name` that covers this page, built the first time a page
	 * of this shape is seen.
	 */
	public pageStyle(name: string, html: string, profiled?: DocumentProfile): string {
		if (!this.sources.has(name)) return this.url(name);
		const shape = profiled ? this.shapes.fromProfile(profiled) : this.shapes.read(html);
		return this.styleFor(name, shape, () => profiled ?? profileDocument(html));
	}

	/**
	 * `pageStyle` for a page whose shape is read already. The key is the
	 * page's shape, not its content (see PageShapes' `key`): two pages listing
	 * different anime have the same classes and share a chunk. A shape not
	 * seen yet is cut from `profileOf()`, the page's whole profile.
	 */
	private styleFor(name: string, shape: PageShape, profileOf: () => DocumentProfile): string {
		const source = this.sources.get(name);
		if (source === undefined) return this.url(name);

		const key = this.shapes.key(name, shape);
		const known = this.pages.get(key);
		if (known) {
			// Most recently used last, so the oldest shape is the one forgotten.
			this.pages.delete(key);
			this.pages.set(key, known);
			return known.url;
		}
		const profile = profileOf();

		// A slice of an already minified sheet is minified; shaking it is a
		// third of the work of shaking the source and minifying the result.
		const minify = (css: string) => (this.minifies("styles") && !this.sourcesMinified ? minifyCSS(css).css : css);
		if (!this.options.lazyStyles) {
			const body = minify(shakeCSS(source, profile, { safelist: this.safelist }).css);
			const url = this.hold(`${name}.${hash(body)}.css`, body, "text/css; charset=utf-8");
			this.remember(key, url, [basename(url)]);
			return url;
		}

		const lazyStyles = typeof this.options.lazyStyles === "object" ? this.options.lazyStyles : {};
		const eager = [...(lazyStyles.eager ?? [])];
		for (const [marker, names] of Object.entries(lazyStyles.whenPresent ?? {})) {
			if (profile.classes.has(this.classes.get(marker) ?? marker)) eager.push(...names);
		}
		const split = splitCSS(source, profile, { safelist: this.safelist, eager: this.translate(eager) });
		const body = minify(split.eager);
		const url = this.hold(`${name}.${hash(body)}.css`, body, "text/css; charset=utf-8");
		const files = [basename(url)];
		if (split.lazy) {
			const later = minify(split.lazy);
			const laterUrl = this.hold(`${name}-later.${hash(later)}.css`, later, "text/css; charset=utf-8");
			this.lazy.set(url, { url: laterUrl, triggers: split.triggers });
			files.push(basename(laterUrl));
		}
		this.remember(key, url, files);
		return url;
	}

	/**
	 * Keep a page shape's chunk, forgetting the oldest shapes past
	 * `maxPageShapes`. A file leaves memory once no remembered shape links
	 * it; it stays on disk, where a page that still links it finds it. The
	 * limit is never below the number of stylesheets, so the shapes of the
	 * page being rewritten are never the ones forgotten.
	 */
	private remember(shape: string, url: string, files: string[]): void {
		this.pages.set(shape, { url, files });
		for (const file of files) this.refs.set(file, (this.refs.get(file) ?? 0) + 1);
		const limit = Math.max(this.options.maxPageShapes ?? 1000, this.sources.size, 1);
		while (this.pages.size > limit) {
			const oldest = this.pages.entries().next().value;
			if (!oldest) break;
			const [key, page] = oldest;
			this.pages.delete(key);
			for (const file of page.files) {
				const left = (this.refs.get(file) ?? 1) - 1;
				if (left > 0) {
					this.refs.set(file, left);
					continue;
				}
				this.refs.delete(file);
				if (this.pinned.has(file)) continue;
				this.files.delete(file);
				this.encoded.delete(file);
				this.encoding.delete(file);
				this.unverified.delete(file);
			}
			if (!this.refs.has(basename(page.url))) this.lazy.delete(page.url);
		}
	}

	/**
	 * Serve the chunks, and point every page that goes out at them.
	 *
	 * One middleware rather than two, because they are one feature: a link
	 * rewritten to a chunk that is not being served is a page with no styling.
	 * Navigation answers live here for the same reason: a part must link the
	 * chunk its whole page links, so it is cut after the rewrite, and inside
	 * `compress()`, which sees it as the string it still is.
	 */
	public middleware(): Middleware {
		const prefix = `${this.options.publicPath}/`;
		return async (ctx: Context, next: () => Promise<void>): Promise<void> => {
			if (ctx.path.startsWith(prefix)) {
				// basename, so nothing in the URL can climb out of the map.
				const file = basename(ctx.path);
				const held = this.files.get(file) ?? (await this.fromDisk(file));
				if (!held) {
					const stand = this.standIn(file);
					if (!stand) return await next();
					// Not this chunk, so not immutable: a few minutes, then ask again.
					ctx.response.headers.set("content-type", stand.type);
					ctx.response.headers.set("cache-control", "public, max-age=300");
					ctx.response.body = stand.body as string | Uint8Array<ArrayBuffer>;
					return;
				}
				// A chunk read back from disk keeps its place while pages ask for it.
				const fromDisk = this.pages.get(`disk:${file}`);
				if (fromDisk) {
					this.pages.delete(`disk:${file}`);
					this.pages.set(`disk:${file}`, fromDisk);
				}
				ctx.response.headers.set("content-type", held.type);
				// The name carries the hash, so a change is a new URL and this
				// can be as long as the spec allows. A file from disk that could
				// not be checked against its name gets a few minutes instead.
				let cacheControl = this.unverified.has(file) ? "public, max-age=300" : "public, max-age=31536000, immutable";
				const packed = mediaType(file)?.compress === false;
				// Both answers vary, so a cache never hands brotli to a client that asked for none.
				if (!packed) addVary(ctx.response.headers, "Accept-Encoding");
				const encoding = packed ? undefined : negotiate(ctx.request.headers.get("accept-encoding"));
				let bytes = encoding ? this.encoded.get(file)?.[encoding] : undefined;
				if (encoding && !bytes) {
					// The top-quality copies are still being made. Waiting for
					// brotli 11 costs about 50 ms on a 30 KB chunk, and several times
					// that on a busy or slow machine; a fast copy costs well under a
					// millisecond and is a few percent larger. It goes out now. The
					// browser keeps it (same content), while a shared cache keeps it
					// a minute and then comes back for the smaller copy.
					bytes = fastCopy(held.body, encoding);
					if (!this.unverified.has(file)) cacheControl = "public, max-age=31536000, s-maxage=60, immutable";
				}
				ctx.response.headers.set("cache-control", cacheControl);
				if (encoding && bytes) {
					ctx.response.headers.set("content-encoding", encoding);
					ctx.response.body = bytes as Uint8Array<ArrayBuffer>;
					return;
				}
				ctx.response.body = held.body as string | Uint8Array<ArrayBuffer>;
				return;
			}

			if (this.pwa?.serve(ctx)) return;

			// Read and delete the navigation headers before anything further in
			// can see them; a prefetch refused outright never reaches a route.
			const navigation = this.navigation;
			if (navigation?.begin(ctx)) return;

			await next();

			// An island's fragment says it is one; it is still rewritten below,
			// since its class names must match the page's renamed stylesheet.
			navigation?.island(ctx);

			// A navigation is answered whatever the body, including a page
			// PageCache kept rewritten: the rewrite runs only for a page worth
			// cutting, and only if it has not run already.
			const saveData = this.familyOptions?.prefetch && ctx.request.headers.get("save-data")?.toLowerCase() === "on";
			const lean = (html: string) => (saveData ? html.replace(PREFETCH_TAG, "") : html);
			const tags = headTagsOf(ctx);
			const head = tags.length > 0
				? (html: string) => insertHeadTags(html, renderHeadTags(tags, { nonce: cspNonce(ctx), present: html }))
				: undefined;
			if (navigation && ctx.nav.requested) {
				navigation.answer(ctx, (html) => {
					const out = lean(this.rewritten.has(ctx) ? html : this.rewrite(html));
					return head ? head(out) : out;
				});
				if (ctx.response.headers.get("natsu-part") === "1") this.pwa?.mark(ctx);
				return;
			}

			const body = ctx.response.body;
			// Documents only. An API answer is a string too, and one that
			// happens to carry an asset path is not a page to rewrite.
			if (typeof body !== "string" || !isDocument(ctx, body)) return;
			this.pwa?.mark(ctx);
			// A lazy loader is the one inline script of ours, so only lazy
			// styles need the answer's nonce. A page kept rewritten was
			// rewritten before any answer's nonce existed: its loaders get it now.
			const nonce = this.options.lazyStyles ? cspNonce(ctx) : undefined;
			const loaders = nonce ? (page: string) => this.nonceLoaders(page, nonce) : undefined;
			const kept = this.filled.get(ctx);
			// Still the body PageCache gave (the same string, so this reads none of it)?
			if (navigation && kept?.body === body && !saveData && !head) {
				ctx.response.body = navigation.fullFilled(ctx, body, kept.filled, loaders);
				this.firstLoad(ctx);
				return;
			}
			const drawn = this.islandStyles(ctx, lean(!this.rewritten.has(ctx) ? this.rewritePage(body, nonce) : loaders ? loaders(body) : body));
			const page = head ? head(drawn) : drawn;
			ctx.response.body = navigation ? navigation.full(ctx, page) : page;
			this.firstLoad(ctx);
		};
	}

	// --- building ------------------------------------------------------------

	private async buildStyles(): Promise<void> {
		const minify = this.minifies("styles");
		const linked = [...this.fileUrls.values()].some((file) => file.linked);
		for (const [name, files] of Object.entries(this.options.styles ?? {})) {
			const parts: string[] = [];
			for (const file of files) {
				try {
					const text = await readFile(file, "utf8");
					parts.push(linked ? this.linkCssFiles(text, name) : text);
				} catch {
					log.warn(`[<yellow>assets</yellow>] missing stylesheet <cyan>${file}</cyan>`);
				}
			}
			const joined = parts.join("\n");
			const source = this.classes.size > 0 ? renameCSSClasses(joined, this.classes) : joined;

			const body = minify ? minifyCSS(source).css : source;
			// Pages are cut from the minified sheet, so no slice is minified again.
			this.sources.set(name, body);
			this.names.set(name, this.namesOf(body));
			this.sourcesMinified = minify;
			const url = this.hold(`${name}.${hash(body)}.css`, body, "text/css; charset=utf-8");
			this.pin(url);
			this.entries.set(name, url);
			this.report.sizes[name] = { from: joined.length, to: body.length };
			if (this.familyOptions) await this.buildFamilies(name, parts, minify);
		}
	}

	/**
	 * Cut a sheet into its core and families, once, from its files as they
	 * are written, so no family crosses from one file into the next and
	 * blocks are read from the names the author gave (renamed classes say
	 * nothing about which belong together). Each chunk is then renamed and
	 * minified as the whole sheet is, and pinned: any page may link it.
	 */
	private linkCssFiles(css: string, name: string): string {
		const rewrite = this.options.rewrite ?? {};
		const base = Object.keys(rewrite).find((from) => rewrite[from] === name);
		return rewriteCssUrls(css, {
			resolve: (target) => {
				const entry = Object.hasOwn(rewrite, target) ? rewrite[target] : undefined;
				const held = entry === undefined ? undefined : this.fileUrls.get(entry);
				return held?.linked ? held.url : undefined;
			},
			...(base !== undefined && { base }),
		});
	}

	private async discover(): Promise<void> {
		const discover = this.given.discover;
		if (!discover) return;
		const given = this.given;
		const found = await discoverAssets({
			...discover,
			explicit: {
				...(given.scripts && { scripts: given.scripts }),
				...(given.classicScripts && { classicScripts: given.classicScripts }),
				...(given.files && { files: given.files }),
				...(given.styles && { styles: given.styles }),
				...(given.rewrite && { rewrite: given.rewrite }),
			},
			isBlocked: this.isBlocked,
			remote: Boolean(given.remote),
		});
		this.discovery = found;
		this.options.scripts = { ...found.scripts, ...given.scripts };
		this.options.classicScripts = { ...found.classicScripts, ...given.classicScripts };
		this.options.files = { ...found.files, ...given.files };
		this.options.styles = { ...found.styles, ...given.styles };
		this.options.rewrite = { ...found.rewrite, ...given.rewrite };
		this.remoteRefs = found.remote;
		if (found.skipped.length > 0) this.report.skipped = found.skipped;
	}

	private async fetchRemote(pin: boolean): Promise<void> {
		const remote = this.given.remote;
		const refs = this.remoteRefs.filter((ref) => !this.isBlocked(ref.ref) && !this.isBlocked(ref.url));
		if (!remote || refs.length === 0) return;
		const policy = remote === true ? {} : remote;
		const result = await resolveRemote(refs, { ...policy, pin: pin || policy.pin === true, outDir: this.options.outDir });
		const rewrite = { ...this.options.rewrite };
		for (const asset of result.assets) {
			const url = this.hold(asset.file, asset.body, asset.type);
			this.pin(url);
			const name = asset.file.slice(0, asset.file.indexOf("."));
			this.entries.set(name, url);
			this.remoteUrls.add(url);
			this.report.sizes[name] = { from: asset.body.length, to: asset.body.length };
			if (!Object.hasOwn(this.given.rewrite ?? {}, asset.ref)) rewrite[asset.ref] = name;
			if (asset.kind === "script") this.remoteScripts.push(asset.body);
			else this.remoteStyles.push(asset.body);
		}
		this.options.rewrite = rewrite;
		this.report.remote = { fetched: result.fetched, pinned: result.pinned };
	}

	private async buildChunks(): Promise<void> {
		const prefetch = this.options.prefetchChunks;
		if (!this.metafile || (!prefetch && !this.options.firstLoad?.preload)) return;
		const graph = await scriptGraph(this.metafile);
		this.chunkGraph = buildChunkGraph({ meta: this.metafile, sites: graph.sites, publicPath: this.options.publicPath });
		if (!prefetch || Object.keys(this.chunkGraph.mounts).length === 0) return;
		const json = JSON.stringify(chunkManifest(this.chunkGraph));
		const url = this.hold(`chunks.${hash(json)}.json`, json, "application/json; charset=utf-8");
		this.pin(url);
		this.chunksTag = chunksMeta(url, typeof prefetch === "object" ? prefetch.max : undefined);
		this.report.chunks = url;
	}

	private async buildFamilies(name: string, parts: string[], minify: boolean): Promise<void> {
		const options = this.familyOptions!;
		const paths = options.samples ?? this.markupPaths;
		// What the safelist names counts on every sample page, as it does on every page.
		const safe = options.link === "markup" ? [] : [...selectorNames(parts.join("\n")).classes].filter((name) => this.safe(name));
		const texts = paths ? (options.cut === "segments" ? await pageSamples(paths) : await readAll(paths)) : undefined;
		const samples = texts?.map((text) => new Set([...profileDocument(text).classes, ...safe]));
		const partition = options.cut === "segments"
			? segmentCSS(parts, {
				...(samples && { samples }),
				...(options.maxLinks !== undefined && { maxLinks: options.maxLinks }),
				...(options.minBytes !== undefined && { minBytes: options.minBytes }),
				...(options.requestBytes !== undefined && { requestBytes: options.requestBytes }),
			})
			: partitionCSS(parts, { ...options, samples });
		const renamed = (css: string) => (this.classes.size > 0 ? renameCSSClasses(css, this.classes) : css);
		for (const chunk of partition.chunks) {
			chunk.css = minify ? minifyCSS(renamed(chunk.css)).css : renamed(chunk.css);
			chunk.requires = chunk.requires.map((list) => list.map((name) => this.classes.get(name) ?? name));
			chunk.classes = new Set(chunk.requires.flat());
		}
		const urls = partition.chunks.map((chunk, n) => {
			const file = n === 0 ? `${name}.${hash(chunk.css)}.css` : `${name}.${chunk.name.replace(/[^\w-]/g, "_")}.${hash(chunk.css)}.css`;
			const url = this.hold(file, chunk.css, "text/css; charset=utf-8");
			this.pin(url);
			return url;
		});
		const classes = [...new Set(partition.chunks.flatMap((chunk) => [...chunk.classes]))];
		this.families.set(name, { partition, urls, classes });
		this.report.families ??= {};
		this.report.families[name] = {
			...partition.report,
			chunks: partition.chunks.map((chunk, n) => ({ name: chunk.name, url: urls[n]!, bytes: chunk.css.length })),
		};
		log.info(`[<magenta>assets</magenta>] ${name}: core ${partition.chunks[0]!.css.length} B and ${partition.chunks.length - 1} ${options.cut === "segments" ? "segments" : "families"} in ${partition.report.ms.toFixed(0)} ms`);
		if (partition.chunks.length === 1) log.warn(`[<yellow>assets</yellow>] <cyan>${name}</cyan> has no families: every page links the whole sheet, so page chunking would send less. Narrow the safelist or set chunking to "page".`);
	}

	/**
	 * With `"families"` chunking, read what each script can write. A module
	 * entry counts with every chunk it imports, statically or dynamically,
	 * except a chunk it loads only through `mount("<selector>", () =>
	 * import("<module>"))` (natsu's `client/mount`): that chunk, and what it
	 * imports in turn, count only for a page whose markup may match the
	 * selector, and the client links its families before it mounts. A
	 * classic script or vendor file counts as it is, and the scripts named
	 * in `chunking.scripts` from their source.
	 */
	private async learnScripts(): Promise<void> {
		const families = this.familyOptions;
		if (!families) return;
		const prefix = `${this.options.publicPath}/`;
		const graph = this.metafile ? await scriptGraph(this.metafile) : undefined;
		const bodyOf = (file: string): string => {
			const body = this.files.get(file)?.body;
			return typeof body === "string" ? body : "";
		};
		const textOf = (files: Iterable<string>) => [...files].map(bodyOf).join("\n;\n");
		const renamed = new Map<string, string>();
		const sourceOf = (file: string): string => {
			const text = graph?.texts.get(file) ?? "";
			if (!this.literalEdits) return text;
			let out = renamed.get(file);
			if (out === undefined) renamed.set(file, (out = rewriteScriptClasses(text, this.classes).code));
			return out;
		};
		for (const [name, url] of this.entries) {
			if (!url.startsWith(prefix) || !/\.m?js$/.test(url)) continue;
			const entry = basename(url);
			const source = graph?.entries.get(entry);
			if (!graph || source === undefined) {
				this.scriptUses.set(url, scriptClasses(textOf(reachable(entry, (file) => [...bodyOf(file).matchAll(IMPORTED)].map((m) => m[1]!).filter((next) => this.files.has(next))))));
				continue;
			}
			const normal = (file: string) => (graph.edges.get(file) ?? []).filter((edge) => !edge.mount).map((edge) => edge.to);
			const sources = (files: Set<string>) => [...files].map(sourceOf).join("\n;\n");
			const conservative = reachable(source, normal);
			this.scriptUses.set(url, scriptClasses(sources(conservative)));
			const all = reachable(source, (file) => (graph.edges.get(file) ?? []).map((edge) => edge.to));
			const sites: MountSite[] = [];
			for (const site of graph.sites) {
				if (!all.has(site.from)) continue;
				const classes = scriptClasses(sources(reachable(site.module, normal)));
				const rest = new Map<string, Map<number, string[][]>>();
				for (const [sheet, families] of this.families) rest.set(sheet, familiesNeedingOnly(families.partition, [classes]));
				sites.push({ id: this.mountSites.size * 1000 + sites.length, selector: site.selector, needs: selectorNeeds(site.selector), chunk: site.module, classes, rest });
			}
			this.mountSites.set(url, sites);
			const dynamic = [...conservative].filter((file) => file !== source && resolvePath(file) !== OWN_IDLE && [...conservative].some((from) => graph.edges.get(from)?.some((edge) => edge.to === file && edge.dynamic)));
			this.report.mounts ??= {};
			this.report.mounts[name] = {
				sites: sites.map((site) => ({
					selector: site.selector,
					chunk: site.chunk,
					families: [...site.rest].flatMap(([sheet, rest]) => [...rest].filter(([, lists]) => lists.some((list) => list.length === 0)).map(([n]) => `${sheet}.${this.families.get(sheet)!.partition.chunks[n]!.name}`)),
				})),
				dynamic,
			};
		}
		for (const [path, file] of Object.entries(families.scripts ?? {})) {
			try {
				this.scriptUses.set(path.split(/[?#]/)[0]!, scriptClasses(await readFile(file, "utf8")));
			} catch {
				log.warn(`[<yellow>assets</yellow>] missing script <cyan>${file}</cyan>`);
			}
		}
		for (const [name, families] of this.families) {
			const mounts: Record<string, Record<number, string[][]>> = {};
			for (const sites of this.mountSites.values()) {
				for (const site of sites) {
					for (const [n, lists] of site.rest.get(name) ?? []) {
						const own = (mounts[site.selector] ??= {});
						own[n] = [...(own[n] ?? []), ...lists];
					}
				}
			}
			const markup = this.familyOptions?.link === "markup";
			if (Object.keys(mounts).length === 0 && !markup) continue;
			const json = JSON.stringify({ c: families.urls, m: mounts, ...(markup && { r: chunkNeeds(families.partition) }) });
			const url = this.hold(`${name}.mounts.${hash(json)}.json`, json, "application/json; charset=utf-8");
			this.pin(url);
			this.manifests.set(families.urls[0]!, url);
		}
	}

	/** The `"families"` chunking's settings, when it is on. */
	private get familyOptions(): FamilyChunking | undefined {
		const chunking = this.options.chunking;
		if (chunking === "families") return { mode: "families" };
		return typeof chunking === "object" && chunking.mode === "families" ? chunking : undefined;
	}

	private get runtimeFlags(): Record<string, string> {
		return {
			NATSU_FIRST_LOAD: String(Boolean(this.options.firstLoad)),
			NATSU_CHUNKS: String(Boolean(this.options.prefetchChunks)),
		};
	}

	/** Whether `minify` turns on minification for this kind of entry. */
	private minifies(kind: "styles" | "scripts"): boolean {
		const minify = this.options.minify;
		return typeof minify === "object" ? Boolean(minify[kind]) : Boolean(minify);
	}

	/** Decide which classes can be renamed, and to what. */
	private get markupPaths(): string[] | undefined {
		return this.options.mangle?.markup ?? (this.options.mangle ? this.given.discover?.templates : undefined);
	}

	private async planClasses(rewritable: string[] = []): Promise<void> {
		this.classes = new Map();
		const mangle = this.options.mangle;
		if (!mangle) return;

		const css: string[] = [];
		for (const files of Object.values(this.options.styles ?? {})) {
			for (const file of files) css.push(await readFile(file, "utf8").catch(() => ""));
		}
		const scripts = await readAll(mangle.scripts ?? []);
		const markup = await readAll(this.markupPaths ?? []);
		scripts.push(...this.remoteScripts);
		if (mangle.literals) {
			for (const file of Object.values(this.options.files ?? {})) {
				if (/\.m?js$/.test(file)) scripts.push(await readFile(file, "utf8").catch(() => ""));
			}
		}
		// A page's own <script> is a script, whatever file it sits in.
		for (const page of markup) {
			for (const m of page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
				if (!/type\s*=\s*["']?(text\/(template|x-template|html)|application\/(ld\+)?json)/i.test(m[1] ?? "")) {
					scripts.push(m[2] ?? "");
				}
			}
		}

		// A page's own <style> is not rewritten either, so what it styles
		// keeps its name.
		const keep = [...(mangle.keep ?? [])];
		for (const page of markup) {
			for (const m of page.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) keep.push(...cssClasses(m[1] ?? "").keys());
		}

		for (const style of this.remoteStyles) keep.push(...cssClasses(style).keys());
		const plan = planClassNames({
			css,
			scripts,
			markup,
			keep,
			...(rewritable.length > 0 && { rewritable }),
			...(mangle.readable && { readable: true }),
		});
		this.classes = plan.map;
		this.report.mangled = { renamed: plan.map.size, pinned: plan.pinned.size };
		this.safelist = this.translate(this.options.safelist ?? []);
	}

	/**
	 * What of a page the chunks of this sheet depend on: the classes and ids
	 * its rules name, and the classes that pull a lazy rule in early.
	 */
	private namesOf(css: string): { classes: Set<string>; ids: Set<string> } {
		const names = selectorNames(css);
		const lazyStyles = typeof this.options.lazyStyles === "object" ? this.options.lazyStyles : {};
		for (const marker of Object.keys(lazyStyles.whenPresent ?? {})) {
			names.classes.add(this.classes.get(marker) ?? marker);
		}
		return names;
	}

	/**
	 * A safelist names classes by their source names. The ones that were
	 * renamed are added by their new names, exactly.
	 */
	private translate(list: Array<string | RegExp>): Array<string | RegExp> {
		const out = [...list];
		for (const [from, to] of this.classes) {
			const kept = list.some((entry) => typeof entry === "string" ? from === entry || from.includes(entry) : entry.test(from));
			if (kept) out.push(new RegExp(`^${to}$`));
		}
		return out;
	}

	private async bundleScripts(): Promise<ModuleBundle | null> {
		const scripts = Object.entries(this.options.scripts ?? {});
		if (scripts.length === 0) return null;

		const built = await Bun.build({
			entrypoints: scripts.map(([, file]) => file),
			target: "browser",
			format: "esm",
			// What makes two entry points that import the same module ship it
			// once: the shared part becomes a chunk they both import.
			splitting: true,
			minify: this.minifies("scripts"),
			define: this.runtimeFlags,
			naming: { entry: "[name].[hash].[ext]", chunk: "[name].[hash].[ext]", asset: "[name].[hash].[ext]" },
			metafile: Boolean(this.familyOptions || this.options.prefetchChunks || this.options.firstLoad?.preload),
		} as Parameters<typeof Bun.build>[0]);

		if (!built.success) {
			for (const message of built.logs) log.error(`[<red>assets</red>] ${String(message)}`);
			return null;
		}
		const outputs: ModuleBundle["outputs"] = [];
		for (const output of built.outputs) outputs.push({ file: basename(output.path), text: await output.text(), entry: output.kind === "entry-point" });
		return { outputs, metafile: (built as { metafile?: Metafile }).metafile };
	}

	private renameLiterals(bundle: ModuleBundle): ModuleBundle {
		const rewritten = bundle.outputs.map((output) => rewriteScriptClasses(output.text, this.classes));
		const edits = rewritten.reduce((sum, result) => sum + result.edits, 0);
		if (edits === 0) return bundle;
		this.literalEdits = true;
		if (this.report.mangled) this.report.mangled.literals = (this.report.mangled.literals ?? 0) + edits;
		const salt = hash(JSON.stringify([...this.classes])).slice(0, 8);
		const names = bundle.outputs.map((output): [string, string] => [output.file, output.file.replace(/(\.m?js)$/, `_${salt}$1`)]);
		const swap = (text: string): string => {
			let out = text;
			for (const [from, to] of names) if (from !== to) out = out.split(from).join(to);
			return out;
		};
		return {
			outputs: bundle.outputs.map((output, n) => ({ ...output, file: names[n]![1], text: swap(rewritten[n]!.code) })),
			metafile: bundle.metafile ? (JSON.parse(swap(JSON.stringify(bundle.metafile))) as Metafile) : undefined,
		};
	}

	private async buildScripts(given?: ModuleBundle | null): Promise<void> {
		const scripts = Object.entries(this.options.scripts ?? {});
		const found = given === undefined ? await this.bundleScripts() : given;
		if (!found) return;
		const bundle = this.options.mangle?.literals && this.classes.size > 0 ? this.renameLiterals(found) : found;
		this.metafile = bundle.metafile;

		// `[name]` in the naming pattern is the entry file's basename without
		// its extension, which is what ties an output back to the name the
		// caller asked for.
		const byStem = new Map(scripts.map(([name, file]) => [stemOf(file), name]));
		for (const output of bundle.outputs) {
			const file = output.file;
			const body = output.text;
			const url = this.hold(file, body, "text/javascript; charset=utf-8");
			if (!output.entry) {
				this.report.shared.push(url);
				continue;
			}
			const name = byStem.get(stemOf(file)) ?? stemOf(file);
			this.pin(url);
			this.entries.set(name, url);
			this.report.sizes[name] = { from: await sourceSize(this.options.scripts?.[name]), to: body.length };
		}
	}

	private async bundleClassicScripts(): Promise<ClassicBundle[]> {
		const out: ClassicBundle[] = [];
		for (const [name, file] of Object.entries(this.options.classicScripts ?? {})) {
			const options = {
				entrypoints: [file],
				target: "browser",
				format: "iife",
				splitting: false,
				minify: this.minifies("scripts"),
				define: this.runtimeFlags,
				metafile: true,
			} as Parameters<typeof Bun.build>[0];
			let built = await Bun.build(options);
			if (built.success && isCommonJsEntry((built as { metafile?: Metafile }).metafile, file)) {
				built = await Bun.build({ ...options, plugins: [classicScope(file)] });
			}
			if (!built.success || !built.outputs[0]) {
				for (const message of built.logs) log.error(`[<red>assets</red>] ${String(message)}`);
				continue;
			}
			out.push({ name, file, text: await built.outputs[0].text() });
		}
		return out;
	}

	private async buildClassicScripts(given?: ClassicBundle[]): Promise<void> {
		const literals = Boolean(this.options.mangle?.literals) && this.classes.size > 0;
		for (const { name, file, text } of given ?? (await this.bundleClassicScripts())) {
			let body = text;
			if (literals) {
				const result = rewriteScriptClasses(text, this.classes);
				body = result.code;
				if (result.edits > 0) {
					this.literalEdits = true;
					if (this.report.mangled) this.report.mangled.literals = (this.report.mangled.literals ?? 0) + result.edits;
				}
			}
			const url = this.hold(`${name}.${hash(body)}.js`, body, "text/javascript; charset=utf-8");
			this.pin(url);
			this.entries.set(name, url);
			this.report.sizes[name] = { from: await sourceSize(file), to: body.length };
		}
	}

	/**
	 * The navigation runtime, built as a classic script (an IIFE: it is a
	 * plain `<script defer>` in the head), and the build id that goes into
	 * every page's document key: a hash of the manifest, so a deploy that
	 * changes any entry makes the next navigation a real load. In development
	 * the runtime is built unminified with its console diagnostics (the
	 * `NATSU_DEV` define the runtime reads); otherwise minified, whatever
	 * `minify` says, because every visitor downloads it.
	 */
	private watcher = "";

	private async buildWatcher(): Promise<void> {
		this.watcher = "";
		if (this.familyOptions?.link !== "markup") return;
		const file = fileURLToPath(new URL("./client/styles-boot.ts", import.meta.url));
		const dev = config.General.development;
		const built = await Bun.build({ entrypoints: [file], target: "browser", format: "iife", splitting: false, minify: !dev });
		if (!built.success || !built.outputs[0]) {
			for (const message of built.logs) log.error(`[<red>assets</red>] ${String(message)}`);
			return;
		}
		const body = await built.outputs[0].text();
		const url = this.hold(`natsu-styles.${hash(body)}.js`, body, "text/javascript; charset=utf-8");
		this.pin(url);
		this.watcher = url;
		if (this.navigation) this.navigation.scripts = [url];
	}

	private async buildNavigation(): Promise<void> {
		const navigation = this.navigation;
		if (!navigation) return;
		const file = fileURLToPath(new URL("./client/navigate.ts", import.meta.url));
		const dev = config.General.development;
		const built = await Bun.build({
			entrypoints: [file],
			target: "browser",
			format: "iife",
			splitting: false,
			minify: !dev,
			define: {
				NATSU_DEV: dev ? "true" : "false",
				...this.runtimeFlags,
				"process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
			},
		});
		if (!built.success || !built.outputs[0]) {
			for (const message of built.logs) log.error(`[<red>assets</red>] ${String(message)}`);
		} else {
			const body = await built.outputs[0].text();
			const url = this.hold(`${RUNTIME_ENTRY}.${hash(body)}.js`, body, "text/javascript; charset=utf-8");
			this.pin(url);
			this.entries.set(RUNTIME_ENTRY, url);
			this.report.sizes[RUNTIME_ENTRY] = { from: await sourceSize(file), to: body.length };
		}
		navigation.runtime = this.url(RUNTIME_ENTRY);
		navigation.buildId = Bun.hash(JSON.stringify(this.manifest())).toString(36);
	}

	private async buildPwa(): Promise<void> {
		const pwa = this.pwa;
		if (!pwa) return;
		const file = fileURLToPath(new URL("./client/pwa.ts", import.meta.url));
		const built = await Bun.build({ entrypoints: [file], target: "browser", format: "iife", splitting: false, minify: !config.General.development });
		if (!built.success || !built.outputs[0]) {
			for (const message of built.logs) log.error(`[<red>assets</red>] ${String(message)}`);
			return;
		}
		const body = await built.outputs[0].text();
		const url = this.hold(`${PWA_ENTRY}.${hash(body)}.js`, body, "text/javascript; charset=utf-8");
		this.pin(url);
		this.entries.set(PWA_ENTRY, url);
		this.report.sizes[PWA_ENTRY] = { from: await sourceSize(file), to: body.length };
	}

	private finishPwa(): void {
		const pwa = this.pwa;
		const navigation = this.navigation;
		if (!pwa || !navigation) return;
		const script = this.url(PWA_ENTRY);
		navigation.pwa = { head: pwa.headTags(), script: (nonce) => (script ? pwa.scriptTag(script, nonce) : "") };
		pwa.build(navigation.buildId, [...this.entries.values()].filter((url) => url.endsWith(".js")));
	}

	private async loadFiles(): Promise<void> {
		for (const [name, file] of Object.entries(this.options.files ?? {})) {
			const media = mediaType(file);
			let body: AssetBody;
			try {
				body = media?.binary ? new Uint8Array(await readFile(file)) : await readFile(file, "utf8");
			} catch {
				log.warn(`[<yellow>assets</yellow>] missing file <cyan>${file}</cyan>`);
				continue;
			}
			const ext = file.slice(file.lastIndexOf("."));
			const type = media?.type ?? (ext === ".css" ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
			const url = this.hold(`${name}.${hash(body)}${ext}`, body, type);
			this.pin(url);
			this.fileUrls.set(name, { url, size: body.length, linked: media !== undefined && !/\.(?:css|m?js)$/i.test(ext) });
		}
	}

	private buildFiles(): void {
		for (const name of Object.keys(this.options.files ?? {})) {
			const held = this.fileUrls.get(name);
			if (!held) continue;
			this.entries.set(name, held.url);
			this.report.sizes[name] = { from: held.size, to: held.size };
		}
	}

	/**
	 * Keep a chunk in memory and write it out, and return its URL. The
	 * brotli and gzip copies are made on libuv's thread pool, so the request
	 * that built a chunk never waits for its compression.
	 */
	private hold(file: string, body: AssetBody, type: string): string {
		if (!this.files.has(file)) {
			this.keep(file, body, type);
			this.write(file, body);
		}
		return `${this.options.publicPath}/${file}`;
	}

	/** Keep a chunk in memory and start its compressed copies. */
	private keep(file: string, body: AssetBody, type: string): void {
		this.files.set(file, { body, type });
		if (mediaType(file)?.compress === false) return;
		const copies = precompress(body).then(
			(made) => {
				if (this.encoding.get(file) !== copies) return undefined;
				this.encoding.delete(file);
				this.encoded.set(file, made);
				return made;
			},
			() => {
				if (this.encoding.get(file) === copies) this.encoding.delete(file);
				return undefined;
			},
		);
		this.encoding.set(file, copies);
	}

	/**
	 * Write a chunk to `outDir` under a temporary name, then rename it into
	 * place: another process, or this one after a crash, sees the whole file
	 * or none of it. On disk is how a restarted process or another one serves
	 * a chunk it did not build; this process serves from memory either way.
	 */
	private write(file: string, body: AssetBody): void {
		const target = join(this.options.outDir, file);
		const temporary = `${target}.${process.pid}.${(++writeCount).toString(36)}.tmp`;
		const done = writeFile(temporary, body)
			.then(() => rename(temporary, target))
			.catch(() => unlink(temporary).catch(() => {}));
		this.writes.add(done);
		void done.finally(() => this.writes.delete(done));
	}

	/**
	 * Resolves once every chunk built so far is on disk and compressed. For
	 * tests, and for a server that wants to shut down cleanly.
	 */
	public async settled(): Promise<void> {
		await Promise.all([...this.writes, ...this.encoding.values()]);
	}

	/** An entry's file stays in memory for good: pages link it by name. */
	private pin(url: string): void {
		this.pinned.add(basename(url));
	}

	/**
	 * A chunk this process does not hold but wrote earlier, or another
	 * process sharing `outDir` wrote: a page rendered before a restart still
	 * links it.
	 */
	private async fromDisk(file: string): Promise<HeldAsset | undefined> {
		const type = typeOf(file);
		if (!type || !/^[\w.-]+$/.test(file) || this.reserved(file)) return undefined;
		let body: AssetBody;
		try {
			body = mediaType(file)?.binary ? new Uint8Array(await readFile(join(this.options.outDir, file))) : await readFile(join(this.options.outDir, file), "utf8");
		} catch {
			return undefined;
		}
		// A name this pipeline gave carries the hash of its contents: a file
		// that does not match it (cut short by a crash before writes were
		// atomic) is not that chunk, and must never go out as immutable.
		const named = /\.([0-9a-f]{10})\.[a-z0-9]+$/.exec(file)?.[1];
		if (named !== undefined && hash(body) !== named) return undefined;
		if (named === undefined && !/\.(?:css|m?js|json)$/.test(file)) return undefined;
		if (!this.files.has(file)) {
			this.keep(file, body, type);
			if (named === undefined) this.unverified.add(file);
			this.remember(`disk:${file}`, `${this.options.publicPath}/${file}`, [file]);
		}
		return this.files.get(file);
	}

	/**
	 * What to send for a stylesheet chunk nobody has: the whole stylesheet
	 * it was cut from, which styles any page it could have, or nothing for a
	 * lazy half, whose rules the whole sheet already carries. A page that
	 * outlived the process that rendered it stays styled.
	 */
	private reserved(file: string): boolean {
		const prebuilt = this.given.prebuilt;
		const remote = this.given.remote;
		return file === PREBUILT_MANIFEST ||
			file === REMOTE_LOCK ||
			(typeof prebuilt === "object" && prebuilt.manifest !== undefined && file === basename(prebuilt.manifest)) ||
			(typeof remote === "object" && remote.lockfile !== undefined && file === basename(remote.lockfile));
	}

	private standIn(file: string): HeldAsset | undefined {
		// Renamed classes differ from one build to the next, so a page from
		// another build would get another build's names: no stand-in then.
		if (!file.endsWith(".css") || this.classes.size > 0) return undefined;
		const stem = stemOf(file);
		const later = stem.endsWith("-later");
		const name = later ? stem.slice(0, -"-later".length) : stem;
		const url = this.entries.get(name);
		if (!url || !this.sources.has(name)) return undefined;
		// A family chunk (`site.mu.<hash>.css`) is in the whole sheet too.
		if (later || basename(file).split(".").length === 4) return { body: "", type: "text/css; charset=utf-8" };
		return this.files.get(basename(url));
	}
}

/**
 * The inline script that links a page's lazy stylesheet: on the first
 * pointer, key, focus or scroll event — ahead of the click that opens a
 * menu, so the menu never draws unstyled — or as soon as an element
 * carrying one of `triggers` appears, whichever is first. It sits right
 * after the eager <link> and puts the lazy one after that, so the cascade
 * keeps the order the stylesheets were written in. Under a CSP that allows
 * inline scripts by nonce it carries the answer's nonce, or it would never
 * run and the lazy rules never load.
 */
function lazyLoader(url: string, triggers: string[], nonce: string | undefined): string {
	const open = nonce ? `<script nonce="${nonce}">` : "<script>";
	return `${open}${LOADER_HEAD}${JSON.stringify(triggers.join(","))}${LOADER_MIDDLE}${JSON.stringify(url)}${LOADER_TAIL}`;
}

/** A lazy loader's text after its opening tag and up to its selector (shared with navigation, which leaves it out of the shell). */
const LOADER_HEAD = LAZY_LOADER_HEAD;
/** Its text between the selector and the lazy stylesheet's URL. */
const LOADER_MIDDLE = ',c=n=>n.nodeType==1&&(n.matches(S)||!!n.querySelector(S)),o=new MutationObserver(m=>{for(const r of m)if(r.type=="attributes"?c(r.target):[...r.addedNodes].some(c))return g()}),g=()=>{if(d)return;d=1;o.disconnect();for(const e of E)removeEventListener(e,g,!0);const l=document.createElement("link");l.rel="stylesheet";l.href=';
/** Its text after the URL. */
const LOADER_TAIL = ';a.after(l)};S&&o.observe(document.documentElement,{subtree:!0,childList:!0,attributes:!0,attributeFilter:["class","id"]});for(const e of E)addEventListener(e,g,{capture:!0,passive:!0})})()</script>';
/** What a module bundle imports: a quoted path to another `.js` file. */
const IMPORTED = /["'](?:\.\/|\/[\w./-]*\/)?([\w.-]+\.m?js)["']/g;

/** A `mount()` call site in a module entry's graph. */
interface MountSite {
	id: number;
	selector: string;
	/** What a page must hold to match the selector; undefined when it cannot be read: every page may. */
	needs: SelectorNeeds[] | undefined;
	/** The source module the loader imports. */
	chunk: string;
	/** What that chunk and what it imports can write. */
	classes: ScriptClasses;
	/** Family sheet -> family -> what else a page must hold for those classes to need it (see `familiesNeedingOnly`). */
	rest: Map<string, Map<number, string[][]>>;
}

/** The part of Bun's metafile this reads. */
type Metafile = BundleMeta;

function isCommonJsEntry(metafile: Metafile | undefined, file: string): boolean {
	const inputs = (metafile as { inputs?: Record<string, { format?: string }> } | undefined)?.inputs ?? {};
	const entry = resolvePath(file);
	return Object.entries(inputs).some(([path, input]) => input.format === "cjs" && resolvePath(path) === entry);
}

function classicScope(file: string): Bun.BunPlugin {
	const entry = resolvePath(file);
	return {
		name: "natsu-classic-scope",
		setup(build) {
			build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
				if (resolvePath(args.path) !== entry) return undefined as never;
				const loader = (/\.[cm]?([jt]sx?)$/.exec(entry)?.[1] ?? "js") as "js" | "jsx" | "ts" | "tsx";
				return { contents: `(function (module, exports) {\n${await readFile(entry, "utf8")}\n}).call(globalThis);`, loader };
			});
		},
	};
}

interface ModuleBundle {
	outputs: Array<{ file: string; text: string; entry: boolean }>;
	metafile: Metafile | undefined;
}

interface ClassicBundle {
	name: string;
	file: string;
	text: string;
}

interface SavedState {
	styles: string[];
	sourcesMinified: boolean;
	classes: Map<string, string>;
	families: Map<string, { partition: CSSPartition; urls: string[]; classes: string[] }>;
	scriptUses: Map<string, ScriptClasses>;
	mountSites: Map<string, MountSite[]>;
	manifests: Map<string, string>;
	rewrite: Record<string, string>;
	remoteUrls: Set<string>;
	chunkGraph: ChunkGraph | null;
	chunksTag: string;
	literalEdits: boolean;
	report: AssetReport;
}

const PREBUILT_MANIFEST = "natsu-assets.json";
const REMOTE_LOCK = "natsu-assets.lock.json";
const CHUNKS_META = '<meta name="natsu-chunks"';
const BLOCKABLE_TAG = /<(?:script|link)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const BLOCKABLE_REF = /\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const WARM_NAME = /^[\w.-]{1,64}$/;
const OWN_IDLE = fileURLToPath(new URL("./client/idle.ts", import.meta.url));

let version: Promise<string> | undefined;

function natsuVersion(): Promise<string> {
	return (version ??= readFile(new URL("../package.json", import.meta.url), "utf8").then(
		(text) => String((JSON.parse(text) as { version?: unknown }).version ?? "0"),
		() => "0",
	));
}

function pack(value: unknown): JsonValue {
	if (value instanceof Map) return { $map: [...value].map(([key, item]): JsonValue => [pack(key), pack(item)]) };
	if (value instanceof Set) return { $set: [...value].map(pack) };
	if (Array.isArray(value)) return value.map(pack);
	if (value !== null && typeof value === "object") {
		const out: Record<string, JsonValue> = {};
		for (const [key, item] of Object.entries(value)) if (item !== undefined && typeof item !== "function") out[key] = pack(item);
		return out;
	}
	if (typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return null;
}

function unpack(value: JsonValue): unknown {
	if (Array.isArray(value)) return value.map(unpack);
	if (value === null || typeof value !== "object") return value;
	const keys = Object.keys(value);
	if (keys.length === 1 && keys[0] === "$map" && Array.isArray(value.$map)) {
		const out = new Map<unknown, unknown>();
		for (const pair of value.$map) if (Array.isArray(pair) && pair.length === 2) out.set(unpack(pair[0]!), unpack(pair[1]!));
		return out;
	}
	if (keys.length === 1 && keys[0] === "$set" && Array.isArray(value.$set)) return new Set(value.$set.map(unpack));
	const out: Record<string, unknown> = {};
	for (const key of keys) if (key !== "__proto__") out[key] = unpack(value[key]!);
	return out;
}

function restoreMap<K, V>(target: Map<K, V>, source: unknown): void {
	target.clear();
	if (source instanceof Map) for (const [key, item] of source as Map<K, V>) target.set(key, item);
}

interface ScriptGraph {
	/** Source -> what it imports: statically, by `import()`, and whether that `import()` is only ever a mount's loader. */
	edges: Map<string, Array<{ to: string; dynamic: boolean; mount: boolean }>>;
	sites: Array<{ selector: string; from: string; module: string }>;
	texts: Map<string, string>;
	/** Output file -> the source it was built from, for entries and dynamically imported modules. */
	entries: Map<string, string>;
}

/**
 * The source graph of a module build, from Bun's metafile: each source's
 * static imports and dynamic ones, a dynamic one marked `mount` when every
 * `import()` of it in that source is the loader of a `mount("<selector>",
 * () => import("<module>"))` call; the mount sites found; the source each
 * output was built from; and each source's text. Read per source rather than
 * per output, because a shared output chunk holds modules a page may never
 * load.
 */
async function scriptGraph(metafile: Metafile): Promise<ScriptGraph> {
	const edges = new Map<string, Array<{ to: string; dynamic: boolean; mount: boolean }>>();
	const sites: ScriptGraph["sites"] = [];
	const texts = new Map<string, string>();
	for (const [input, info] of Object.entries(metafile.inputs)) {
		const source = await readFile(input, "utf8").catch(() => "");
		texts.set(input, source);
		const found = info.imports.some((entry) => entry.kind === "dynamic-import") ? mountCalls(source) : [];
		const list: Array<{ to: string; dynamic: boolean; mount: boolean }> = [];
		for (const entry of info.imports) {
			if (entry.kind !== "dynamic-import") {
				list.push({ to: entry.path, dynamic: false, mount: false });
				continue;
			}
			const to = entry.entryPoint;
			if (!to) continue;
			const calls = found.filter((call) => call.spec === entry.original);
			const mount = calls.length > 0 && calls.length === countImports(source, entry.original ?? "");
			list.push({ to, dynamic: true, mount });
			if (mount) for (const call of calls) sites.push({ selector: call.selector, from: input, module: to });
		}
		edges.set(input, list);
	}
	const entries = new Map<string, string>();
	for (const [output, info] of Object.entries(metafile.outputs)) if (info.entryPoint) entries.set(basename(output), info.entryPoint);
	return { edges, sites, texts, entries };
}

/**
 * The `mount("<selector>", () => import("<module>"))` calls in a source that
 * imports `mount` from natsu's `client/mount`, under whatever local name: the
 * selector and the specifier, both plain string literals. Anything else
 * (a selector built at run time, a loader that does more) is not one.
 */
function mountCalls(source: string): Array<{ selector: string; spec: string }> {
	const out: Array<{ selector: string; spec: string }> = [];
	for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']*client\/mount(?:\.ts)?)["']/g)) {
		for (const part of (m[1] ?? "").split(",")) {
			const names = /^\s*mount(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
			if (!names) continue;
			const local = (names[1] ?? "mount").replace(/\$/g, "\\$");
			const call = new RegExp(`(?<![\\w$.])${local}\\(\\s*(["'\`])((?:\\\\.|(?!\\1)[^\\\\$])*)\\1\\s*,\\s*\\(\\s*\\)\\s*=>\\s*import\\(\\s*(["'])([^"'\\n]+)\\3\\s*\\)\\s*,?\\s*\\)`, "g");
			for (const c of source.matchAll(call)) out.push({ selector: (c[2] ?? "").replace(/\\(.)/g, "$1"), spec: c[4]! });
		}
	}
	return out;
}

/** How many `import("<spec>")` a source holds. */
function countImports(source: string, spec: string): number {
	const quoted = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return [...source.matchAll(new RegExp(`import\\(\\s*["'\`]${quoted}["'\`]\\s*\\)`, "g"))].length;
}

/** Every node reachable from `start`, itself included. */
function reachable(start: string, next: (node: string) => string[]): Set<string> {
	const seen = new Set([start]);
	const queue = [start];
	while (queue.length > 0) for (const node of next(queue.pop()!)) if (!seen.has(node)) seen.add(node), queue.push(node);
	return seen;
}

/**
 * Whether a page may match a selector, read from its text: for one selector
 * of the list, every element name, class, id and attribute name it needs
 * appears in the page. Text that only looks like one counts too: matching
 * too often only links a family early.
 */
function mayMatch(page: string, needs: SelectorNeeds[] | undefined): boolean {
	if (!needs) return true;
	const has = (pattern: string) => new RegExp(pattern, "i").test(page);
	const quote = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return needs.some(
		(need) =>
			need.tags.every((tag) => has(`<${quote(tag)}[\\s/>]`)) &&
			need.classes.every((name) => page.includes(name)) &&
			need.ids.every((id) => has(quote(id))) &&
			need.attributes.every((name) => has(`\\s${quote(name)}(?=[\\s=/>])`)),
	);
}

/** Every script tag: its attributes and its text. */
const SCRIPT_TAG = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
/** The prefetch links `"families"` chunking writes. */
const PREFETCH_TAG = /<link rel="prefetch" href="[^"]*" data-natsu-prefetch>/g;

/** A lazy loader as `rewrite` writes it, before any answer's nonce. */
const LOADER_START = `<script>${LOADER_HEAD}`;

/**
 * The loader without a nonce that starts at `at`, read back: its selector,
 * the URL it loads, and where it ends. Nothing unless every byte of it is
 * what `lazyLoader` writes for those two, each spelled as JSON.stringify
 * spells it.
 */
function readLoader(text: string, at: number): { selector: string; url: string; end: number } | undefined {
	let next = at + LOADER_START.length;
	const selector = jsonStringAt(text, next);
	if (selector === undefined) return undefined;
	next += selector.length;
	if (!text.startsWith(LOADER_MIDDLE, next)) return undefined;
	next += LOADER_MIDDLE.length;
	const url = jsonStringAt(text, next);
	if (url === undefined) return undefined;
	next += url.length;
	if (!text.startsWith(LOADER_TAIL, next)) return undefined;
	return { selector: selector.value, url: url.value, end: next + LOADER_TAIL.length };
}

/** A string in double quotes, escapes and all. */
const JSON_STRING = /"(?:[^"\\]|\\.)*"/y;

/** The JSON string at `at`, if JSON.stringify would spell its value just so: its value and length. */
function jsonStringAt(text: string, at: number): { value: string; length: number } | undefined {
	JSON_STRING.lastIndex = at;
	const literal = JSON_STRING.exec(text)?.[0];
	if (literal === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(literal);
		return typeof value === "string" && JSON.stringify(value) === literal ? { value, length: literal.length } : undefined;
	} catch {
		return undefined;
	}
}

/** The nonce this answer's own Content-Security-Policy allows inline scripts by (see `scriptNonce`). */
function cspNonce(ctx: Context): string | undefined {
	return scriptNonce(ctx.response.headersInitialized ? ctx.response.headers.get("content-security-policy") : null);
}

/**
 * Every file under the given files and directories, as text. An entry that
 * starts with `!` leaves that path out.
 */
async function readAll(paths: string[]): Promise<string[]> {
	return [...(await readFiles(paths)).values()];
}

async function readFiles(paths: string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const skip = paths.filter((p) => p.startsWith("!")).map((p) => p.slice(1).replace(/\/$/, ""));
	const visit = async (path: string): Promise<void> => {
		if (skip.some((s) => path === s || path.startsWith(`${s}/`))) return;
		const info = await stat(path).catch(() => undefined);
		if (!info) return;
		if (info.isDirectory()) {
			for (const entry of (await readdir(path)).sort()) await visit(join(path, entry));
			return;
		}
		if (/\.(m?js|ts|uwu|html?)$/.test(path)) out.set(path, await readFile(path, "utf8"));
	};
	for (const path of paths) if (!path.startsWith("!")) await visit(path);
	return out;
}

const INCLUDE = /\{\{>\s*([\w./-]+)/g;

async function pageSamples(paths: string[]): Promise<string[]> {
	const files = await readFiles(paths);
	const byName = new Map<string, string>();
	for (const path of files.keys()) {
		const name = path.replace(/\.uwu$/, "");
		for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) if (!byName.has(name.slice(at + 1))) byName.set(name.slice(at + 1), path);
	}
	const expand = (path: string, seen: Set<string>): string => {
		if (seen.has(path)) return "";
		seen.add(path);
		const text = files.get(path) ?? "";
		let out = text;
		for (const match of text.matchAll(INCLUDE)) {
			const target = byName.get(match[1]!) ?? byName.get(`partials/${match[1]!}`);
			if (target) out += expand(target, seen);
		}
		return out;
	};
	const layouts = [...files.keys()].filter((path) => /\/_[^/]*\.uwu$/.test(path));
	const partial = (path: string) => /\/partials\//.test(path);
	const pages = [...files.keys()].filter((path) => path.endsWith(".uwu") && !partial(path) && !layouts.includes(path));
	if (pages.length === 0) return [...files.values()];
	return pages.map((page) => {
		const around = layouts.filter((layout) => page.startsWith(layout.slice(0, layout.lastIndexOf("/") + 1)));
		return [page, ...around].map((path) => expand(path, new Set())).join("\n");
	});
}

/** `site.js` and `site.a1b2c3d4.js` both -> `site` */
function stemOf(file: string): string {
	return basename(file).split(".")[0] ?? file;
}

async function sourceSize(file: string | undefined): Promise<number> {
	if (!file) return 0;
	try {
		return (await readFile(file, "utf8")).length;
	} catch {
		return 0;
	}
}

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

type Encoded = { br?: Uint8Array; gzip?: Uint8Array };

/** Tells apart this process's temporary files. */
let writeCount = 0;

/** A chunk's brotli (top quality) and gzip copies, made on the thread pool. */
async function precompress(body: AssetBody): Promise<{ br: Uint8Array; gzip: Uint8Array }> {
	const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
	const [br, gz] = await Promise.all([
		brotli(bytes, {
			params: {
				[constants.BROTLI_PARAM_QUALITY]: 11,
				[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
				[constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
			},
		}),
		gzipAsync(bytes, { level: 9 }),
	]);
	return { br: new Uint8Array(br), gzip: new Uint8Array(gz) };
}

/** A chunk compressed at a level that costs well under a millisecond, for while its top-quality copy is made. */
function fastCopy(body: AssetBody, encoding: keyof Encoded): Uint8Array {
	const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
	if (encoding === "gzip") return new Uint8Array(gzipSync(bytes, { level: 6 }));
	return new Uint8Array(
		brotliCompressSync(bytes, {
			params: {
				[constants.BROTLI_PARAM_QUALITY]: 5,
				[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
				[constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
			},
		}),
	);
}

/** The type a chunk is served as, by its extension; undefined for anything else. */
function typeOf(file: string): string | undefined {
	return mediaType(file)?.type;
}

/** Short content hash. Long enough that a collision is not a real worry. */
function hash(body: AssetBody): string {
	return new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 10);
}

function chunkNeeds(partition: CSSPartition): Record<number, string[][]> {
	const out: Record<number, string[][]> = {};
	partition.chunks.forEach((chunk, n) => {
		if (n === 0) return;
		const lists = [...new Map(chunk.requires.map((list) => [[...list].sort().join(" "), [...list].sort()])).values()].sort((a, b) => a.length - b.length);
		const kept: string[][] = [];
		for (const list of lists) if (!kept.some((small) => small.every((name) => list.includes(name)))) kept.push(list);
		out[n] = kept;
	});
	return out;
}
