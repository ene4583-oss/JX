'use strict';
const {normalized,decode,hash}=require('./util');
const fields={brand:'brand',model:'model',fee:'stamping_fee',capacity:'capacity',interval:'interval'};
function comparable(kind,value){const text=normalized(value??'');if(kind==='fee'&&/^\d+(?:\.\d+)?$/.test(text))return Number(text).toFixed(2);return ['capacity','interval'].includes(kind)?text.replace(/\s/g,''):text;}
function matches(kind,value,from){return comparable(kind,value)===comparable(kind,from);}
function updateProduct(kind,p,from,to){const field=fields[kind],target=['brand','model'].includes(kind)?p:(p.details||{});if(!matches(kind,target[field],from))return false;target[field]=to;return true;}
async function rename(s,kind,from,to,actor,{history=true}={}){
 const rows=await s.q('SELECT * FROM app_products ORDER BY id FOR UPDATE');let products=0,records=0;
 for(const row of rows){const p={...row,details:decode(row.details)};if(!updateProduct(kind,p,from,to))continue;let identity=row.identity_hash;
 if(['brand','model'].includes(kind)&&identity){identity=row.serial_no?hash([row.customer_id,normalized(p.brand),normalized(p.model),normalized(row.serial_no)].join('\n')):null;if(identity&&(await s.q('SELECT id FROM app_products WHERE identity_hash=? AND id<>?',[identity,row.id])).length)identity=hash(identity+'\nproduct:'+row.id);}
 await s.q('UPDATE app_products SET brand=?,model=?,details=?,identity_hash=?,version=version+1,updated_at=updated_at WHERE id=?',[p.brand,p.model,JSON.stringify(p.details),identity,row.id]);products++;
 }
 if(history)for(const table of ['app_jobs','app_record_trash']){for(const row of await s.q('SELECT id,snapshot FROM '+table+' ORDER BY id FOR UPDATE')){const snapshot=decode(row.snapshot);let changed=false,printed=false;for(const p of snapshot.products||[]){if(updateProduct(kind,p,from,to)){changed=true;if(kind!=='fee')printed=true;}const entry=snapshot.settings?.list_entries?.[p.id];if(kind==='fee'&&entry&&matches(kind,entry.stamping_fee,from)){entry.stamping_fee=to;changed=true;}}
 if(changed){if(printed){const bytes=await require('./pdf').generate(snapshot,await require('./form-templates').resolved(s,snapshot));await s.q('UPDATE '+table+' SET snapshot=?,pdf=? WHERE id=?',[JSON.stringify(snapshot),bytes,row.id]);}else await s.q('UPDATE '+table+' SET snapshot=? WHERE id=?',[JSON.stringify(snapshot),row.id]);records++;}}}
 const legacy={brand:'Brand',model:'Model',fee:'Stamping Fee',capacity:'Capacity',interval:'Senggatan'}[kind];if(history&&legacy)for(const row of await s.q('SELECT source_hash,payload FROM app_legacy_history FOR UPDATE')){const payload=decode(row.payload);if(matches(kind,payload[legacy],from)){payload[legacy]=to;await s.q('UPDATE app_legacy_history SET payload=? WHERE source_hash=?',[JSON.stringify(payload),row.source_hash]);}}
 await s.audit(actor,'preset.rename',(kind+': '+from+' -> '+to).slice(0,100));return {products,records};
}
module.exports={rename,comparable,matches};
