// Greedy page cover of the contrast pairs (byu-2ef.30). Usage:
// node pair-cover.cjs <pairs.jsonl from measure-pairs.patch> <cover.json>
// Prints each palette's distinct (fg, bg, expected ratio) pairs and the pages that cover them.
const fs=require("fs");const L=fs.readFileSync(process.argv[2],"utf8").trim().split("\n").map(JSON.parse);
const key=r=>`${r.fg}|${r.bg}|${r.expected}`;
const pal={};
for(const t of L){const p=pal[t.palette]??={pages:{},all:new Set(),inc:new Set()};const ks=p.pages[t.page]??=new Set();for(const r of t.rows){if(r.kind==="pass"){ks.add(key(r));p.all.add(key(r));}else p.inc.add(r.target)}}
let total=0,cover=0;const covers={};
for(const [name,p] of Object.entries(pal)){total+=p.all.size;
 const left=new Set(p.all);const pick=[];while(left.size){let best=null,bn=0;for(const [pg,ks] of Object.entries(p.pages)){const n=[...ks].filter(k=>left.has(k)).length;if(n>bn){bn=n;best=pg}}if(!best)break;pick.push(best);for(const k of p.pages[best])left.delete(k)}
 covers[name]=pick;cover+=pick.length;console.log(name.padEnd(22),String(p.all.size).padStart(3),pick.join(","));}
console.log("distinct (palette,fg,bg,ratio) pairs:",total,"cover page-tests:",cover);
const glob=new Set();for(const t of L)for(const r of t.rows)if(r.kind==="pass")glob.add(key(r));console.log("distinct colour pairs overall",glob.size);
const pc={};for(const c of Object.values(covers))for(const p of c)pc[p]=(pc[p]||0)+1;console.log(pc);
fs.writeFileSync(process.argv[3],JSON.stringify(covers,null,1));
