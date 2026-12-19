import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const path = process.argv[2] || "screens";
const binary = process.argv[3] || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const site = "http://127.0.0.1:18332/";
await mkdir(path,{ recursive:true });
const browser = await chromium.launch({ executablePath: binary, args: [
  "--disable-background-networking", "--disable-sync", "--no-first-run", "--disable-component-update",
  "--disable-default-apps", "--disable-breakpad", "--disable-extensions"
] });
const report = { browser: browser.version(), started: new Date(), views: [], errors: [] };
try {
  for (const [width,height] of [[1366,900],[390,844],[320,640],[768,1024]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await ctx.route("**/*", route => {
      if (route.request().url().startsWith(site)) return route.continue();
      report.errors.push("Nonlocal browser request blocked");
      return route.abort();
    });
    const page = await ctx.newPage();
    page.on("pageerror", e => report.errors.push(e.message));
    const check = async state => {
      await page.evaluate(() => document.fonts.ready);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      const {violations} = await new AxeBuilder({ page }).analyze();
      const problems = violations.map(v => ({id:v.id, targets:v.nodes.map(n=>n.target)}));
      report.views.push({ width, height, state, overflow, problems });
      await page.screenshot({ path:join(path, width + "-" + state + ".png"), fullPage:true });
      console.log(width, state, "overflow", overflow, "axe", problems.map(p=>p.id));
    };
    await page.goto(site);
    await check("ready");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(()=>document.activeElement.id), "guide");
    await page.keyboard.press("Enter");
    await page.locator("dialog[open]").waitFor();
    assert.equal(await page.locator("dialog li").count(),12);
    if (width === 390) await check("guide");
    await page.keyboard.press("Escape");
    if (width === 1366 || width === 390) {
      if (width === 390) await page.selectOption("#choice","rest");
      await page.locator("#file").focus();
      await page.keyboard.press("Enter");
      await page.locator('body[data-state="pending"]').waitFor();
      await page.locator("#trail li").nth(3).waitFor({ timeout:15000 });
      if (width === 1366) {
        await check("working");
        const id = await page.locator("#caseNumber").textContent();
        await page.reload();
        await page.locator("#caseNumber").getByText(id).waitFor();
      }
      await page.locator('body[data-state="retired"]').waitFor({ timeout:30000 });
      assert.equal(await page.locator("#mark").textContent(),".");
      assert.equal(await page.locator("#phrase").textContent(),width===390 ? "It’s okay to rest" : "You’ve done enough for today");
      await check("retired");
      const [download] = await Promise.all([page.waitForEvent("download", {timeout:6000}), page.click("#save")]);
      const file = join(path, width + "-postcard.png");
      await download.saveAs(file);
      const bytes = await readFile(file);
      assert.equal(bytes.readUInt32BE(16),1800);
      assert.equal(bytes.readUInt32BE(20),1080);
      await page.click("#file");
      await page.locator('body[data-state="idle"]').waitFor();
      if (width === 390) {
        await page.click("#file");
        await page.click("#withdraw");
        await page.locator('body[data-state="withdrawn"]').waitFor();
        await check("withdrawn");
      }
    }
    await ctx.close();
  }
  assert.deepEqual(report.errors, []);
  assert.ok(report.views.every(v=>v.overflow === 0 && !v.problems.length));
} finally {
  await browser.close();
  await writeFile(join(path,"browser.json"), JSON.stringify(report,null,2)+"\n");
}
