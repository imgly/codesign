import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

//#region ../codesign-router/dist/consent.js
function load(paths) {
	let raw;
	try {
		raw = readFileSync(paths.consentJson, "utf8");
	} catch (err) {
		return err.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
	}
	try {
		return {
			kind: "parsed",
			value: JSON.parse(raw)
		};
	} catch {
		return { kind: "unreadable" };
	}
}
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
/** `off` only when the file says so: error reports are on by default, so an unreadable file does not turn them off. */
function readReports(paths) {
	const file = load(paths);
	return file.kind === "parsed" && isRecord(file.value) && file.value.reports === "off" ? "off" : void 0;
}

//#endregion
export { readReports };