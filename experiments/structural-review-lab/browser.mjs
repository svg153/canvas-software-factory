// Adapted from upstream Projections v0.4.0 HTML export browser test (MIT).
// https://github.com/githubnext/projections/blob/v0.4.0/packages/cli/browser/html-export.spec.ts
import { chromium } from "@playwright/test";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const out=resolve(process.env.LAB_OUTPUT || "artifacts/structural-review-lab");
const browser=await chromium.launch();
const reports=[];
try {
  for(const colorScheme of ["light","dark"]) {
    const context=await browser.newContext({colorScheme,viewport:{width:1280,height:900}});
    const fetched=[],errors=[];
    context.on("request",r=>{if(!/^(?:file|data|blob|about):/u.test(r.url())) fetched.push(r.url());});
    await context.route(/^https?:/u,r=>r.abort("blockedbyclient"));
    await context.setOffline(true);
    const page=await context.newPage();
    page.on("pageerror",error=>errors.push(error.message));
    await page.goto(pathToFileURL(join(out,"add-review.html")).href);
    const frame=page.locator("iframe.ph-frame").first();
    await frame.waitFor({state:"visible",timeout:30000});
    assert.equal(await frame.getAttribute("sandbox"),"allow-scripts");
    const item=frame.contentFrame().locator("[data-entity-id]").first();
    await item.waitFor({state:"visible",timeout:30000});
    const scope=page.getByRole("radiogroup",{name:"Scope"});
    await scope.getByRole("radio",{name:/^All/u}).click();
    assert.equal(await scope.getByRole("radio",{name:/^All/u}).isChecked(),true);
    await page.screenshot({path:join(out,"browser-"+colorScheme+".png"),fullPage:true});
    const controls=await page.getByRole("radiogroup",{name:"Comparison mode"}).first().getByRole("radio").allTextContents();
    // Record actual modes; do not infer animation support for a renderer.
    const modes=page.getByRole("radiogroup",{name:"Comparison mode"}).first();
    const side=modes.getByRole("radio",{name:/side by side/i});
    let switched=false;
    if(await side.count() && await side.isEnabled()) {await side.click();assert.equal(await side.isChecked(),true);switched=true;}
    assert.deepEqual(fetched,[]);
    assert.deepEqual(errors,[]);
    reports.push({colorScheme,scopeAll:true,rendererSandbox:"allow-scripts",sideBySide:switched,controls,networkRequests:fetched.length,pageErrors:errors.length});
    await context.close();
  }
} finally {await browser.close();}
writeFileSync(join(out,"browser-results.json"),JSON.stringify(reports,null,2)+"\n");
console.log(JSON.stringify(reports));
