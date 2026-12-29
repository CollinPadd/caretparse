import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("the README shows what the example really prints", () => {
  const output = execFileSync(process.execPath, ["examples/order.ts"], { cwd: root, encoding: "utf8" });
  const readme = readFileSync(new URL("README.md", root), "utf8").replace(/\r\n/g, "\n");
  assert.match(output, /good\.json: order 0042: 1 item\(s\), 28\.50 USD\ngood\.xml: order 0042: 1 item\(s\), 28\.50 USD\n/);
  const blocks = [...readme.matchAll(/```text\n([\s\S]*?)```/g)].map((match) => match[1]!.trim());
  assert.ok(blocks.length > 0, "the README has no output blocks");
  for (const block of blocks) assert.ok(output.includes(block), `not in the example's output:\n${block}`);
});
