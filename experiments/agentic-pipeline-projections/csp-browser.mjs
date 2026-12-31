// Modeled subset of the CSP reported in githubnext/projections#1181.
// This is NOT a test against the actual authenticated GitHub preview.
import { chromium } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const out=process.env.EXAMPLE_EVIDENCE;
if(!out) throw Error("Missing EXAMPLE_EVIDENCE");
const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src 'none'; frame-src 'none'; connect-src 'none'; img-src data:; font-src data:";
const browser=await chromium.launch();
const result={scope:"simulated CSP subset, not actual GitHub",policy,baseline:false,restrictedNative:{},restrictedStatic:{}};
try {
  const local=await browser.newContext({viewport:{width:1280,height:900}});
  await local.route(/^https?:/u,r=>r.abort());
  const page=await local.newPage();
  await page.goto(pathToFileURL(join(out,"comparison.html")).href);
  await page.locator("iframe.ph-frame").first().contentFrame().locator("[data-entity-id]").first().waitFor({state:"visible",timeout:30000});
  result.baseline=true;
  await page.screenshot({path:join(out,"native-unrestricted.png")});
  await local.close();
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  await context.route("https://fixture.invalid/**",async route=>{
    const url=new URL(route.request().url());
    const target=url.pathname;
    if(target==="/native"||target==="/static"){
      await route.fulfill({status:200,contentType:"text/html",headers:{"Content-Security-Policy":policy},body:readFileSync(join(out,target==="/native"?"comparison.html":"conformance.html"),"utf8")});
    }else if(target==="/host-native"||target==="/host-static"){
      await route.fulfill({status:200,contentType:"text/html",body:'<iframe title="Artifact preview" sandbox="allow-scripts" style="width:100%;height:850px;border:0" src="'+(target==="/host-native"?"/native":"/static")+'"></iframe>'});
    }else await route.abort();
  });
  await context.route(/^https?:\/\/(?!fixture\.invalid\/)/u,r=>r.abort());
  const restricted=await context.newPage();
  const messages=[];
  restricted.on("console",m=>{if(m.type()==="error"||m.type()==="warning") messages.push(m.text());});
  restricted.on("pageerror",e=>messages.push(e.message));
  await restricted.goto("https://fixture.invalid/host-native");
  const frame=restricted.frameLocator('iframe[title="Artifact preview"]');
  let rendered=false;
  try {await frame.locator("iframe.ph-frame").first().contentFrame().locator("[data-entity-id]").first().waitFor({state:"visible",timeout:8000});rendered=true;} catch(e){if(e.name!=="TimeoutError") throw e;}
  result.restrictedNative={rendered,diagnostics:messages.slice(0,20)};
  await restricted.screenshot({path:join(out,"native-restricted.png")});
  await restricted.goto("https://fixture.invalid/host-static");
  const sf=restricted.frameLocator('iframe[title="Artifact preview"]');
  await sf.getByRole("heading",{name:"Architectural intent conformance"}).waitFor();
  await sf.getByText("4 structural differences",{exact:true}).waitFor();
  const transitions=sf.getByText("Declared transitions",{exact:true}).first();
  await transitions.click();
  const detailsOpen=await sf.locator("details").first().evaluate(e=>e.open);
  assert.equal(detailsOpen,true);
  result.restrictedStatic={rendered:true,detailsOpen};
  await restricted.screenshot({path:join(out,"static-restricted.png")});
  await context.close();
  // Expected on the pinned version, not a timeless assertion about upstream.
  assert.equal(rendered,false,"Pinned native viewer unexpectedly rendered under modeled restriction; revisit hypothesis");
}finally{
  await browser.close();
  writeFileSync(join(out,"csp-browser-results.json"),JSON.stringify(result,null,2)+"\n");
  console.log(JSON.stringify(result));
}
