// Type-checks a workflow file against the workflow API of a t3code checkout.
// Run from apps/server of that checkout:
//   node <path to>/typecheck.mjs [workflow file, default: develop.ts beside this script]
// Prints the errors in the workflow file. Exit code: 0 for none, 1 for errors, 2 if the check could not run.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const server = process.cwd();
const api = path.join(server, "src/workflows/api.ts");
if (!fs.existsSync(api)) {
  console.error("Run this from apps/server of a t3code checkout.");
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const workflowFile = path.resolve(process.argv[2] ?? path.join(here, "develop.ts"));
const tsc = createRequire(path.join(server, "package.json")).resolve("typescript/bin/tsc");

// The server hands a workflow file its API as globals (`evaluate` in WorkflowRuntime.ts). The check
// declares the same globals beside a copy of the file, in a folder of its own.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-workflow-typecheck-"));
const copy = path.join(dir, "workflow.ts");
let status = 2;
try {
  fs.copyFileSync(workflowFile, copy);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module", private: true }));
  fs.writeFileSync(
    path.join(dir, "globals.d.ts"),
    [
      `import type * as Api from ${JSON.stringify(api)};`,
      "",
      "declare global {",
      '  const T3: Omit<typeof Api, "Duration" | "Effect" | "Option" | "Schedule" | "Schema">;',
      "  const Effect: typeof Api.Effect;",
      "  const Schema: typeof Api.Schema;",
      "  const Option: typeof Api.Option;",
      "  const Duration: typeof Api.Duration;",
      "  const Schedule: typeof Api.Schedule;",
      "}",
      "export {};",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        extends: path.join(server, "tsconfig.json"),
        compilerOptions: {
          noEmit: true,
          typeRoots: [
            path.join(server, "node_modules/@types"),
            path.join(server, "../../node_modules/@types"),
          ],
          types: ["node"],
        },
        include: [],
        files: ["./workflow.ts", "./globals.d.ts"],
      },
      null,
      2,
    ),
  );

  const run = spawnSync(
    process.execPath,
    [tsc, "-p", path.join(dir, "tsconfig.json"), "--pretty", "false", "--listFiles"],
    { cwd: server, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (run.error !== undefined || run.status === null) {
    throw new Error(`the compiler did not run: ${run.error?.message ?? `signal ${run.signal}`}`);
  }
  const lines = `${run.stdout}\n${run.stderr}`.split("\n");

  // One error is a line that names a file or starts with "error", and the indented lines after it.
  const errors = [];
  let compiled = false;
  for (const line of lines) {
    if (/^\s/.test(line) && errors.length > 0 && line.trim() !== "") {
      errors[errors.length - 1].push(line);
    } else if (/(^|\): )error TS\d+:/.test(line)) {
      errors.push([line]);
    } else if (path.resolve(server, line.trim()) === copy) {
      compiled = true;
    }
  }
  const tag = `${path.basename(dir)}/workflow.ts(`;
  const mine = errors.filter((error) => error[0].includes(tag));
  const general = errors.filter((error) => error[0].startsWith("error TS"));
  const elsewhere = errors.length - mine.length - general.length;

  if (general.length > 0 || !compiled) {
    for (const error of general) console.error(error.join("\n"));
    if (!compiled) console.error("The compiler did not list the workflow file among the files it read.");
    console.error("The type check could not run.");
  } else {
    for (const error of mine) {
      const at = error[0].indexOf(tag) + tag.length - 1;
      console.log([`${workflowFile}${error[0].slice(at)}`, ...error.slice(1)].join("\n"));
    }
    console.log(
      `${mine.length} error(s) in ${workflowFile}${
        elsewhere === 0 ? "" : ` (${elsewhere} in the checkout's own files, not counted)`
      }`,
    );
    status = mine.length === 0 ? 0 : 1;
  }
} catch (cause) {
  console.error(cause instanceof Error ? cause.message : cause);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
