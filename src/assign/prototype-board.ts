// PROTOTYPE - throwaway. Answers: "what should the single-page Task board look like?"
// Spec: .scratch/task-board-single-page/spec.md. Three variants on the existing /assign/tasks route, switched by ?variant=A|B|C.
// Read-only against the backend: all state lives in the browser and is lost on reload. Delete this file (and the 2-line hook in workflow.ts) when a variant wins.

const VARIANTS = [["A", "Split panes"], ["B", "Kanban columns"], ["C", "List + dock"], ["D", "Kid-simple"], ["E", "Select & share"], ["F", "Select & share, side by side"]] as const;

export const prototypeVariant = (query: unknown): string | null => {
  if (process.env.NODE_ENV === "production") return null;
  const v = String((query as { variant?: string } | undefined)?.variant ?? "").toUpperCase();
  return VARIANTS.some(([k]) => k === v) ? v : null;
};

const css = `<style>
.proto-note{margin:0 0 12px;padding:8px 12px;border:1px dashed var(--border-strong);border-radius:8px;color:var(--muted);font-size:.85rem}
.pb *{box-sizing:border-box}.pb button,.pb input,.pb select{font:inherit}
.pb .create{display:flex;gap:8px;margin-bottom:14px}.pb .create input{flex:1}
.pb .card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:10px 12px}
.pb .tpl{display:flex;align-items:center;gap:8px;margin:0 0 8px;cursor:grab}.pb .tpl:active{cursor:grabbing}.pb .tpl .t{flex:1}.pb .tpl small{color:var(--muted)}
.pb .grip{color:var(--muted);user-select:none}
.pb .zone{border:2px dashed var(--border-strong);border-radius:10px;padding:10px;min-height:64px;transition:background .1s}
.pb .zone.over{background:var(--accent-surface);border-color:var(--accent-border)}
.pb .copy{display:flex;align-items:center;gap:6px;background:var(--surface-2);border-radius:6px;padding:4px 8px;margin:4px 0;cursor:grab;font-size:.9rem}.pb .copy .t{flex:1}
.pb .copy select{font-size:.8rem}
.pb .add{background:var(--warning-surface);color:var(--warning);border-radius:4px;padding:0 6px;font-size:.72rem}
.pb .done .t{text-decoration:line-through;opacity:.7}
.pb .row{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
.pb .who{font-size:.85rem;color:var(--muted)}.pb .who.await{color:var(--warning)}
.pb h3{margin:0 0 6px;font-size:1rem}.pb .count{color:var(--muted);font-weight:400}
.pb .split{display:grid;grid-template-columns:minmax(260px,1fr) minmax(300px,1.3fr);gap:18px;align-items:start}
.pb .stack{display:grid;gap:12px}
.pb .kanban{display:flex;gap:12px;overflow-x:auto;padding-bottom:10px;align-items:flex-start}.pb .col{flex:0 0 260px;display:grid;gap:8px}
.pb .col>.zone,.pb .col>.card{width:100%}.pb .col.tplcol{flex-basis:280px}
.pb .newcol{flex:0 0 200px}
.pb .dock{position:sticky;bottom:64px;margin-top:16px;display:grid;gap:8px}
.pb .chips{display:flex;gap:8px;overflow-x:auto;padding:8px;background:var(--surface-2);border:1px solid var(--border-strong);border-radius:12px}
.pb .chip{flex:0 0 auto;padding:8px 14px;border-radius:999px;border:2px dashed var(--border-strong);background:var(--surface-1);cursor:pointer;color:var(--text)}
.pb .chip.sel{border-style:solid;border-color:var(--accent-border);background:var(--accent-surface)}.pb .chip.over{background:var(--accent-surface);border-color:var(--accent)}
.pb .drawer{max-height:46vh;overflow:auto}
.pb .toast{position:fixed;top:14px;right:14px;background:var(--success-surface);color:var(--success);padding:8px 14px;border-radius:8px;z-index:60}
.proto-bar{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:70;display:flex;gap:10px;align-items:center;padding:8px 14px;border-radius:999px;background:#111;color:#fff;box-shadow:0 6px 24px rgb(0 0 0/45%);font:600 14px system-ui}
.proto-bar button{all:unset;cursor:pointer;padding:2px 10px;font-size:18px}
.pb.kid{font-size:1.15rem;max-width:760px;margin:0 auto}
.pb.kid button{cursor:pointer;border-radius:16px;font-weight:700;min-height:52px;padding:10px 18px}
.pb.kid h2{font-size:1.6rem;margin:22px 0 10px}
.pb.kid .bigadd{display:flex;gap:10px}.pb.kid .bigadd input{flex:1;font-size:1.3rem;padding:14px 16px;border-radius:16px;min-height:60px}
.pb.kid .bigadd button{background:#2fb86a;color:#fff;border:0;font-size:1.3rem}
.pb.kid .kt{display:flex;align-items:center;gap:12px;width:100%;margin:0 0 10px;padding:14px 16px;border-radius:18px;border:3px solid var(--border-strong);background:var(--surface-1);color:var(--text);font-size:1.2rem;text-align:left;cursor:grab}
.pb.kid .kt.picked{border-color:#ffb020;background:#fff3d6;color:#4a3300;transform:scale(1.03);box-shadow:0 6px 18px rgb(255 176 32/45%)}
.pb.kid .em{font-size:2rem}
.pb.kid .hint{padding:12px 16px;border-radius:16px;background:#fff3d6;color:#4a3300;font-weight:700;font-size:1.15rem;margin:10px 0}
.pb.kid .baskets{display:grid;gap:16px}
.pb.kid .bk{border-radius:24px;padding:16px;border:4px dashed;transition:transform .12s}
.pb.kid .bk.c0{background:#e3f1ff;border-color:#4a90e2;color:#0b2a4a}.pb.kid .bk.c1{background:#ffe9ef;border-color:#e2547d;color:#4a0b1d}.pb.kid .bk.c2{background:#e6f8e8;border-color:#2fb86a;color:#0b3a1a}.pb.kid .bk.c3{background:#f3e8ff;border-color:#8b5cf6;color:#2a0b4a}
.pb.kid .bk.over,.pb.kid .bk.ready{transform:scale(1.025);box-shadow:0 0 0 6px rgb(255 176 32/55%)}
.pb.kid .bk h3{font-size:1.5rem;margin:0 0 8px}
.pb.kid .kc{display:inline-flex;align-items:center;gap:6px;margin:4px;padding:8px 12px;border-radius:999px;background:#fff;color:#222;font-size:1.05rem;border:2px solid rgb(0 0 0/15%)}
.pb.kid .kc.ok{background:#c9f5d6;text-decoration:line-through}.pb.kid .kc .x{all:unset;cursor:pointer;opacity:.6;padding:0 4px}
.pb.kid .bkbtn{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}
.pb.kid .share{background:#2fb86a;color:#fff;border:0;font-size:1.25rem;padding:14px 22px}
.pb.kid .sm{background:rgb(255 255 255/70%);color:#222;border:2px solid rgb(0 0 0/20%)}
.pb.kid .wait{font-weight:700}
.pb.kid .toast{font-size:1.4rem;padding:14px 22px;top:auto;bottom:90px;left:50%;right:auto;transform:translateX(-50%)}
.pb.fr{max-width:820px;margin:0 auto;padding-bottom:90px}
.pb.fr .qa{display:flex;gap:8px;margin-bottom:6px}.pb.fr .qa input{flex:1;padding:12px 14px;border-radius:10px;font-size:1rem}
.pb.fr .qa button{padding:0 18px;border-radius:10px}
.pb.fr .sub{color:var(--muted);font-size:.85rem;margin:0 0 14px}
.pb.fr h2{font-size:1.05rem;margin:22px 0 8px}
.pb.fr .tr{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface-1);margin-bottom:6px;cursor:grab}
.pb.fr .tr.on{background:var(--accent-surface);border-color:var(--accent-border)}.pb.fr .tr input{width:18px;height:18px}.pb.fr .tr .t{flex:1}
.pb.fr .tr .in{font-size:.75rem;color:var(--muted)}
.pb.fr .lr{border:1px solid var(--border);border-radius:12px;background:var(--surface-1);margin-bottom:10px;overflow:hidden}
.pb.fr .lr.over{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-surface)}
.pb.fr .lh{display:flex;align-items:center;gap:10px;padding:12px 14px;flex-wrap:wrap}.pb.fr .lh .nm{all:unset;cursor:pointer;font-weight:700;flex:1;min-width:120px}
.pb.fr .pill{font-size:.78rem;padding:2px 10px;border-radius:999px;background:var(--surface-3);color:var(--muted)}.pb.fr .pill.w{background:var(--warning-surface);color:var(--warning)}.pb.fr .pill.g{background:var(--success-surface);color:var(--success)}
.pb.fr .bar{height:6px;background:var(--surface-3);border-radius:3px;overflow:hidden;width:90px}.pb.fr .bar i{display:block;height:100%;background:var(--success)}
.pb.fr .primary{background:var(--accent-surface);border:1px solid var(--accent-border);color:var(--text);border-radius:8px;padding:6px 12px;cursor:pointer;font-weight:600}
.pb.fr .ld{padding:4px 14px 12px;border-top:1px solid var(--border)}.pb.fr .ld .hint{color:var(--muted);font-size:.85rem;padding:8px 0}
.pb.fr .ci{display:flex;align-items:center;gap:8px;padding:5px 0}.pb.fr .ci.ok .t{text-decoration:line-through;opacity:.65}.pb.fr .ci .t{flex:1}
.pb.fr .ghost{background:none;border:0;color:var(--muted);cursor:pointer;padding:2px 6px}
.pb.fr .selbar{position:fixed;left:50%;bottom:72px;transform:translateX(-50%);z-index:55;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 14px;border-radius:14px;background:var(--surface-3);border:1px solid var(--border-strong);box-shadow:0 8px 28px rgb(0 0 0/40%);max-width:calc(100vw - 24px)}
.pb.fr .selbar input{padding:6px 10px;border-radius:8px;width:170px}
.pb.fr .undo{position:fixed;left:50%;bottom:130px;transform:translateX(-50%);z-index:56;display:flex;gap:12px;align-items:center;background:#111;color:#fff;padding:10px 16px;border-radius:10px}
.pb.fr .undo button{all:unset;cursor:pointer;color:#8ec5ff;font-weight:700}
.pb.fs{max-width:1180px}
.pb.fs .fcols{display:grid;grid-template-columns:minmax(300px,1fr) minmax(360px,1.15fr);gap:28px;align-items:start}
.pb.fs .fr-r{position:sticky;top:12px;max-height:calc(100vh - 110px);overflow:auto;padding-right:4px}
.pb.fs .fl .selbar{position:sticky;left:auto;bottom:70px;transform:none;margin-top:10px;width:100%;max-width:none}
.pb.fs .fl h2:first-of-type,.pb.fs .fr-r h2:first-child{margin-top:4px}
.pb.fs .lr.over{background:var(--accent-surface)}
@media (max-width:900px){.pb.fs .fcols{grid-template-columns:1fr}.pb.fs .fr-r{position:static;max-height:none}}
.pb.fr .touchhint{display:none}
@media (hover:none),(max-width:760px){
 .pb.fr .touchhint{display:block;background:var(--accent-surface);border-radius:8px;padding:8px 12px;color:var(--text)}
 .pb.fr .tr{padding:14px 14px;min-height:52px}.pb.fr .tr input,.pb.fr .ci input{width:26px;height:26px}
 .pb.fr .ghost,.pb.fr .primary{min-height:44px;min-width:44px;padding:8px 14px}
 .pb.fr .ci{padding:6px 0}
 .pb.fr .lh .nm{min-height:44px;display:flex;align-items:center}
 .pb.fr .qa input,.pb.fr .selbar input{font-size:16px;min-height:44px}
 .pb.fr .selbar,.pb.fs .fl .selbar{position:fixed;left:12px;right:12px;bottom:66px;transform:none;width:auto;max-width:none;margin:0}
 .pb.fr .selbar input{flex:1;width:auto;min-width:120px}
 .pb.fr .undo{bottom:190px;max-width:calc(100vw - 24px)}
 .proto-bar{bottom:10px}
}
@media (max-width:760px){.pb .split{grid-template-columns:1fr}}
</style>`;

const script = (variant: string) => `<script>(()=>{
const VARIANT=${JSON.stringify(variant)};
let n=10;const id=p=>p+(n++);
const S={sel:'l1',checked:new Set(),toast:'',
 templates:[{id:'t1',title:'Collect ID documents',tags:'onboarding'},{id:'t2',title:'Set up laptop',tags:'it'},{id:'t3',title:'Sign contract',tags:'legal'},{id:'t4',title:'Intro call with manager',tags:'people'}],
 lists:[{id:'l1',name:'New hire: week 1',link:null,person:null,copies:[{id:'c1',from:'t1',title:'Collect ID documents',status:'open'}]},{id:'l2',name:'Contractor onboarding',link:'k9Xa2PqLm1',person:'Omar',copies:[{id:'c2',from:'t3',title:'Sign contract',status:'done'}]}]};
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const L=i=>S.lists.find(l=>l.id===i);const T=i=>S.templates.find(t=>t.id===i);
let drag=null;const root=document.getElementById('pb');
const toast=m=>{S.toast=m;render();setTimeout(()=>{S.toast='';render()},1600)};
const addCopy=(l,t)=>{l.copies.push({id:id('c'),from:t.id,title:t.title,status:'open',additional:!!l.person})};
const who=l=>!l.link?'<span class="who">No link yet</span>':l.person?'<span class="who">Assigned to <b>'+esc(l.person)+'</b></span>':'<span class="who await">Awaiting name</span>';
const nameForm=l=>l.link&&!l.person?'<form class="row" data-act="name" data-l="'+l.id+'"><input name="n" placeholder="Recipient types their name" required><button>Simulate first open</button></form>':'';
const tplCard=t=>'<div class="card tpl" draggable="true" data-drag="tpl" data-id="'+t.id+'"><span class="grip">&#8942;&#8942;</span><span class="t">'+esc(t.title)+'<br><small>'+esc(t.tags)+'</small></span><select data-act="addto" data-id="'+t.id+'" aria-label="Add to List"><option value="">Add to List&hellip;</option>'+S.lists.map(l=>'<option value="'+l.id+'">'+esc(l.name)+'</option>').join('')+'</select></div>';
const copyRow=(l,c)=>'<div class="copy'+(c.status==='done'?' done':'')+'" draggable="true" data-drag="copy" data-l="'+l.id+'" data-id="'+c.id+'"><span class="grip">&#8942;</span><span class="t">'+esc(c.title)+'</span>'+(c.additional?'<span class="add">Additional</span>':'')+'<select data-act="status" data-l="'+l.id+'" data-id="'+c.id+'" aria-label="Status"><option'+(c.status==='open'?' selected':'')+'>open</option><option'+(c.status==='done'?' selected':'')+'>done</option></select></div>';
const actions=l=>'<div class="row"><button data-act="link" data-l="'+l.id+'">'+(l.link?'Copy link':'Create &amp; copy link')+'</button><button data-act="dup" data-l="'+l.id+'">Duplicate List</button><button data-act="del" data-l="'+l.id+'">Delete</button>'+who(l)+'</div>'+nameForm(l);
const zone=l=>'<div class="zone" data-drop="list" data-l="'+l.id+'">'+(l.copies.map(c=>copyRow(l,c)).join('')||'<small class="who">Drop a Task here</small>')+'</div>';
const createTpl='<form class="create" data-act="newtpl"><input name="t" placeholder="New Task title, then Enter" required><button>Add Task</button></form>';
const newList='<form class="create" data-act="newlist"><input name="n" placeholder="New List name" required><button>Create List</button></form>';
const tplZone=items=>'<div data-drop="tpls">'+items+'</div>';
const vA=()=>'<div class="split"><section>'+createTpl+'<h3>Tasks <span class="count">('+S.templates.length+' Templates)</span></h3>'+tplZone(S.templates.map(tplCard).join(''))+'</section><section>'+newList+'<h3>Lists</h3><div class="stack">'+S.lists.map(l=>'<div class="card"><h3>'+esc(l.name)+' <span class="count">('+l.copies.length+')</span></h3>'+zone(l)+actions(l)+'</div>').join('')+'</div></section></div>';
const vB=()=>'<div class="kanban"><div class="col tplcol"><h3>Templates</h3>'+createTpl+tplZone(S.templates.map(tplCard).join(''))+'</div>'+S.lists.map(l=>'<div class="col"><h3>'+esc(l.name)+' <span class="count">('+l.copies.length+')</span></h3>'+zone(l)+'<div class="card">'+actions(l)+'</div></div>').join('')+'<div class="col newcol"><h3>&nbsp;</h3>'+newList+'</div></div>';
const vC=()=>{const l=L(S.sel)||S.lists[0];return createTpl+'<h3>Tasks <span class="count">('+S.templates.length+' Templates)</span></h3>'+tplZone(S.templates.map(t=>tplCard(t).replace('<span class="grip">','<input type="checkbox" data-act="chk" data-id="'+t.id+'"'+(S.checked.has(t.id)?' checked':'')+' aria-label="Select"><span class="grip">')).join(''))+(S.checked.size?'<div class="row"><b>'+S.checked.size+' selected</b> <select data-act="bulk"><option value="">Add selected to&hellip;</option>'+S.lists.map(x=>'<option value="'+x.id+'">'+esc(x.name)+'</option>').join('')+'</select></div>':'')+'<div class="dock">'+(l?'<div class="card drawer"><h3>'+esc(l.name)+' <span class="count">('+l.copies.length+')</span></h3>'+zone(l)+actions(l)+'</div>':'')+'<div class="chips">'+S.lists.map(x=>'<button class="chip'+(x.id===S.sel?' sel':'')+'" data-act="sel" data-drop="list" data-l="'+x.id+'">'+esc(x.name)+' &middot; '+x.copies.length+'</button>').join('')+'<form data-act="newlist" class="row" style="margin:0"><input name="n" placeholder="+ New List" required></form></div></div>'};
const EM=['🧸','🚀','🍎','🎨','🐶','⭐','🎈','🍪'];const em=t=>EM[(t.id.replace(/\D/g,'')|0)%EM.length];
const vE=()=>{const sel=S.templates.filter(t=>S.checked.has(t.id));
 const pill=l=>!l.link?'<span class="pill">Not shared</span>':l.person?'<span class="pill g">'+esc(l.person)+'</span>':'<span class="pill w">Awaiting name</span>';
 const detail=l=>'<div class="ld">'+(l.copies.map(c=>'<div class="ci'+(c.status==='done'?' ok':'')+'"><input type="checkbox" data-act="tog2" data-l="'+l.id+'" data-id="'+c.id+'"'+(c.status==='done'?' checked':'')+' aria-label="Done"><span class="t" draggable="true" data-drag="copy" data-l="'+l.id+'" data-id="'+c.id+'">'+esc(c.title)+'</span>'+(c.additional?'<span class="add">Additional</span>':'')+'<button class="ghost" data-act="rm" data-l="'+l.id+'" data-id="'+c.id+'" aria-label="Remove">✕</button></div>').join('')||'<div class="hint">Empty. Drag tasks here, or tick tasks above and use Add to existing.</div>')
  +'<div class="row"><button class="ghost" data-act="dup" data-l="'+l.id+'">Duplicate list</button><button class="ghost" data-act="edel" data-l="'+l.id+'">Delete list</button></div>'
  +(l.link&&!l.person?'<form class="row" data-act="name" data-l="'+l.id+'"><input name="n" placeholder="Simulate: recipient types their name" required><button>Open as recipient</button></form>':'')+'</div>';
 if(VARIANT==='F'&&S.open===undefined)S.open='l1';
 const P=['<form class="qa" data-act="newtpl"><input name="t" placeholder="Add a task and press Enter" required autofocus><button class="primary">Add</button></form>'
 +'<p class="sub">Tick tasks to share them, or drag a task onto a list. Tasks stay here so you can reuse them.</p>'
 +'<p class="sub touchhint">On a phone: tick tasks, then tap <b>Create list &amp; copy link</b>. Dragging works on desktop.</p><h2>Tasks ('+S.templates.length+')</h2><div data-drop="tpls">'+(S.templates.map(t=>{const n=S.lists.filter(l=>l.copies.some(c=>c.from===t.id)).length;return '<label class="tr'+(S.checked.has(t.id)?' on':'')+'" draggable="true" data-drag="tpl" data-id="'+t.id+'"><input type="checkbox" data-act="chk" data-id="'+t.id+'"'+(S.checked.has(t.id)?' checked':'')+'><span class="t">'+esc(t.title)+'</span>'+(n?'<span class="in">in '+n+' list'+(n>1?'s':'')+'</span>':'')+'</label>'}).join('')||'<p class="sub">No tasks yet. Type one above.</p>')+'</div>'
 ,'<h2>Lists ('+S.lists.length+')</h2>'+(S.lists.map(l=>{const d=l.copies.filter(c=>c.status==='done').length,o=S.open===l.id;
  return '<div class="lr" data-drop="list" data-l="'+l.id+'"><div class="lh">'+(S.ren===l.id?'<form class="nm" data-act="ren" data-l="'+l.id+'"><input data-ren="'+l.id+'" name="n" value="'+esc(l.name)+'" maxlength="80" aria-label="List name" style="width:100%;padding:6px 10px;border-radius:8px"></form>':'<button class="nm" data-act="eopen" data-l="'+l.id+'" title="Double-click to rename">'+(o?'▾ ':'▸ ')+esc(l.name)+'</button><button class="ghost" data-act="eren" data-l="'+l.id+'" aria-label="Rename list" title="Rename">✎</button>')+''+pill(l)+'<span class="bar" title="'+d+' of '+l.copies.length+' done"><i style="width:'+(l.copies.length?d/l.copies.length*100:0)+'%"></i></span><span class="in">'+l.copies.length+' task'+(l.copies.length===1?'':'s')+'</span><button class="primary" data-act="link" data-l="'+l.id+'">'+(l.link?'Copy link':'Create & copy link')+'</button></div>'+(o?detail(l):'')+'</div>'}).join('')||'<p class="sub">No lists yet. Tick some tasks to make one.</p>')
 ,(sel.length?'<form class="selbar" data-act="ecreate"><b>'+sel.length+' selected</b><input name="n" placeholder="List name (optional)" aria-label="List name"><button class="primary">Create list &amp; copy link</button>'+(S.lists.length?'<select data-act="bulk" aria-label="Add to existing"><option value="">Add to existing&hellip;</option>'+S.lists.map(x=>'<option value="'+x.id+'">'+esc(x.name)+'</option>').join('')+'</select>':'')+'<button type="button" class="ghost" data-act="eclear">Clear</button></form>':'')
 ,(S.undo?'<div class="undo">'+esc(S.undo.msg)+'<button data-act="eundo">Undo</button></div>':'')];
 return VARIANT==='F'?'<div class="fcols"><section class="fl">'+P[0]+P[2]+'</section><section class="fr-r">'+P[1]+'</section></div>'+P[3]:P.join('')};
const vD=()=>{const p=S.pick?T(S.pick):null;
 return '<form class="bigadd" data-act="newtpl"><input name="t" placeholder="✏️ What needs doing?" required><button>➕ Add</button></form>'
 +'<h2>📝 My tasks</h2>'+(p?'<div class="hint">👆 Now tap a list below to put “'+esc(p.title)+'” in it!</div>':S.templates.length?'<div class="hint" style="background:transparent;padding:0;color:var(--muted)">Tap a task, then tap a list. Or drag it. 👇</div>':'')
 +'<div data-drop="tpls">'+(S.templates.map(t=>'<button class="kt'+(S.pick===t.id?' picked':'')+'" draggable="true" data-drag="tpl" data-id="'+t.id+'" data-act="pick"><span class="em">'+em(t)+'</span><span>'+esc(t.title)+'</span></button>').join('')||'<div class="hint">Nothing yet. Add your first task! 👆</div>')+'</div>'
 +'<h2>🧺 My lists</h2><div class="baskets">'
 +S.lists.map((l,i)=>{const done=l.copies.filter(c=>c.status==='done').length;
  return '<div class="bk c'+(i%4)+(p?' ready':'')+'" data-drop="list" data-l="'+l.id+'" '+(p?'data-act="putin" ':'')+'>'
  +'<h3>🧺 '+esc(l.name)+'</h3>'
  +(l.copies.map(c=>'<span class="kc'+(c.status==='done'?' ok':'')+'" draggable="true" data-drag="copy" data-l="'+l.id+'" data-id="'+c.id+'"><span data-act="tog" data-l="'+l.id+'" data-id="'+c.id+'">'+(c.status==='done'?'✅':'⬜')+' '+esc(c.title)+'</span>'+(c.additional?' 🆕':'')+'<button class="x" data-act="rm" data-l="'+l.id+'" data-id="'+c.id+'" aria-label="Take out">✕</button></span>').join('')||'<div style="opacity:.7;font-weight:700">Drop tasks here 👇</div>')
  +'<div class="bkbtn">'
  +(S.del===l.id?'<b>Throw away this list?</b><button class="sm" data-act="yes" data-l="'+l.id+'">✅ Yes</button><button class="sm" data-act="no">❌ No</button>'
   :'<button class="share" data-act="link" data-l="'+l.id+'">'+(l.link?'🔗 Copy link':'🔗 Make link &amp; copy')+'</button><button class="sm" data-act="dup" data-l="'+l.id+'">📋 Copy this list</button><button class="sm" data-act="ask" data-l="'+l.id+'" aria-label="Delete list">🗑️</button>')
  +'</div>'
  +(l.link?(l.person?'<p class="wait">😀 '+esc(l.person)+' has it!'+(l.copies.length?' '+done+' of '+l.copies.length+' done':'')+'</p>':'<p class="wait">⏳ Waiting for someone to open it</p><form class="row" data-act="name" data-l="'+l.id+'"><input name="n" placeholder="Friend types their name" required style="font-size:1.1rem;padding:10px;border-radius:12px"><button class="sm">👋 Friend opens link</button></form>'):'')
  +'</div>'}).join('')
 +'</div><form class="bigadd" data-act="newlist" style="margin-top:16px"><input name="n" placeholder="🧺 Name a new list" required><button>➕ New list</button></form>'};
function render(){const f=document.activeElement;const keep=f&&f.tagName==='INPUT'&&f.form?{name:f.form.dataset.act,v:f.value}:null;
 root.innerHTML=(S.toast?'<div class="toast">'+esc(S.toast)+'</div>':'')+(VARIANT==='A'?vA():VARIANT==='B'?vB():VARIANT==='C'?vC():VARIANT==='D'?vD():vE());root.classList.toggle('kid',VARIANT==='D');root.classList.toggle('fr',VARIANT==='E'||VARIANT==='F');root.classList.toggle('fs',VARIANT==='F');
 if(S.ren&&!keep){const ri=root.querySelector('[data-ren]');if(ri){ri.focus();ri.select()}}
 if(keep){const i=root.querySelector('form[data-act="'+keep.name+'"] input');if(i){i.value=keep.v;i.focus()}}}
root.addEventListener('dragstart',e=>{const d=e.target.closest('[data-drag]');if(!d)return;drag={k:d.dataset.drag,id:d.dataset.id,l:d.dataset.l};e.dataTransfer.effectAllowed='copyMove';e.dataTransfer.setData('text/plain',d.dataset.id)});
root.addEventListener('dragend',()=>{drag=null;root.querySelectorAll('.over').forEach(x=>x.classList.remove('over'))});
root.addEventListener('dragover',e=>{const z=e.target.closest('[data-drop]');if(z&&drag){e.preventDefault();root.querySelectorAll('.over').forEach(x=>x.classList.remove('over'));z.classList.add('over')}});
root.addEventListener('drop',e=>{const z=e.target.closest('[data-drop]');if(!z||!drag)return;e.preventDefault();
 if(z.dataset.drop==='list'&&drag.k==='tpl'){const l=L(z.dataset.l);const ids=S.checked.has(drag.id)?[...S.checked]:[drag.id];ids.forEach(i=>addCopy(l,T(i)));S.checked.clear();S.open=l.id;render()}
 else if(z.dataset.drop==='tpls'&&drag.k==='copy'){const l=L(drag.l);l.copies=l.copies.filter(c=>c.id!==drag.id);render()}
 drag=null});
root.addEventListener('submit',e=>{e.preventDefault();const f=e.target,a=f.dataset.act,v=new FormData(f);
 if(a==='newtpl'){S.templates.unshift({id:id('t'),title:v.get('t'),tags:''})}
 else if(a==='newlist'){const l={id:id('l'),name:v.get('n'),link:null,person:null,copies:[]};S.lists.push(l);S.sel=l.id}
 else if(a==='name'){L(f.dataset.l).person=v.get('n')}
 else if(a==='ren'){const l=L(f.dataset.l);l.name=(v.get('n')||'').trim()||l.name;S.ren=null}
 else if(a==='ecreate'){const l={id:id('l'),name:(v.get('n')||'').trim()||'List '+(S.lists.length+1),link:Math.random().toString(36).slice(2,12),person:null,copies:[]};S.templates.filter(t=>S.checked.has(t.id)).forEach(t=>addCopy(l,t));S.lists.push(l);S.checked.clear();S.open=l.id;try{navigator.clipboard.writeText(location.origin+'/l/'+l.link)}catch(_){}toast('List created. Link copied: /l/'+l.link);return}
 render()});
root.addEventListener('click',e=>{const b=e.target.closest('[data-act]');if(!b||b.tagName==='FORM'||b.tagName==='SELECT'||b.tagName==='INPUT')return;const a=b.dataset.act,l=L(b.dataset.l);
 if(a==='eren'){S.ren=b.dataset.l;render()}
 else if(a==='eopen'){S.open=S.open===b.dataset.l?null:b.dataset.l;render()}
 else if(a==='eclear'){S.checked.clear();render()}
 else if(a==='edel'){S.undo={msg:'Deleted “'+l.name+'”',snap:JSON.stringify(S.lists)};S.lists=S.lists.filter(x=>x!==l);render();setTimeout(()=>{S.undo=null;render()},6000)}
 else if(a==='eundo'){S.lists=JSON.parse(S.undo.snap);S.undo=null;render()}
 else if(a==='pick'){S.pick=S.pick===b.dataset.id?null:b.dataset.id;render()}
 else if(a==='putin'){if(e.target.closest('button,.kc,form'))return;addCopy(l,T(S.pick));S.pick=null;toast('Added! 🎉')}
 else if(a==='tog'){const c=l.copies.find(x=>x.id===b.dataset.id);c.status=c.status==='done'?'open':'done';render()}
 else if(a==='rm'){l.copies=l.copies.filter(x=>x.id!==b.dataset.id);render()}
 else if(a==='ask'){S.del=l.id;render()}else if(a==='no'){S.del=null;render()}
 else if(a==='yes'){S.lists=S.lists.filter(x=>x!==l);S.del=null;render()}
 else if(a==='sel'){S.sel=b.dataset.l;render()}
 else if(a==='link'){if(!l.link)l.link=Math.random().toString(36).slice(2,12);try{navigator.clipboard.writeText(location.origin+'/l/'+l.link)}catch(_){}toast('Link copied: /l/'+l.link)}
 else if(a==='dup'){const d={id:id('l'),name:l.name+' (copy)',link:null,person:null,copies:l.copies.map(c=>({id:id('c'),from:c.from,title:c.title,status:'open'}))};S.lists.push(d);S.sel=d.id;S.open=d.id;S.ren=d.id;render()}
 else if(a==='del'){S.lists=S.lists.filter(x=>x!==l);if(S.sel===l.id)S.sel=S.lists[0]?.id;render()}});
root.addEventListener('change',e=>{const s=e.target,a=s.dataset.act;
 if(a==='addto'&&s.value){addCopy(L(s.value),T(s.dataset.id));render()}
 else if(a==='status'){L(s.dataset.l).copies.find(c=>c.id===s.dataset.id).status=s.value;render()}
 else if(a==='tog2'){const c=L(s.dataset.l).copies.find(x=>x.id===s.dataset.id);c.status=s.checked?'done':'open';render()}
 else if(a==='chk'){s.checked?S.checked.add(s.dataset.id):S.checked.delete(s.dataset.id);render()}
 else if(a==='bulk'&&s.value){S.checked.forEach(t=>addCopy(L(s.value),T(t)));S.checked.clear();render()}});
root.addEventListener('dblclick',e=>{const b=e.target.closest('.nm[data-act=eopen]');if(b){S.ren=b.dataset.l;render()}});
root.addEventListener('focusout',e=>{const i=e.target;if(i.dataset&&i.dataset.ren&&S.ren){const l=L(i.dataset.ren);if(l)l.name=i.value.trim()||l.name;S.ren=null;render()}});
root.addEventListener('keydown',e=>{if(e.key==='Escape'&&e.target.dataset&&e.target.dataset.ren){S.ren=null;render()}});
const cycle=d=>{const ks=${JSON.stringify(VARIANTS.map(([k]) => k))};const i=ks.indexOf(VARIANT);const u=new URL(location.href);u.searchParams.set('variant',ks[(i+d+ks.length)%ks.length]);location.href=u};
document.querySelectorAll('[data-cycle]').forEach(b=>b.onclick=()=>cycle(+b.dataset.cycle));
addEventListener('keydown',e=>{if(/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)||document.activeElement.isContentEditable)return;if(e.key==='ArrowLeft')cycle(-1);if(e.key==='ArrowRight')cycle(1)});
render();})();</script>`;

export function prototypeBoard(variant: string): string {
  const name = VARIANTS.find(([k]) => k === variant)![1];
  return `${css}<p class="proto-note">PROTOTYPE (${variant}: ${name}). Fake data, nothing is saved, reload resets. Drag a Template onto a List to copy it; drag a copy back to the Templates to remove it. Use ← / → to switch variants.</p><div id="pb" class="pb"></div><div class="proto-bar"><button data-cycle="-1" aria-label="Previous variant">←</button><span>${variant} (${name})</span><button data-cycle="1" aria-label="Next variant">→</button></div>${script(variant)}`;
}
