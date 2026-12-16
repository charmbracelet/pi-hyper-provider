import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const hyperModule = new URL("../src/hyper.js", import.meta.url).href;
const tsxLoader = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
const probeScript = [
	"const hyper = await import(process.env.HYPER_TEST_MODULE);",
	"process.stdout.write(JSON.stringify({ baseUrl: hyper.HYPER_BASE_URL, apiBaseUrl: hyper.HYPER_API_BASE_URL }));",
].join("\n");

function loadHyper(hyperUrl?: string): { status: number | null; stdout: string; stderr: string } {
	const env: Record<string, string | undefined> = { ...process.env, HYPER_TEST_MODULE: hyperModule };
	if (hyperUrl === undefined) delete env.HYPER_URL;
	else env.HYPER_URL = hyperUrl;
	const child = spawnSync(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", probeScript], {
		env,
		encoding: "utf8",
		timeout: 30_000,
	});
	return { status: child.status, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
}

function loadHyperUrls(hyperUrl?: string): { baseUrl: string; apiBaseUrl: string } {
	const child = loadHyper(hyperUrl);
	assert.equal(child.status, 0, `module load failed:\n${child.stderr}`);
	return JSON.parse(child.stdout) as { baseUrl: string; apiBaseUrl: string };
}

test("HYPER_URL unset keeps the production default", () => {
	assert.deepEqual(loadHyperUrls(), {
		baseUrl: "https://hyper.charm.land",
		apiBaseUrl: "https://hyper.charm.land/v1",
	});
});

test("HYPER_URL overrides the Hyper base URL", () => {
	assert.deepEqual(loadHyperUrls("https://hyper.charm.engineering"), {
		baseUrl: "https://hyper.charm.engineering",
		apiBaseUrl: "https://hyper.charm.engineering/v1",
	});
});

test("HYPER_URL trims whitespace and trailing slashes", () => {
	assert.deepEqual(loadHyperUrls("  https://hyper.charm.engineering///  "), {
		baseUrl: "https://hyper.charm.engineering",
		apiBaseUrl: "https://hyper.charm.engineering/v1",
	});
});

test("blank HYPER_URL falls back to the default", () => {
	assert.deepEqual(loadHyperUrls("   "), {
		baseUrl: "https://hyper.charm.land",
		apiBaseUrl: "https://hyper.charm.land/v1",
	});
});

test("HYPER_URL keeps a path prefix", () => {
	assert.deepEqual(loadHyperUrls("https://gateway.example/hyper"), {
		baseUrl: "https://gateway.example/hyper",
		apiBaseUrl: "https://gateway.example/hyper/v1",
	});
});

test("invalid HYPER_URL fails to load with a clear error", () => {
	for (const value of ["not a url", "ftp://hyper.example"]) {
		const child = loadHyper(value);
		assert.notEqual(child.status, 0, `${value}: expected a non-zero exit`);
		assert.match(child.stderr, /Invalid HYPER_URL/, value);
	}
});
