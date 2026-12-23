// Regression tests write synthetic databases. Run only in a fresh directory.
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, readdirSync, copyFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
const root = fileURLToPath(new URL("../",import.meta.url));
const cases = join(root,"test","recovery");
const scratch = mkdtempSync(join(root,".review-"));
const copy = (file, from = root) => copyFileSync(join(from,file), join(scratch,file));
try {
  for (const dir of ["test","public"]) mkdirSync(join(scratch,dir));
  for (const file of ["office.mjs","flows.mjs","server.mjs","durable.mjs","database.mjs","test/office.test.mjs",
      "public/app.js","public/index.html","public/post.svg","public/style.css",
      "public/postcard.js","public/seal.svg"]) copy(file);
  const names = readdirSync(cases).filter(name => name.endsWith(".mjs")).sort();
  const tests = names.filter(name => name.endsWith(".test.mjs"));
  assert.equal(tests.length,6);
  for (const file of names) copy(file,cases);
  const env = { OTEL_SDK_DISABLED:"true", NO_COLOR:"1", INNGEST_NO_TELEMETRY:"1" };
  for (const [key,value] of Object.entries(process.env))
    if (["SYSTEMROOT","WINDIR","COMSPEC","PATH","TEMP","TMP","PATHEXT","NUMBER_OF_PROCESSORS","TMPDIR"].includes(key.toUpperCase()))
      env[key] = value;
  const result = spawnSync(process.execPath,["--no-global-search-paths","--import",
    pathToFileURL(join(scratch,"guard.mjs")).href,"--no-warnings","--test","--test-reporter=tap",
    "test/office.test.mjs",...tests],{cwd:scratch,env,encoding:"utf8",windowsHide:true,timeout:90000});
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  assert.equal(result.status,0);
  for (const label of ["tests 73","pass 73","fail 0","skipped 0","cancelled 0","todo 0"])
    assert.ok(result.stdout.split(/\r?\n/).includes("# "+label),label);
} finally {
  rmSync(scratch,{recursive:true,force:true,maxRetries:3});
}
