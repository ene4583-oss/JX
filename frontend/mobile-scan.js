'use strict';
// Phone staff can scan, add products, review the shared queue and correct products.
const phoneScanOnly=/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
if(phoneScanOnly){document.body.classList.add('phone-scan-only');$('queue-search').after($('queue-search-field'));}
const desktopProducts=products,desktopRoute=route,desktopScanProduct=scanProduct,desktopEditProduct=editProduct,desktopPrintList=printList,desktopQr=qr;
function phoneProductCard(p,inQueue=false){
 const card=node('article',undefined,'panel phone-product');card.dataset.productId=p.id;card.append(node('h2',p.name));{const created=node('p');created.append(node('strong','Last Saved Date: '),node('span',JxTableSort.savedDate(p)));card.append(created);}
 for(const [label,value]of [['Address',p.address],['kg',p.details.capacity],['Type',p.product_type],[inQueue?'Old Reg No.':'Registration',p.details.new_reg||p.details.old_reg],['Brand / Model',[p.brand,p.model].filter(Boolean).join(' / ')],['S/No',p.serial_no]]){const line=node('p');line.append(node('strong',label+': '),node('span',value||'—'));card.append(line);}
 if(inQueue||selected.has(p.id)){const line=node('p');line.append(node('strong','New Reg No.: '),node('span',productOverrides.get(p.id)?.details?.new_reg??p.queue_new_reg??'—'));card.append(line);}
 card.append(btn(inQueue?'Edit queue details':'Edit product',async()=>{const latest=await api('/products/'+encodeURIComponent(p.id));if(inQueue)editPrintProduct(latest);else editProduct(latest);}),btn('QR',()=>qr(p.id)));if(!inQueue)card.append(btn('Remove from scanned list',()=>clearWorkspaceProducts([p.id])));
 if(inQueue)card.append(btn('Remove from queue',()=>removeQueue([p.id])));
 else{const queued=selected.has(p.id),connected=!!activeDeviceGroup(),button=btn(queued?'Added to Print':connected?'Add to Print':'Scan pairing QR first',async()=>{add({...p,_queue_old_reg:p.details.new_reg||p.details.old_reg||''});try{await deliverToComputer(p);}finally{await products();}});button.disabled=queued||!connected;card.append(button);}
 return card;
}
products=async function(){if(!phoneScanOnly)return desktopProducts();await loadRecent();const root=$('product-list');root.replaceChildren(...orderedProductRows([...recentProducts.values()]).map(p=>phoneProductCard(p)));$('customer-list').replaceChildren();$('product-pagination').hidden=true;};
printList=function(){if(!phoneScanOnly)return desktopPrintList();const root=$('print-list'),rows=visibleQueueProducts();updateQueueSearchStatus(rows);root.replaceChildren(...rows.map(p=>phoneProductCard(p,true)));if(!rows.length)root.append(node('p',selected.size?'No matching products in Print Queue.':'No products in the queue.'));};
route=async function(){if(phoneScanOnly&&auth?.authenticated){const params=new URLSearchParams(location.hash.slice(1));if(!params.has('product')&&!params.has('pair')&&!params.has('group')&&!['#products','#print','#customers'].includes(location.hash))history.replaceState(null,'',location.pathname+location.search+'#products');}return desktopRoute();};
scanProduct=desktopScanProduct;
editProduct=function(p){if(phoneScanOnly)document.body.classList.toggle('phone-new-product',!p);const result=desktopEditProduct(p);return result;};
qr=desktopQr;
const desktopSyncStatus=setSyncStatus;setSyncStatus=function(text,error=false){desktopSyncStatus(text,error);$('mobile-sync-status').textContent=text;};
if(phoneScanOnly){$('products').querySelector('h1').textContent='Products & Scan';$('open-scanner').textContent='Scan QR';$('mobile-scan-help').hidden=false;if(auth?.authenticated&&formats)run(route);}
$('product-dialog').addEventListener('close',()=>{document.body.classList.remove('phone-new-product');if(phoneScanOnly&&!$('print').hidden)printList();});
