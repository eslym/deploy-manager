const $=s=>document.querySelector(s), main=$('main'), modal=$('dialog')
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
function i(name,size=17){return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name].map(([tag,a])=>`<${tag} ${Object.entries(a).map(([k,v])=>k+'="'+v+'"').join(' ')}/ >`.replace('/ >','/>')).join('')}</svg>`}
const marks=[
['#e4edff','#3165dc','<path d="M3 27 15 5h6L9 27zm10 0 9-16 9 16h-7l-2-5-3 5z"/>'],
['#ffeddf','#e76629',Array.from({length:12},(_,j)=>`<rect x="14.1" y="1" width="3.8" height="10" rx="1" transform="rotate(${j*30} 16 16)"/>`).join('')],
['#eee8ff','#784add','<g fill="none" stroke="currentColor" stroke-width="3"><ellipse cx="16" cy="16" rx="7" ry="14" transform="rotate(44 16 16)"/><ellipse cx="16" cy="16" rx="7" ry="14" transform="rotate(-44 16 16)"/></g>'],
['#dff4ec','#128565','<path d="M3 4h12v12A12 12 0 013 4m14 12V4h12a12 12 0 01-12 12M3 17h12v12A12 12 0 013 17m14 12V17h12a12 12 0 01-12 12"/>'],
['#fce4ed','#d84678','<path d="M16 1Q17 15 31 16Q17 17 16 31Q15 17 1 16Q15 15 16 1"/><circle cx="26" cy="6" r="3"/>'],
['#ddf2fa','#137ea1','<path d="M2 21 10 7h7L9 21zm7 4L20 7h7L16 25zm10 0 8-14 4 7-5 7z"/>'],
['#fff2ce','#cb8b10','<path d="M16 1 30 16 16 31 2 16z"/>']]
function mark(p){let [bg,c,art]=marks[p.id%marks.length];return `<span class="emblem" style="background:${bg};color:${c}"><svg width="30" height="30" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">${art}</svg></span>`}
const logo=`<svg width="34" height="34" viewBox="0 0 36 36" aria-hidden="true"><path fill="#135c49" d="M1 23 18 14l17 9-17 10z"/><path fill="#38a780" stroke="var(--paper)" stroke-width="1.7" d="m0 17 18-10 18 10-18 10z"/><path fill="#16684e" stroke="var(--paper)" stroke-width="1.7" d="m0 11 18-10 18 10-18 10z"/></svg>`
const git=`<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .8a11.5 11.5 0 0 0-3.64 22.41c.57.11.78-.25.78-.55v-2.14c-3.2.69-3.87-1.36-3.87-1.36-.53-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.74.4-1.25.73-1.53-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11.1 11.1 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.39-5.26 5.68.42.36.79 1.06.79 2.14v3.13c0 .31.2.67.8.55A11.5 11.5 0 0 0 12 .8Z"/></svg>`
let projects=[
['Atlas Docs','atlas-docs','Update API reference examples','8b4e2f1',2,'Live',118,0],
['Solstice','solstice-web','Refresh homepage photography','c3a91d7',14,'Live',84,238],
['Orbit Status','orbit-status','Add incident history for December','4f2b8ac',36,'Failed',24,0],
['Fern Blog','fern-blog','Publish winter field notes','e71cf30',120,'Live',42,136],
['Prism UI','prism-ui','Add accessible color tokens','6d43ab2',300,'Paused',56,0],
['Relay','relay-site','Revise integration guides','af22b69',1440,'Live',63,11]
].map(([name,slug,msg,sha,age,status,gb,lfs],id)=>({name,slug,id,repo:'acme/'+slug,msg,sha,age,status,gb,lfs,ref:id===4?'develop':'main',type:'Branch',key:id===1||id===4?'GitHub read-only':'',hook:true,secret:'sample_only_dm_'+sha+'4e21f5',events:[]}))
let keys=[{name:'GitHub read-only',finger:'SHA256:4Vd8p9R7…oWE46',host:'github.com'}]
const older=['Fix broken documentation links','Update navigation labels','Refresh site footer','Adjust mobile layout']
const ago=m=>m<1?'Just now':m<60?m+'m ago':m<1440?Math.floor(m/60)+'h ago':Math.floor(m/1440)+'d ago'
function seed(p){
p.events=[{sha:p.sha,msg:p.msg,age:p.age,kind:p.status==='Failed'?'Failed':'Published',via:'Webhook'},...older.map((msg,n)=>({msg,age:p.age+[63,285,1440,2943][n],sha:((p.id+12)*1386547+n*67331).toString(16).slice(-7),kind:'Published',via:n===1?'Manual':'Webhook'}))]
}
projects.forEach(seed)
let page='Projects',tab='Overview',current=0,view='grid',q='',status='All statuses',order='Last updated',af='All projects',ar='All results',dark=false
const live=p=>p.events.find(e=>e.kind==='Published'),proj=()=>projects.find(p=>p.id===current)
const b=(text,act,icon='',cl='btn')=>`<button type="button" class="${cl}" data-act="${act}">${icon?i(icon):''}${text}</button>`
const sq=(icon,act,label,cls='')=>`<button type="button" class="square ${cls}" title="${label}" aria-label="${label}" data-act="${act}">${i(icon,18)}</button>`
const pill=s=>`<span class="pill ${s==='Failed'?'fail':s==='Paused'?'paused':s==='Off'?'disabled':''}">${s==='Failed'?i('CircleX',14):s==='Paused'?i('Pause',13):'<span class="dot"></span>'}${s==='Failed'?'Update failed':s}</span>`
const repo=p=>`<div class="line repo">${git}<span class="cut">${esc(p.repo)}</span></div>`
const meta=(p,e)=>`<div class="row meta"><span class="line mono branch">${i(p.type==='Branch'?'GitBranch':p.type==='Tag'?'Tag':'GitCommitHorizontal',14)}<span class="cut">${esc(p.ref)}</span></span><span class="line mono">${i('GitCommitHorizontal',16)}${e.sha}</span></div>`
const time=e=>`<span class="line time">${i('Clock3',14)}${ago(e.age)}</span>`
const nav=[['Projects','LayoutGrid'],['Activity','Activity'],['SSH keys','KeyRound'],['Storage','HardDrive']]
function header(){
$('header').innerHTML=`<div class="top row"><button class="brand" data-act="go:Projects">${logo}Deploy Manager</button><nav>${nav.map(([n,ic])=>b(n,'go:'+n,ic,page===n||page==='detail'&&n==='Projects'?'active':'')).join('')}</nav><div class="grow"></div>${sq(dark?'Sun':'Moon','theme',dark?'Use light theme':'Use dark theme')}<div class="sep"></div><div class="anchor"><button aria-label="Administrator menu" data-act="menu:profile"><span class="avatar">AD</span>${i('ChevronDown',15)}</button></div></div>`}
const drop=(label,ic,what)=>`<div class="anchor">${b('<span>'+esc(label)+'</span>'+i('ChevronDown',15),'menu:'+what,ic)}</div>`
function render(){
header()
if(page==='Projects'){
main.innerHTML=`<div class="between"><div class="row"><h1>Projects</h1><span class="count">${projects.length}</span></div>${b('Add project','add','Plus','btn primary')}</div>
<div class="row tools"><label class="input row grow">${i('Search',18)}<input id="search" aria-label="Search projects" placeholder="Search projects..." value="${esc(q)}"><kbd>/</kbd></label><div class="grow space"></div>${drop(status,'Filter','status')}${drop(order,'ArrowDownWideNarrow','order')}<div class="group row">${sq('LayoutGrid','view:grid','Grid view',view==='grid'?'active':'')}${sq('List','view:list','List view',view==='list'?'active':'')}</div></div><div id="cards"></div>`
cards();$('#search').oninput=e=>{q=e.target.value;cards()}
}else if(page==='detail')detail(proj())
else if(page==='Activity')activity()
else if(page==='Storage')storage()
else keyPage()
document.title=(page==='detail'?proj().name:page)+' · Deploy Manager'
}
function cards(){
const shown=projects.filter(p=>(status==='All statuses'||status===p.status)&&[p.name,p.repo,p.ref].join(' ').toLowerCase().includes(q.trim().toLowerCase())).sort((a,b)=>order==='Name'?a.name.localeCompare(b.name):order==='Oldest first'?b.age-a.age:a.age-b.age)
$('#cards').innerHTML=shown.length?`<div class="grid ${view}">${shown.map(p=>{
let e=live(p);return `<article class="card"><div class="cardbody"><div class="row intro">${mark(p)}<div class="grow"><button class="title cut" data-act="project:${p.id}">${esc(p.name)}</button>${repo(p)}</div><div class="more anchor">${sq('Ellipsis','menu:'+p.id,'Actions for '+esc(p.name))}</div></div>
<div class="grow"><div class="message cut" title="${esc(e.msg)}">${esc(e.msg)}</div>${meta(p,e).replace('</div>',p.status==='Failed'?'<span class="live-label">Live</span></div>':'</div>')}</div></div>
<div class="cardfoot between">${pill(p.status==='Failed'?'Failed':p.status)}${time(p)}</div></article>`}).join('')}</div>`:`<div class="panel empty"><h2>No matching projects</h2>${b('Clear filters','clear')}</div>`}
function menu(target,what){
let items=[],title=''
if(what==='profile'){title='Administrator · Demo';items=[['Reset demo','reset','RotateCcw']]}
else if(['status','order','af','ar'].includes(what)){
let options={status:['All statuses','Live','Failed','Paused'],order:['Last updated','Name','Oldest first'],af:['All projects',...projects.map(p=>p.name)],ar:['All results','Published','Failed']}[what]
items=options.map((s,j)=>[esc(s),'filter:'+what+':'+j,s==={status,order,af,ar}[what]?'Check':''])
}else{current=+what;let p=proj();items=[['Open project','project:'+what,'FolderGit2'],['Deploy now','deploy','CloudUpload'],...(p.type==='Branch'?[[p.status==='Paused'?'Resume':'Pause', 'pause',p.status==='Paused'?'Play':'Pause']]:[]),['Webhook','tab:Webhook','Webhook'],['History','tab:History','History']]}
target.parentElement.insertAdjacentHTML('beforeend',`<div class="menu">${title?'<div class="caption">'+title+'</div>':''}${items.map(([t,a,ic])=>b(t,a,ic,ic==='Check'?'selected':'')).join('')}</div>`)
let m=$('.menu'); if(m.getBoundingClientRect().left<5){m.style.left='0';m.style.right='auto'}
if(m.getBoundingClientRect().bottom>innerHeight&&target.getBoundingClientRect().top>m.offsetHeight){m.style.top='auto';m.style.bottom='105%'}
}

const kv=(k,v)=>`<div class="between kv"><span>${k}</span><div>${v}</div></div>`
const codebox=(s,hide=false)=>`<div class="between codebox"><div class="mono" data-val="${esc(s)}">${hide?'••••••••••••••••••••':esc(s)}</div><div class="line">${hide?sq('Eye','show','Reveal demo secret'):''}${sq('Copy','copy','Copy value')}</div></div>`
const folder=p=>'/srv/sites/'+p.slug
function record(p,e,all=false,history=false){
return `<div class="record">${all?mark(p):''}<div class="grow">${all?b(esc(p.name),'project:'+p.id,'','strong maintext'):`<span class="maintext">${esc(e.msg)}</span>`}<small><span class="mono">${e.sha}</span> · ${all?esc(e.msg):e.via}</small></div>${history?e===live(p)?pill('Live'):b('Roll back','rollback:'+p.events.indexOf(e),'RotateCcw'):pill(e.kind)}${time(e)}${history?'':sq('SquareTerminal','log:'+p.id+':'+p.events.indexOf(e),'View deployment log')}</div>`}
function detail(p){
const e=live(p),bad=p.status==='Failed',paused=p.status==='Paused',branch=p.type==='Branch'
let body=''
if(tab==='Overview')body=`${bad?`<div class="notice fail">${i('TriangleAlert')}<div><b>Latest deployment failed</b> · <span class="mono">${p.events[0].sha}</span><br>The fetch timed out. The previous release is still live. ${b('View log','log:'+p.id+':0','','strong')}</div></div>`:paused?'<div class="notice paused">'+i('Pause')+'Automatic publishing is paused. You can still deploy manually.</div>':''}
<div class="details"><div><section class="panel"><div class="between"><h2>Live release</h2>${pill('Live')}</div><div class="commit">${esc(e.msg)}</div>${meta(p,e)}<div class="stack small muted">Publication folder</div>${codebox(folder(p))}<div class="between wrap">${time(e)}${b('Hard re-deploy','hard','RefreshCw')}</div></section>
<section class="panel flush"><div class="between inset"><h2>Recent deployments</h2>${b('View all','tab:History','','muted')}</div>${p.events.slice(0,3).map(x=>record(p,x)).join('')}</section></div>
<div><div class="panel"><h2>Deployment settings</h2>${kv('Target',esc(p.type)+' · <code>'+esc(p.ref)+'</code>')}${kv('Updates',paused?'Paused':branch&&p.hook?'Automatic':'Manual')}${kv('Repository key',esc(p.key||'Public HTTPS'))}${kv('Webhook',b(p.hook?'Configured':'Set up','tab:Webhook','Webhook',''))}</div><div class="panel"><div class="between"><h2>Storage</h2>${b('View storage','go:Storage','','muted')}</div>${kv('Git cache',p.gb+' MB')}${kv('LFS cache',p.lfs+' MB')}</div></div></div>`
if(tab==='History')body=`<section class="panel flush"><div class="inset"><h2>Deployment history</h2></div>${p.events.map(x=>record(p,x)).join('')}</section>${branch?`<section class="panel flush"><div class="inset"><h2>Restore a release</h2><div class="small muted">Choose a previously published commit from this branch.</div></div>${p.events.filter((x,j,a)=>x.kind==='Published'&&a.findIndex(y=>y.sha===x.sha)===j).map(x=>record(p,x,false,true)).join('')}</section>`:''}`
if(tab==='Webhook')body=`<div class="details"><section class="panel"><div class="between"><h2>GitHub webhook</h2>${pill(p.hook?'Enabled':'Off')}</div><p>Use these sample values to preview the setup. This prototype doesn’t receive events.</p><div class="info">Payload URL</div>${codebox('https://deploy.example.com/webhooks/github/'+p.slug)}<div class="info">Webhook secret</div>${codebox(p.secret,true)}${kv('Content type','<code>application/json</code>')}${kv('Events','Push only')}<div class="row stack wrap">${b('Rotate secret','rotate','RefreshCw') }${b(p.hook?'Disable webhook':'Enable webhook','hook','','btn')}</div></section><section class="panel"><h2>Webhook delivery</h2><p>${!branch?'Fixed targets stay on the selected release.':paused?'Pushes are fetched while publication stays paused.':'A push to '+esc(p.ref)+' triggers an update when the webhook is enabled.'}</p>${kv('Last push',p.pushReceived?'Just now':p.events.find(x=>x.via==='Webhook')?ago(p.events.find(x=>x.via==='Webhook').age):'None')}${kv('Target',esc(p.ref))}${p.hook?'<div class="stack">'+b('Simulate push','push','Zap','btn primary')+'</div>':''}</section></div>`
main.innerHTML=`<div class="line crumb">${b('Projects','go:Projects','','')}${i('ChevronRight',14)}<span class="cut">${esc(p.name)}</span></div><div class="between wrap detailhead"><div class="row grow">${mark(p)}<div class="grow"><h1 class="cut">${esc(p.name)}</h1>${repo(p)}</div></div><div class="row actions">${branch?b(paused?'Resume':'Pause','pause',paused?'Play':'Pause'):''}${b(bad?'Retry deploy':'Deploy now','deploy','CloudUpload','btn primary')}</div></div><div class="tabs">${[['Overview','LayoutGrid'],['History','History'],['Webhook','Webhook']].map(([t,ic])=>b(t,'tab:'+t,ic,tab===t?'active':'')).join('')}</div>${body}`}
function activity(){
const all=projects.flatMap(p=>p.events.map(e=>({p,e}))).filter(({p,e})=>(af==='All projects'||af===p.name)&&(ar==='All results'||e.kind===ar)).sort((a,b)=>a.e.age-b.e.age)
main.innerHTML=`<h1>Activity</h1><div class="row tools">${drop(af,'FolderGit2','af')}${drop(ar,'Filter','ar')}</div><section class="panel flush">${all.map(({p,e})=>record(p,e,true)).join('')||'<p class="inset">No matching deployments.</p>'}</section>`}
function storage(){
let g=projects.reduce((s,p)=>s+p.gb,0),l=projects.reduce((s,p)=>s+p.lfs,0)
main.innerHTML=`<h1>Storage</h1><div class="panel stack"><h2>${g+l} MB in caches</h2><p>Git · ${g} MB &nbsp; &nbsp; Git LFS · ${l} MB</p><div class="meter"><span style="width:${g/(g+l)*100}%"></span><span style="flex:1"></span></div></div><div class="panel flush"><h2 class="inset">By project</h2>${projects.slice().sort((a,b)=>b.lfs+b.gb-a.lfs-a.gb).map(p=>`<div class="record">${mark(p)}<div class="grow">${b(esc(p.name),'project:'+p.id,'','strong maintext')}<small>Git ${p.gb} MB · LFS ${p.lfs} MB</small></div><div class="grow compact"><div class="meter"><span style="width:${100*p.gb/(g+l)}%"></span><span style="width:${100*p.lfs/(g+l)}%"></span></div></div><strong>${p.gb+p.lfs} MB</strong></div>`).join('')}</div><div class="notice paused">${i('TriangleAlert')}Cache clearing is unavailable in this draft. Deployments need the existing Git cache to fetch updates.</div>`}
function keyPage(){
main.innerHTML=`<div class="between"><h1>SSH keys</h1>${b('Generate key','key','Plus','btn primary')}</div><div class="details stack"><div class="panel flush"><h2 class="inset">Repository keys</h2>${keys.map((k,n)=>`<div class="record">${i('KeyRound',21)}<div class="grow"><strong class="maintext">${esc(k.name)}</strong><small class="mono">${k.finger}</small></div>${b('Details','keyinfo:'+n,'','btn')}</div>`).join('')}</div><div class="panel"><h2>Trusted SSH hosts</h2>${kv('github.com · 22',pill('Verified'))}<p>Host keys are trusted per hostname and port.</p></div></div>`}
let timer
function toast(msg){clearTimeout(timer);$('#toast').textContent=msg;timer=setTimeout(()=>$('#toast').textContent='',3200)}
function popup(title,html,submit,callback){
modal.innerHTML=`<form><div class="between"><h2 id="dialog-title">${title}</h2>${sq('X','close','Close')}</div>${html}<div role="alert" class="error"></div><footer>${b(submit?'Cancel':'Close','close') }${submit?`<button class="btn primary">${submit}</button>`:''}</footer></form>`
modal.setAttribute('aria-labelledby','dialog-title')
modal.querySelector('form').onsubmit=e=>{e.preventDefault();let err=callback(Object.fromEntries(new FormData(e.target)));if(err){modal.querySelector('.error').textContent=err;return}modal.close();render()}
modal.showModal();modal.querySelector('input')?.focus()}
const field=(t,n,ph='',val='')=>`<label class="formfield">${t}<input name="${n}" required placeholder="${ph}" value="${val}" maxlength="100"></label>`
const select=(t,n,options)=>`<label class="formfield">${t}<select name="${n}">${options.map(s=>`<option>${esc(s)}</option>`).join('')}</select></label>`
function add(){
popup('Add project',`<p>Preview publishing a repository to a local folder. Use a sample URL without credentials.</p>${field('Repository URL','url','https://github.com/acme/docs')}${field('Project name','name','Documentation')}<div class="formgrid">${select('Target','type',['Branch','Tag','Commit'])}${field('Git reference','ref','','main')}</div>${field('Publication folder','slug','docs')}<div class="small muted" id="path">/srv/sites/</div><div id="keyselect" hidden>${select('SSH key','key',keys.map(k=>k.name))}</div>`,'Add project',d=>{
let m=d.url.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i)
if(!m)return 'Use a GitHub HTTPS or SSH repository URL.'
if(!d.name.trim()||!d.ref.trim())return 'Enter a name and Git reference.'
if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(d.slug))return 'Use a single folder name starting with a letter or number.'
if(projects.some(p=>p.name===d.name.trim()||p.slug===d.slug))return 'Choose a unique project name and folder.'
if(d.type==='Commit'&&!/^[0-9a-f]{40}$/i.test(d.ref))return 'Use a full 40-character commit ID.'
let p={name:d.name.trim(),slug:d.slug,repo:m[1],id:projects.length,ref:d.ref.trim(),type:d.type,gb:12,lfs:0,secret:'sample_only_'+hash(),hook:false,key:d.url.startsWith('git@')?d.key:'',status:'Live',age:0,events:[{kind:'Published',sha:d.type==='Commit'?d.ref.slice(0,7):hash(),age:0,via:'Manual',msg:'Initial publication'}]}
projects.unshift(p);current=p.id;page='detail';tab='Overview';toast('Sample project added')})
let form=modal.querySelector('form'),f=form.elements
f.url.oninput=()=>{let s=f.url.value.split('/').pop().replace(/\.git$/,'');$('#keyselect').hidden=!f.url.value.startsWith('git@');if(!f.slug.dataset.edited)f.slug.value=s;if(!f.namedItem('name').dataset.edited)f.namedItem('name').value=s;$('#path').textContent='/srv/sites/'+f.slug.value}
f.namedItem('name').oninput=e=>e.target.dataset.edited=1
f.slug.oninput=e=>{e.target.dataset.edited=1;$('#path').textContent='/srv/sites/'+e.target.value}
f.type.onchange=()=>{f.ref.value=f.type.value==='Branch'?'main':f.type.value==='Tag'?'v1.0.0':''}
}
function hash(){return Math.random().toString(16).slice(2,9)}
function publish(p,e,via){p.events.unshift({kind:'Published',age:0,sha:e.sha,msg:e.msg,via});p.age=0;if(p.status!=='Paused')p.status='Live';if(via!=='Rollback')p.pending=null;toast('Demo release published')}

document.addEventListener('click',async e=>{
let btn=e.target.closest('[data-act]'),open=$('.menu'),same=open&&open.parentElement===btn?.parentElement
open?.remove()
if(!btn)return
let [a,v,w]=btn.dataset.act.split(':'),p=proj()
if(a==='menu'){if(!same)menu(btn,v);return}
if(a==='theme'){dark=!dark;document.documentElement.classList.toggle('dark',dark);header();return}
if(a==='close'){modal.close();return}
if(a==='copy'){
let el=btn.closest('.codebox').firstElementChild
try{await navigator.clipboard.writeText(el.dataset.val);btn.innerHTML=i('Check');setTimeout(()=>btn.innerHTML=i('Copy'),1400)}
catch{el.textContent=el.dataset.val;let range=document.createRange();range.selectNodeContents(el);let sel=getSelection();sel.removeAllRanges();sel.addRange(range);toast('Select Copy to copy this value')}return}
if(a==='show'){let el=btn.closest('.codebox').firstElementChild,visible=el.textContent===el.dataset.val;el.textContent=visible?'••••••••••••••••••••':el.dataset.val;btn.innerHTML=i(visible?'Eye':'EyeOff');btn.title=visible?'Reveal demo secret':'Hide demo secret';btn.setAttribute('aria-label',btn.title);return}
if(a==='go'){if(v==='Projects'&&page==='Projects'){q='';status='All statuses'}page=v;scrollTo(0,0)}
if(a==='project'||a==='tab'){if(a==='project')current=+v;page='detail';tab=a==='tab'?v:'Overview';scrollTo(0,0)}
if(a==='clear'){q='';status='All statuses'}
if(a==='view')view=v
if(a==='filter'){if(v==='status')status=['All statuses','Live','Failed','Paused'][w];if(v==='order')order=['Last updated','Name','Oldest first'][w];if(v==='af')af=['All projects',...projects.map(x=>x.name)][w];if(v==='ar')ar=['All results','Published','Failed'][w]}
if(a==='add')return add()
if(a==='reset')return popup('Reset demo?','<p>This restores the original sample projects, keys and deployment history.</p>','Reset demo',()=>{location.reload()})
if(a==='key')return popup('Generate SSH key','<p>This creates a sample record only. No private key is generated.</p>'+field('Key name','key','Read-only deploy key'),'Generate key',d=>{if(!d.key.trim()||keys.some(k=>k.name===d.key.trim()))return 'Choose a unique key name.';keys.push({name:d.key.trim(),finger:'SHA256:'+hash()+'…'+hash()});toast('Sample key created')})
if(a==='keyinfo'){let k=keys[v];return popup('Repository key',`<p>${esc(k.name)} · Demo key</p><div class="info">Sample fingerprint</div>${codebox(k.finger)}<h3>Assigned projects</h3>${projects.filter(p=>p.key===k.name).map(p=>'<div class="record">'+mark(p)+esc(p.name)+'</div>').join('')||'<p>No projects use this key yet.</p>'}`)}
if(a==='log'){
let pr=projects.find(x=>x.id==v),job=pr.events[w],bad=job.kind==='Failed'
return popup('Deployment log',`<p>${esc(pr.name)} · ${job.sha} · ${job.via}</p>${pill(job.kind)}<pre>00:00  ${job.via} deployment queued
00:01  Fetching ${esc(pr.ref)}
${bad?'<span class="logerr">02:01  Fetch timed out\\n       Retry limit reached</span>\\n02:01  Live directory unchanged'.replaceAll('\\n','\n'):'00:02  Prepared tracked files\n00:03  Published '+esc(folder(pr))}</pre>`)}
if(a==='pause'){
let resume=p.status==='Paused'
return popup(resume?'Resume automation?':'Pause automation?',`<p>${esc(p.name)} · ${esc(p.ref)}</p><p>${resume?'Resume immediately publishes the latest branch tip.':'Pushes will still be fetched. Live content stays unchanged until you deploy manually or resume.'}</p>`,resume?'Resume':'Pause',()=>{if(resume){p.status='Live';publish(p,p.pending||p.tip||p.events[0],'Resume')}else{p.status='Paused';toast('Automatic publishing paused')}})}
if(a==='deploy'||a==='hard'){
let next=p.pending||p.tip||p.events[0]
return popup(a==='hard'?'Hard re-deploy?':'Deploy now?',`<p>${esc(p.name)} · ${esc(p.ref)}</p><p>${a==='hard'?'Recreate the published directory even if the commit is unchanged.':'Publish the selected target to the live directory.'} ${p.status==='Paused'?'Automation will remain paused.':''}</p><code>${esc(folder(p))}</code>`,a==='hard'?'Hard re-deploy':'Deploy',()=>{if(a==='deploy'&&next.sha===live(p).sha){toast('Already live · No files changed');return}publish(p,next,'Manual')})}
if(a==='rollback'){let job=p.events[v];return popup('Roll back release?',`<p>${esc(job.msg)} · <code>${job.sha}</code></p>${select('Rollback mode','mode',['Temporary','Permanent'])}<p>Temporary keeps the current automation setting. Permanent pauses updates until you resume.</p>`,'Roll back',d=>{p.tip=p.tip||p.events[0];if(d.mode==='Permanent')p.status='Paused';publish(p,job,'Rollback');tab='Overview'})}
if(a==='rotate')return popup('Rotate webhook secret?','<p>The old secret will stop working. Update the webhook at the Git host with the replacement.</p>','Rotate secret',()=>{p.secret='sample_only_'+hash()+hash();toast('Demo secret rotated')})
if(a==='hook'){p.hook=!p.hook;toast(p.hook?'Demo webhook enabled':'Demo webhook disabled')}
if(a==='push'){
if(p.type!=='Branch'){toast('Fixed target · Push ignored');return}
p.pushReceived=true;p.tip={sha:hash(),msg:'Update content from GitHub'}
if(p.status==='Paused'){p.pending=p.tip;toast('Push fetched · Publishing paused')}else{publish(p,p.tip,'Webhook');tab='Overview'}}
render()
})
document.addEventListener('keydown',e=>{if(modal.open)return;if(e.key==='Escape')$('.menu')?.remove();if(e.key==='/'&&$('#search')&&e.target.tagName!=='INPUT'){e.preventDefault();$('#search').focus()}})
render()
