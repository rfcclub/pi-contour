#!/usr/bin/env node
import { createRequire as __contourCreateRequire } from "node:module"; import { fileURLToPath as __contourFileURLToPath } from "node:url"; import { dirname as __contourDirname } from "node:path"; const require = __contourCreateRequire(import.meta.url); const __filename = __contourFileURLToPath(import.meta.url); const __dirname = __contourDirname(__filename);
import{a as k,b as N,c as y,d as I,e as S}from"./chunk-YUDD7AS3.mjs";import"./chunk-FW7FI323.mjs";import"./chunk-4XNLL5J7.mjs";import{a as _}from"./chunk-XOJ7OAED.mjs";import"./chunk-HXQEELCN.mjs";import{readFile as F,realpath as L}from"node:fs/promises";import{resolve as T}from"node:path";import{fileURLToPath as j}from"node:url";import{mkdir as H,readFile as U,writeFile as B,unlink as D,lstat as V}from"node:fs/promises";import{dirname as G,resolve as J}from"node:path";var v="# pi-contour managed pre-commit v1",E=t=>`'${t.replaceAll("'","'\\''")}'`;async function C(t){let{stdout:n}=await N("git",["rev-parse","--git-path","hooks/pre-commit"],t);return J(t,n.toString().trim())}async function O(t,n,o){if(!n.endsWith(".mjs"))throw new Error("Build first, then install using node dist/cli.mjs hook install");let i=await C(t),a=`#!/bin/sh
${v}
${E(process.execPath)} ${E(n)} review --staged --checkpoint${o?` --policy ${E(o)}`:""}
code=$?
`+(o?`exit "$code"
`:`if [ "$code" -eq 2 ]; then exit 2; fi
if [ "$code" -ne 0 ]; then printf "%s\\n" "Contour analysis unavailable; advisory hook did not block this commit." >&2; fi
exit 0
`);await H(G(i),{recursive:!0});let s=`#!/bin/sh
${v}
`,l=s+`# sha256:${k(a)}
`+a.slice(s.length);try{await B(i,l,{flag:"wx",mode:493})}catch(c){throw c.code==="EEXIST"?new Error(`Hook already exists at ${i}; integrate Contour manually or explicitly uninstall its managed hook first`):c}return`Installed ${i}${o?" (explicit policy enforcement; analysis failures block)":" (advisory)"}`}async function P(t){let n=await C(t);if(!(await V(n)).isFile())throw new Error("Refusing to remove a hook not managed by Contour");let o=await U(n,"utf8"),i=`#!/bin/sh
${v}
`,a=o.slice(i.length),s=a.indexOf(`
`);if(!o.startsWith(i)||a.slice(0,s)!==`# sha256:${k(i+a.slice(s+1))}`)throw new Error("Refusing to remove a modified or unmanaged Contour hook");return await D(n),`Removed ${n}`}async function M(){return"0.5.5"}var q=`contour review [--staged|--working-tree] [--base REV] [--json] [--root DIR]
               [--max-tokens N] [--max-findings N] [--policy FILE] [--checkpoint]
contour hook install [--root DIR] [--policy FILE]
contour hook uninstall [--root DIR]
contour --version

Reviews compare --base REV (default HEAD) with an immutable target snapshot. No source or index writes.
Exit 0: advisory; 2: explicit boundary policy violations; 1: analysis/usage failure.
Hooks are opt-in, never overwrite existing hooks, and do not intercept shell commands.
`;async function W(t,n={out:o=>process.stdout.write(o),error:o=>process.stderr.write(o)}){if(!t.length||t.includes("--help")||t[0]==="help")return n.out(q),0;try{if(t.includes("--version"))return n.out(`contour ${await M()}
`),0;let o=[...t],i=o.shift(),a=i==="hook"?o.shift():void 0,s=process.cwd(),l="staged",c=!1,u=!1,f=!1,m,p=2500,x=8,b="HEAD",g=!1;for(;o.length;){let e=o.shift();if(e==="--json")u=!0;else if(e==="--checkpoint")f=!0;else if(e==="--staged"||e==="--working-tree"){if(c)throw new Error("Choose exactly one target");c=!0,l=e==="--staged"?"staged":"working-tree"}else if(["--root","--policy","--base","--max-tokens","--max-findings"].includes(e??"")){let r=o.shift();if(!r||r.startsWith("--"))throw new Error(`Missing value for ${e}`);e==="--root"?s=T(r):e==="--policy"?m=r:e==="--base"?(b=r,g=!0):e==="--max-tokens"?p=Number(r):x=Number(r)}else throw new Error(`Unknown argument: ${e}`)}let h=m?T(s,m):void 0,R=[];if(h){let e=await F(h,"utf8");if(e.length>65536)throw new Error("Policy file exceeds 64KiB");let r=JSON.parse(e);if(!r||!Array.isArray(r.boundaries)||Object.keys(r).some(w=>w!=="boundaries"))throw new Error("Policy must contain only a boundaries array");R=r.boundaries}let A=I({maxTokens:p,maxFindings:x,boundaries:R});if(i==="hook"){if(u||f||c||g)throw new Error("Review flags do not apply to hook management");if(a==="install")n.out(await O(s,j(import.meta.url),h)+`
`);else if(a==="uninstall")n.out(await P(s)+`
`);else throw new Error("Use hook install or hook uninstall");return 0}if(i!=="review")throw new Error(`Unknown command: ${i}`);if(f&&l!=="staged")throw new Error("Commit checkpoints require the staged target");if(f&&g)throw new Error("Commit checkpoints compare HEAD with the staged index");let $=new AbortController,d=()=>$.abort(new Error("Review cancelled"));process.once("SIGINT",d),process.once("SIGTERM",d);try{let e=await new S().review(s,l,A,$.signal,b),r=!0;if(f&&!u){r=e.totalFindings>0||e.coverage.before.length>0||e.coverage.after.length>0;let w=await y.read(e.root,"checkpoint");!e.blockingFindings&&w===e.id&&(r=!1),r&&await y.write(e.root,"checkpoint",e.id)}return r&&n.out(u?JSON.stringify(e,null,2)+`
`:_(e,p).text+`
`),e.blockingFindings?2:0}finally{process.off("SIGINT",d),process.off("SIGTERM",d)}}catch(o){return n.error(`Contour: ${o instanceof Error?o.message:String(o)}
`),1}}process.argv[1]&&await L(process.argv[1]).catch(()=>"")===j(import.meta.url)&&(process.exitCode=await W(process.argv.slice(2)));export{W as main};
