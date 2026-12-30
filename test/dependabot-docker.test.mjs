import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

// Every directory that ships a Dockerfile must have a docker ecosystem entry
// in dependabot.yml, or its base image is never proposed for an update.
function dockerfileDirs(dir, root, out = []) {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === ".git" || name === "dist") continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) dockerfileDirs(path, root, out);
		else if (name === "Dockerfile")
			out.push(`/${relative(root, path).replace(/\\/g, "/").replace(/\/Dockerfile$/, "")}`);
	}
	return out;
}

test("every Dockerfile's directory has a docker ecosystem entry in dependabot.yml", () => {
	const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
	const dirs = dockerfileDirs(root, root);
	assert.ok(dirs.length > 0, "the scan itself found no Dockerfile");
	const dependabot = readFileSync(join(root, ".github/dependabot.yml"), "utf8");
	for (const dir of dirs) {
		const entry = new RegExp(
			`package-ecosystem: docker\\s*\\n\\s+directory: ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\n`,
		);
		assert.ok(
			entry.test(dependabot),
			`${dir} has a Dockerfile but dependabot.yml has no docker ecosystem entry for it`,
		);
	}
});
