import { CHANNEL, SENTRY_DSN } from "../../../codesign-router/release-build.generated.mjs";
import { readReports } from "../../../codesign-router/consent.mjs";
import { clientConfigFromEnv, telemetryChoice } from "../../../codesign-router/config/unit-config.mjs";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { release } from "node:os";

//#region src/runtime/shim/fallback-report.ts
const REASONS = [
	"unknown-platform",
	"no-launcher",
	"macos-too-old",
	"quarantined"
];
const OSES = /* @__PURE__ */ new Set([
	"darwin",
	"linux",
	"win32",
	"freebsd",
	"openbsd",
	"netbsd",
	"sunos",
	"aix",
	"android"
]);
const ARCHES = /* @__PURE__ */ new Set([
	"arm",
	"arm64",
	"ia32",
	"loong64",
	"mips",
	"mipsel",
	"ppc",
	"ppc64",
	"riscv64",
	"s390",
	"s390x",
	"x64"
]);
const CHANNELS = /* @__PURE__ */ new Set([
	"stable",
	"next",
	"canary"
]);
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]{1,64})?$/;
const MAJOR = /^[0-9]{1,3}$/;
const TIMEOUT_MS = 3e3;
const WINDOW_MS = 864e5;
const REPORTS_A_DAY = 5;
/** The reason the sh launcher gave; nothing for any other value. */
function fallbackReason(env) {
	return REASONS.find((r) => r === env.IMGLY_CODESIGN_FALLBACK);
}
/** The facts of this process. */
function fallbackFacts(reason, env, release$1) {
	return {
		reason,
		os: process.platform,
		arch: process.arch,
		...process.platform === "darwin" && { darwin: release().split(".")[0] },
		node: process.versions.node.split(".")[0] ?? "",
		channel: env.IMGLY_CODESIGN_CHANNEL?.trim() || "canary",
		release: release$1
	};
}
/** The runtime's rule (clientConfigFromEnv, telemetryChoice), except that `cdsn telemetry off` always wins, as in the launcher. */
function reportConsent(env, paths, releaseBuild) {
	if (readReports(paths) === "off") return false;
	return telemetryChoice(clientConfigFromEnv(env, releaseBuild).telemetry, {}, releaseBuild).errors;
}
/** The envelope URL of the DSN: the baked one in a release build, else IMGLY_SENTRY_DSN. */
function sentryTarget(dsn) {
	let url;
	try {
		url = new URL(dsn);
	} catch {
		return;
	}
	const project = url.pathname.replace(/^\/+|\/+$/g, "");
	if (url.protocol !== "https:" && url.protocol !== "http:" || url.username === "" || project === "" || project.includes("/")) return void 0;
	return `${url.protocol}//${url.host}/api/${project}/envelope/?sentry_version=7&sentry_key=${encodeURIComponent(decodeURIComponent(url.username))}`;
}
const pick = (v, ok) => v !== void 0 && ok.has(v) ? v : "other";
/** The Sentry envelope of one fallback start: level info, since the start goes on. */
function fallbackEnvelope(facts, now, id) {
	const reason = fallbackReason({ IMGLY_CODESIGN_FALLBACK: facts.reason }) ?? "other";
	const os = pick(facts.os, OSES);
	const channel = pick(facts.channel, CHANNELS);
	const tags = {
		component: "shim",
		reason,
		os,
		arch: pick(facts.arch, ARCHES),
		...facts.darwin !== void 0 && { darwin: MAJOR.test(facts.darwin) ? facts.darwin : "other" },
		node: MAJOR.test(facts.node) ? facts.node : "other",
		channel
	};
	const release = facts.release !== void 0 && VERSION.test(facts.release) ? facts.release : "unknown";
	const head = {
		event_id: id,
		sent_at: now.toISOString()
	};
	const event = {
		event_id: id,
		timestamp: now.getTime() / 1e3,
		platform: "other",
		level: "info",
		release: `codesign-mcp@${release}`,
		environment: channel,
		exception: { values: [{
			type: "fallback",
			value: reason
		}] },
		fingerprint: fingerprint(reason, os),
		tags
	};
	return `${JSON.stringify(head)}\n{"type":"event"}\n${JSON.stringify(event)}\n`;
}
const fingerprint = (reason, os) => [
	"fallback",
	reason,
	os
];
/** Counts reports in logs/install-reports.json with the launcher: one per fingerprint and five in all per 24 hours.
*  A count it cannot read or write allows none. */
function allowReport(paths, print, now) {
	const file = join(paths.logs, "install-reports.json");
	let sent = [];
	try {
		const text = readFileSync(file, "utf8");
		const state = JSON.parse(text);
		if (state.sent !== void 0 && state.sent !== null) {
			if (!Array.isArray(state.sent)) return false;
			sent = state.sent;
		}
	} catch (err) {
		if (err.code !== "ENOENT") return false;
	}
	const kept = [];
	for (const s of sent) {
		const at = typeof s?.at === "string" ? Date.parse(s.at) : NaN;
		if (typeof s?.fingerprint !== "string" || Number.isNaN(at)) return false;
		if (now.getTime() - at >= WINDOW_MS) continue;
		if (s.fingerprint === print) return false;
		kept.push(s);
	}
	if (kept.length >= REPORTS_A_DAY) return false;
	kept.push({
		fingerprint: print,
		at: now.toISOString()
	});
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		mkdirSync(paths.logs, {
			recursive: true,
			mode: 448
		});
		writeFileSync(tmp, JSON.stringify({ sent: kept }), { mode: 384 });
		renameSync(tmp, file);
		return true;
	} catch {
		rmSync(tmp, { force: true });
		return false;
	}
}
/** Sends the fallback report when the user allows it. Never throws, and settles within its timeout. */
async function reportFallback(env, paths, opts) {
	try {
		const releaseBuild = opts.releaseBuild ?? true;
		if (!reportConsent(env, paths, releaseBuild)) return "off";
		const dsn = releaseBuild ? opts.baked ?? "https://10cdfd2ee884954aab53abe5a2878b75@o497090.ingest.us.sentry.io/4512209592909824" : env.IMGLY_SENTRY_DSN?.trim() ?? "";
		const target = dsn ? sentryTarget(dsn) : void 0;
		if (target === void 0) return "no-dsn";
		const now = opts.now ?? /* @__PURE__ */ new Date();
		if (!allowReport(paths, fingerprint(opts.facts.reason, pick(opts.facts.os, OSES)).join("/"), now)) return "limited";
		const body = fallbackEnvelope(opts.facts, now, randomBytes(16).toString("hex"));
		const notSent = (why) => {
			try {
				appendFileSync(paths.installLog, `${(/* @__PURE__ */ new Date()).toISOString()} error report not sent: ${why}\n`);
			} catch {}
			return "not-sent";
		};
		try {
			const res = await fetch(target, {
				method: "POST",
				headers: { "content-type": "application/x-sentry-envelope" },
				body,
				signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)
			});
			await res.body?.cancel().catch(() => void 0);
			return res.ok ? "sent" : notSent(`http ${res.status}`);
		} catch (err) {
			return notSent(err?.name === "TimeoutError" ? "timeout" : "network");
		}
	} catch {
		return "not-sent";
	}
}

//#endregion
export { fallbackEnvelope, fallbackFacts, fallbackReason, reportConsent, reportFallback };