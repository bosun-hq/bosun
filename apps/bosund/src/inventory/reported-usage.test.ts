import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ITEMS_SCHEMA } from "../submissions.ts";
import { cliReadings, ReportedUsage } from "./reported-usage.ts";
import type { RuntimeInventory } from "./types.ts";
import { HttpUsage } from "./http-usage.ts";

test("a switched thread keeps its per-runtime counts, context compaction and day boundaries", () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    const reports = new ReportedUsage(db, "test", 600000);
    const add = (item: string, runtime: string, ts: number, data: unknown) => db.query("INSERT INTO items VALUES ('thread',?,'usage','completed','run',0,0,?)")
      .run(item, JSON.stringify({native:{provider:runtime}, ts, data}));
    const at = Date.UTC(2026,11,10);
    add("a","dsh",at,{input:32,output:2,cachedInput:5});
    add("b","dsh",at+1,{input:3,output:1,cachedInput:1});
    add("c","dsh",at+2,{context:{used:9,size:80}});
    add("d","pi",at+3,{input:7,output:9});
    add("e","pi",at+86400000,{input:15,output:4});
    expect(reports.turns().filter(row => row.thread)).toEqual([
      {runtime:"pi",thread:"thread",day:"2026-12-11",at:at+86400000,input:15,output:4,cached:0},
      {runtime:"pi",thread:"thread",day:"2026-12-10",at:at+3,input:7,output:9,cached:0},
      {runtime:"dsh",thread:"thread",day:"2026-12-10",at:at+1,input:35,output:3,cached:6},
    ]);
    expect(reports.turns().filter(row => !row.thread)).toHaveLength(3);
    expect(reports.contexts()).toEqual([{runtime:"dsh",used:9,size:80,at:at+2}]);
  } finally {db.close();}
});

test("concurrent health refreshes and restarts share one CLI admission", async () => {
  const db = new Database(":memory:");
  try {
    db.run(ITEMS_SCHEMA);
    const reports = () => new ReportedUsage(db,"machine",600000);
    const runtime: RuntimeInventory = {id:"opencode",name:"OpenCode",path:"/bin/opencode",version:"2.0.20",accounts:[],
      installed:true,login:"logged_in",health:{ok:true,checkedAt:1,failure:null}};
    let calls=0;
    const run = async (args: readonly string[]) => {
      expect(args).toEqual(["/bin/opencode","stats","--days","0","--json"]);
      calls++;
      return {stdout:JSON.stringify({tokens:{input:300, output:4, cache:{read:30}}}),stderr:"",timedOut:false,exitCode:0};
    };
    await Promise.all([reports().refresh([runtime],[],{},1000,run),reports().refresh([runtime],[],{},1001,run)]);
    expect((await reports().refresh([runtime],[],{},2000,run)).get("opencode")?.[0]?.value).toBe(300);
    await reports().refresh([runtime],["opencode"],{},601000,run);
    expect(calls).toBe(1);
  } finally {db.close();}
});

test("HTTP usage rejects remote HTTP and redirects and keeps its previous measurement after a bad response", async () => {
  let calls=0, redirect=false;
  const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){calls++;return redirect?Response.redirect("https://example.invalid/"):Response.json({balance:17});}});
  const db=new Database(":memory:");
  try {
    const source=new HttpUsage(db,"machine",600000);
    const config={runtime:"all",url:server.url.href,fields:{balance:"balance"},header:"",key:""};
    await expect(source.add("bad",{...config,url:"http://example.invalid"})).rejects.toThrow();
    await source.add("good",config);
    await Promise.all([source.refresh(1000,[]),source.refresh(1002,[])]);
    expect(source.reports()[0]?.values).toEqual({balance:17});
    expect(calls).toBe(1);
    redirect=true;
    await source.refresh(601000,[]);
    expect(source.reports()[0]).toMatchObject({error:"HTTP 302",at:1000,values:{balance:17}});
    expect(calls).toBe(2);
  } finally {server.stop(true);db.close();}
});

test("Antigravity CLI windows preserve the reported group, percentage and reset", () => {
  const reset = "2026-12-12T17:00:00Z";
  const data = { groups: [{ name: "Standard", buckets: [{ window: "weekly", remaining_fraction: 0.76, reset_time: reset }] }] };
  expect(cliReadings("agy", { command: { data } }, 1000)).toEqual([
    { label: "Standard · weekly 剩余", value: 76, unit: "%", at: 1000, resetAt: Date.parse(reset) },
  ]);
});

test("manual refresh and removal affect only the selected source in the current scope", async () => {
  const db = new Database(":memory:");
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    calls.push(new URL(request.url).pathname);
    return Response.json({ balance: calls.length });
  } });
  try {
    const first = new HttpUsage(db, "first", 600000);
    const second = new HttpUsage(db, "second", 600000);
    const config = { runtime: "codex", fields: { balance: "balance" }, header: "", key: "" };
    for (const source of [first, second]) {
      for (const id of ["a", "b"]) await source.add(id, { ...config, url: new URL(id, server.url).href });
    }
    expect(() => first.requestRefresh("a", ["codex"])).toThrow();
    await first.refresh(100, []);
    calls.length = 0;
    first.requestRefresh("b", []);
    await first.refresh(101, [], "b");
    expect(calls).toEqual(["/b"]);
    const remove = await first.prepareRemoval("a");
    db.transaction(remove)();
    expect(first.reports().map(r => r.id)).toEqual(["b"]);
    expect(second.reports().map(r => r.id)).toEqual(["a", "b"]);
    expect(() => first.requestRefresh("a", [])).toThrow();
  } finally {
    server.stop(true);
    db.close();
  }
});
