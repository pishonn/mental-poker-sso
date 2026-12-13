// Screenshots of the design harness (FAKE DATA) for layout review:
//   npm run design   (in one terminal)   then   npm run design:shots
// Output: design/shots/<fixture>-<width>.png. Never used as evidence of a real game.
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";

const base = process.env.MP_DESIGN_URL ?? "http://127.0.0.1:4180/design.html";
const fixtures = ["start", "start-half", "lobby", "lobby-joining", "waiting", "waiting-draw", "prep", "prep-keys", "table3-myturn", "table4-flop", "table-allin", "table-folded", "result", "result-abort", "verify"];
const sizes = [[1440, 900], [390, 844]];
await mkdir(new URL("../design/shots/", import.meta.url), { recursive: true });
const browser = await chromium.launch();
for (const [width, height] of sizes) {
  const page = await browser.newPage({ viewport: { width, height } });
  for (const fx of fixtures) {
    await page.goto(`${base}?fx=${fx}`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: new URL(`../design/shots/${fx}-${width}.png`, import.meta.url).pathname, fullPage: true });
  }
  await page.close();
}
await browser.close();
console.log("design shots written to design/shots/ (fake data)");
