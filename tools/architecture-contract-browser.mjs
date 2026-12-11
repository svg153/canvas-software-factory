import { chromium } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createFactoryService } from "../com.github.copilot/extensions/software-factory/runner/lib/service.mjs";

export async function browserTest({repo,keyPath,files,sign,digest,plan}) {
  process.env.SF_ARCHITECTURE_PUBLIC_KEY=keyPath;
  const service=createFactoryService({defaultRepo:()=>repo});
  const url=await service.listen(0);
  const browser=await chromium.launch();
  const out="artifacts/architecture-contract-browser";
  await mkdir(out,{recursive:true});
  const original=await readFile(plan);
  const errors=[];
  try {
    const page=await browser.newPage({viewport:{width:1440,height:1000}});
    page.on("pageerror",e=>errors.push(e.message));
    await page.route(/^https?:\/\//,route=>route.request().url().startsWith(url+"/")?route.continue():route.abort());
    await page.goto(url);
    const panel=page.getByRole("region",{name:"Contrato arquitectónico"});
    const inspect=page.getByRole("button",{name:"Inspeccionar contrato"});
    const wait=async phrase=>panel.getByText(phrase,{exact:true}).waitFor({state:"visible",timeout:30000});
    await inspect.click();
    await wait("Pendiente de firma válida");
    await wait("Gate de fase: bloqueado");
    await wait("Cambios esperados: 2");
    await wait("SHA-256 del contrato: "+digest);
    await panel.screenshot({path:out+"/unsigned.png"});
    await sign();
    await inspect.click();
    await wait("Firma verificada");
    await wait("Gate de fase: permite avanzar");
    await panel.screenshot({path:out+"/signed.png"});
    await writeFile(plan,"changed plan");
    await inspect.click();
    await wait("Entradas modificadas");
    await wait("Gate de fase: bloqueado");
    await panel.screenshot({path:out+"/changed.png"});
    await writeFile(plan,original);
    await inspect.click();
    await wait("Firma verificada");
    assert.ok((await panel.textContent()).includes("Firma externa"));
    assert.ok(!(await panel.textContent()).includes(keyPath));
    const r=await page.request.post(url+"/action",{data:{actionName:"architecture_inspect"}});
    assert.equal(r.status(),403,"inspection must require action token");
    assert.deepEqual(errors,[]);
    console.log("PASS: actual Canvas browser, unsigned / external test signature / modified plan, token required");
  } finally {
    await writeFile(plan,original);
    await browser.close();
    service.server.closeAllConnections?.();
    await new Promise(resolve=>service.server.close(resolve));
  }
}
