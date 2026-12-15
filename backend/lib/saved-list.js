'use strict';
const {check,decode}=require('./util'),sorter=require('../../frontend/table-sort'),pdf=require('./pdf');
const keys=['date','name','address','area','type','condition','brand','model','serial','capacity','old_reg','shop_out','fee'];
async function snapshot(s,input){
 const selection=input?.selection;check(Array.isArray(selection)&&selection.length>0,'Select at least 1 completed record.');
 const valid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
 check(selection.every(key=>typeof key==='string'&&valid.test(key))&&new Set(selection).size===selection.length,'Invalid or duplicate completed record selection.');
 const key=input.sort||'date',direction=input.direction||'desc';check(keys.includes(key)&&['asc','desc'].includes(direction),'Invalid completed record sort.');
 const jobs=[...new Set(selection.map(key=>key.split(':')[0]))],chosen=new Set(selection),found=new Map();
 const rows=[];for(let i=0;i<jobs.length;i+=500){const batch=jobs.slice(i,i+500);rows.push(...await s.q('SELECT id,title,stamping_date,snapshot FROM app_jobs WHERE id IN ('+batch.map(()=>'?').join(',')+') ORDER BY stamping_date DESC,created_at DESC,id',batch));}
 for(const job of rows){const saved=decode(job.snapshot);check(Array.isArray(saved.products)&&saved.settings,'Invalid completed record.');for(const p of saved.products){const id=job.id+':'+p.id;if(!chosen.has(id))continue;check(!found.has(id),'A selected record is duplicated inside its saved form.');const entry=saved.settings.list_entries?.[p.id]||{},fee=String(entry.stamping_fee??p.details?.stamping_fee??'');check(!fee||/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(fee),'A selected record has an invalid fee. Edit that completed record before printing.');found.set(id,{...p,id,date:job.stamping_date,fee,_entry:{...entry,stamping_fee:fee},_title:saved.settings.title||''});}}
 check(found.size===chosen.size,'Some selected completed records were edited, moved or deleted. Refresh and select the current records again.',409);
 const selected=sorter.sorted([...found.values()],{key,direction},{records:true}),dates=[...new Set(selected.map(p=>p.date))].sort(),titles=[...new Set(selected.map(p=>p._title))];
 const title=dates.length>1?'Selected completed records · '+pdf.displayDate(dates[0])+' - '+pdf.displayDate(dates.at(-1)):titles.length===1?titles[0]:'Selected completed records';
 return {settings:{title,stamping_date:dates.length===1?dates[0]:'',list_entries:Object.fromEntries(selected.map(p=>[p.id,p._entry]))},products:selected.map(({_entry,_title,date,fee,...p})=>p)};
}
async function print(s,input){const selected=await s.transaction(db=>snapshot(db,input));return pdf.generateList(selected);}
module.exports={snapshot,print};
