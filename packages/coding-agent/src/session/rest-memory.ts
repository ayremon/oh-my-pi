/**
 * Gives compiled code back once every session of this JS thread has been at rest for a while.
 *
 * A run leaves machine code and bytecode behind for every function it entered. That is live
 * memory, so collections keep it, and Bun lets go of part of it only after ten minutes in which the
 * heap did not grow. A session waiting at its prompt has no use for it: what the next run needs is
 * compiled again.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "./agent-session";
import { isSessionSettled, type SessionSettleState } from "./session-settle";

/** Rest before code is given back. */
export const REST_MS = 120_000;
/** Least time between two releases, so a user who writes every few minutes does not pay for each pause. */
export const RELEASE_INTERVAL_MS = 600_000;
/** How often a rest looks for work that opens no run, such as a manual compaction or a user's bash command. */
export const CHECK_MS = 10_000;

export type RestSession = SessionSettleState &
	Pick<AgentSession, "isBusyForSnapshot" | "subscribeRunState" | "addDisposer">;

export class SessionRest {
	readonly #sessions = new Set<RestSession>();
	/** Armed while a release is owed; a release ends it until a run or a new session owes the next. */
	#timer: NodeJS.Timeout | undefined;
	#restingSince = 0;
	#releasedAt = Number.NEGATIVE_INFINITY;

	/** Count `session` in until it is disposed. Opening it owes a release too: start-up compiles the most. */
	watch(session: RestSession): void {
		this.#sessions.add(session);
		const unsubscribe = session.subscribeRunState(() => this.#restart());
		session.addDisposer(() => {
			unsubscribe();
			this.#sessions.delete(session);
			if (this.#sessions.size > 0) return;
			clearTimeout(this.#timer);
			this.#timer = undefined;
		});
		this.#restart();
	}

	#restart(): void {
		this.#restingSince = performance.now();
		if (!this.#timer) this.#arm();
	}

	#arm(): void {
		this.#timer = setTimeout(() => this.#check(), CHECK_MS);
		this.#timer.unref();
	}

	#check(): void {
		const now = performance.now();
		for (const session of this.#sessions) {
			if (session.isBusyForSnapshot || !isSessionSettled(session)) this.#restingSince = now;
		}
		if (now - this.#restingSince < REST_MS || now - this.#releasedAt < RELEASE_INTERVAL_MS) return this.#arm();
		this.#timer = undefined;
		this.#releasedAt = now;
		try {
			// Once no JS is on the stack: drops this thread's compiled code, collects, and returns free pages.
			// Deprecated, and no other call does it: `Bun.gc(true)` keeps the machine code.
			Bun.shrink?.();
		} catch (error) {
			logger.debug("Releasing compiled code failed", { error: String(error) });
		}
	}
}

/** The rest of this JS thread's sessions. */
export const threadRest = new SessionRest();
