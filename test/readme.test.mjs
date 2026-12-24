import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// A deployment that follows the README applies the migrations it names. When the README named
// 0014 and 0018 while the code already needed 0022's proposal owner, the queries scoped to the
// owner failed on such a deployment (AGT-360).
test("the README names the newest D1 migration wherever it says how far to migrate", () => {
	const root = new URL("../", import.meta.url);
	const newest = readdirSync(new URL("migrations/", root))
		.map((name) => /^(\d{4})_.*\.sql$/.exec(name)?.[1])
		.filter(Boolean)
		.sort()
		.at(-1);
	const readme = readFileSync(new URL("README.md", root), "utf8");
	const named = [...readme.matchAll(/migrations through (\d{4})/g)].map((match) => match[1]);
	assert.ok(named.length > 0, "the README says how far to migrate");
	assert.deepEqual([...new Set(named)], [newest]);
});
