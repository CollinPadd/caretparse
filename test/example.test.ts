import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("the README shows what the examples really print", () => {
  const run = (file: string) => execFileSync(process.execPath, [file], { cwd: root, encoding: "utf8" });
  const output = run("examples/order.ts") + run("examples/staging.ts");
  assert.match(output, /good\.json: order 0042: 1 item\(s\), 28\.50 USD\ngood\.xml: order 0042: 1 item\(s\), 28\.50 USD\n/);
  const readme = readFileSync(new URL("README.md", root), "utf8").replace(/\r\n/g, "\n");
  const blocks = [...readme.matchAll(/```text\n([\s\S]*?)```/g)].map((match) => match[1]!.trim());
  assert.equal(blocks.length, 3);
  for (const block of blocks) assert.ok(output.includes(block), `not in the examples' output:\n${block}`);
});
