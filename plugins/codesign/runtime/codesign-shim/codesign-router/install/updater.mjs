import { runtimePaths } from "../paths.mjs";
import { withFileLock } from "../lock.mjs";
import { olderBuild } from "./version.mjs";
import { InstallError, assertAcceptable, collect, currentVersion, fetchManifest, installRelease, readUpdateState, recordAccepted, writeUpdateState } from "./install.mjs";
import { versionsInUse } from "../units/leases.mjs";
import { agentPacksToUpdate, installAgentPack } from "./agent-packs.mjs";
import { existsSync } from "node:fs";
import { join } from "node:path";

//#region ../codesign-router/dist/install/updater.js
/** How old update.json's `lastCheck` may get before a check is due. */
const CHECK_EVERY_MS = 216e5;
/** How long an npx router waits for a newer release after the one it installed failed its start check here; then it
*  tries that one again (the failure may have been a slow first start). */
const REMOVED_WAIT_MS = 864e5;
/** One check or install at a time per home: the router's scheduled ones and `cdsn update`. */
const CHECK_LOCK = "update-check.lock";
/** A check is due when the last one is older than `everyMs`, unless a package manager manages the install. */
function checkDue(paths, everyMs = CHECK_EVERY_MS, now = Date.now()) {
	const { managed, lastCheck } = readUpdateState(paths);
	return managed !== true && (lastCheck ?? 0) + everyMs <= now;
}
/** Run `run` if a check is due and no other process checks now; true when it ran. */
async function checkWhenDue(paths, run, everyMs = CHECK_EVERY_MS) {
	try {
		return await withFileLock(join(paths.home, CHECK_LOCK), async () => {
			if (!checkDue(paths, everyMs)) return false;
			await run();
			return true;
		}, {
			maxWaitMs: 0,
			name: "update check"
		});
	} catch (err) {
		if (err instanceof Error && err.message.startsWith("update check lock")) return false;
		throw err;
	}
}
/** Why a build a package manager may replace (npx) does not install `runtime`, or undefined when it may. */
function olderThanOwn(runtime, ownVersion) {
	return ownVersion !== void 0 && olderBuild(runtime, ownVersion) ? `${runtime} is older than this CoDesign (${ownVersion}); waiting for a newer release` : void 0;
}
function createUpdater(home, opts = {}) {
	const paths = runtimePaths(home);
	const env = opts.env ?? process.env;
	let found;
	const check = async (signal) => {
		const state = readUpdateState(paths);
		const current = currentVersion(paths) ?? "none";
		if (state.managed === true) return {
			current,
			reason: "managed by a package manager: update it there"
		};
		const { lastCheckError: _, ...rest } = state;
		try {
			found = await fetchManifest(state.channel, {
				env,
				...opts.fetch ? { fetch: opts.fetch } : {},
				...signal !== void 0 ? { signal } : {}
			});
			assertAcceptable(paths, found);
		} catch (err) {
			if (err instanceof InstallError && err.kind === "stopped") throw err;
			const failed = {
				...rest,
				lastCheck: Date.now(),
				lastCheckError: err instanceof Error ? err.message : String(err)
			};
			writeUpdateState(paths, failed);
			throw err;
		}
		writeUpdateState(paths, {
			...rest,
			lastCheck: Date.now()
		});
		const removed = opts.keepIfNoPrevious === false && state.lastRollback?.reason === "probe-failed-removed" && state.lastRollback.version === found.runtime && Date.now() - state.lastRollback.at < 864e5;
		const older = olderThanOwn(found.runtime, opts.ownVersion);
		return {
			current,
			latest: found.runtime,
			...found.runtime === current ? { reason: "up to date" } : removed ? { reason: `${found.runtime} did not start here; waiting for a newer release` } : older !== void 0 ? { reason: older } : {}
		};
	};
	return {
		channel: () => readUpdateState(paths).channel,
		managed: () => readUpdateState(paths).managed === true,
		current: () => currentVersion(paths) ?? "none",
		check: () => check(),
		async apply({ signal } = {}) {
			const checked = await check(signal);
			if (found === void 0 || checked.reason !== void 0) return checked;
			if (readUpdateState(paths).managed === true) throw new InstallError("managed", "this install is managed by a package manager");
			const progress = opts.onProgress ?? (() => void 0);
			const installed = await installRelease({
				home,
				manifest: found,
				onProgress: progress,
				...opts.fetch ? { fetch: opts.fetch } : {},
				...signal !== void 0 ? { signal } : {},
				...opts.keepIfNoPrevious !== void 0 ? { keepIfNoPrevious: opts.keepIfNoPrevious } : {}
			});
			recordAccepted(paths, found);
			for (const agent of agentPacksToUpdate(paths, installed)) {
				if (signal?.aborted) break;
				try {
					await installAgentPack(paths, agent, progress, {
						manifest: found,
						version: installed,
						...opts.fetch ? { fetch: opts.fetch } : {},
						...signal !== void 0 ? { signal } : {}
					});
				} catch (err) {
					progress(`the ${agent} agent was not updated: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			return {
				current: installed,
				latest: installed,
				removed: collect(paths, versionsInUse(home))
			};
		},
		async setChannel(channel, opts = {}) {
			const state = readUpdateState(paths);
			const pending = state.downgrade !== void 0;
			if (state.channel === channel && existsSync(paths.updateJson) && !(opts.downgrade === false && pending)) return;
			const { downgrade: _, ...rest } = state;
			writeUpdateState(paths, {
				...rest,
				channel,
				...opts.downgrade !== false && state.channel !== channel && { downgrade: channel }
			});
		},
		schedule(run, everyMs = CHECK_EVERY_MS) {
			let timer;
			let stopped = false;
			const arm = (first) => {
				if (stopped) return;
				const left = (readUpdateState(paths).lastCheck ?? 0) + everyMs - Date.now();
				timer = setTimeout(() => {
					checkWhenDue(paths, run, everyMs).catch(() => false).finally(() => arm(false));
				}, left > 0 ? Math.min(left, everyMs) : first ? 0 : everyMs);
				timer.unref();
			};
			arm(true);
			return () => {
				stopped = true;
				clearTimeout(timer);
			};
		},
		collect() {
			if (currentVersion(paths) !== void 0) collect(paths, versionsInUse(home));
		}
	};
}

//#endregion
export { CHECK_EVERY_MS, CHECK_LOCK, REMOVED_WAIT_MS, checkDue, checkWhenDue, createUpdater, olderThanOwn };