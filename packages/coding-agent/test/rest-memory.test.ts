import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test, vi } from "bun:test";
import * as path from "node:path";
import { CHECK_MS, RELEASE_INTERVAL_MS, REST_MS, type RestSession, SessionRest } from "../src/session/rest-memory";

function open(rest: SessionRest) {
	const listeners = new Set<(state: "running" | "idle") => void>();
	let dispose = () => {};
	const session = {
		isRunActive: false as boolean,
		isStreaming: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		isBusyForSnapshot: false,
		subscribeRunState(listener: (state: "running" | "idle") => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		addDisposer(disposer: () => void) {
			dispose = disposer;
		},
	} satisfies RestSession;
	rest.watch(session);
	return {
		session,
		listeners,
		dispose: () => dispose(),
		run(state: "running" | "idle") {
			session.isRunActive = state === "running";
			for (const listener of listeners) listener(state);
		},
	};
}

describe("releasing compiled code at rest", () => {
	let shrink: Mock<() => void>;
	let rest: SessionRest;

	beforeEach(() => {
		vi.useFakeTimers();
		shrink = spyOn(Bun, "shrink").mockImplementation(() => {});
		rest = new SessionRest();
	});
	afterEach(() => {
		vi.useRealTimers();
		shrink.mockRestore();
	});

	test("a session left at its prompt from the start releases once", () => {
		open(rest);
		vi.advanceTimersByTime(REST_MS - CHECK_MS);
		expect(shrink).toHaveBeenCalledTimes(0);
		vi.advanceTimersByTime(CHECK_MS);
		expect(shrink).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(RELEASE_INTERVAL_MS * 3);
		expect(shrink).toHaveBeenCalledTimes(1);
	});

	test("a user who writes every few minutes pays at most once per interval", () => {
		const main = open(rest);
		vi.advanceTimersByTime(REST_MS);
		for (let elapsed = 0; elapsed + 180_000 < RELEASE_INTERVAL_MS; elapsed += 180_000) {
			main.run("running");
			main.run("idle");
			vi.advanceTimersByTime(180_000);
		}
		expect(shrink).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(180_000);
		expect(shrink).toHaveBeenCalledTimes(2);
	});

	test("an open run of any session holds it off, until that session is disposed", () => {
		open(rest);
		const subagent = open(rest);
		subagent.run("running");
		vi.advanceTimersByTime(REST_MS * 3);
		expect(shrink).toHaveBeenCalledTimes(0);
		subagent.dispose();
		vi.advanceTimersByTime(REST_MS + CHECK_MS);
		expect(shrink).toHaveBeenCalledTimes(1);
	});

	test.each([
		["a compaction, bash, eval or retry", { isBusyForSnapshot: true }, { isBusyForSnapshot: false }],
		["a queued message", { queuedMessageCount: 1 }, { queuedMessageCount: 0 }],
		["an admitted prompt", { hasAdmittedSubmission: true }, { hasAdmittedSubmission: false }],
	])("%s outside a run holds it off, and the rest starts over after it", (_, busy, done) => {
		const { session } = open(rest);
		Object.assign(session, busy);
		vi.advanceTimersByTime(REST_MS * 2);
		Object.assign(session, done);
		vi.advanceTimersByTime(REST_MS - CHECK_MS);
		expect(shrink).toHaveBeenCalledTimes(0);
		vi.advanceTimersByTime(CHECK_MS);
		expect(shrink).toHaveBeenCalledTimes(1);
	});

	test("nothing is released after the last session is disposed, idle or in a run", () => {
		const idle = open(rest);
		const busy = open(rest);
		busy.run("running");
		busy.dispose();
		idle.dispose();
		vi.advanceTimersByTime(RELEASE_INTERVAL_MS);
		expect(shrink).toHaveBeenCalledTimes(0);
		expect(idle.listeners.size + busy.listeners.size).toBe(0);
	});

	test("a Bun without shrink, or whose shrink throws, is left alone", () => {
		const original = Bun.shrink;
		try {
			Object.assign(Bun, { shrink: undefined });
			open(rest);
			expect(() => vi.advanceTimersByTime(REST_MS)).not.toThrow();
			const failing = vi.fn(() => {
				throw new Error("no longer supported");
			});
			Object.assign(Bun, { shrink: failing });
			open(new SessionRest());
			expect(() => vi.advanceTimersByTime(REST_MS)).not.toThrow();
			expect(failing).toHaveBeenCalledTimes(1);
		} finally {
			Object.assign(Bun, { shrink: original });
		}
	});
});

test("a pending release does not keep the process open", async () => {
	const module = path.join(import.meta.dir, "../src/session/rest-memory.ts");
	const script = `import { threadRest } from ${JSON.stringify(module)};
threadRest.watch({ subscribeRunState: () => () => {}, addDisposer() {} });`;
	const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit", timeout: 4000 });
	expect(await child.exited).toBe(0);
});
