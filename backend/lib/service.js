'use strict';
const QRCode = require('qrcode');
const { check, text, id, hash, normalized, decode, date, HttpError } = require('./util');
const formats = require('./formats');
const pdf = require('./pdf');
const productSql = 'SELECT p.*,c.name,c.address,c.area,c.phone,c.version AS customer_version,qd.new_reg AS queue_new_reg,UNIX_TIMESTAMP(p.created_at) AS created_epoch,UNIX_TIMESTAMP(p.updated_at) AS saved_epoch FROM app_products p JOIN app_customers c ON c.id=p.customer_id AND NOT EXISTS(SELECT 1 FROM app_deleted_products dp WHERE dp.product_id=p.id) AND NOT EXISTS(SELECT 1 FROM app_deleted_customers dc WHERE dc.customer_id=c.id) LEFT JOIN app_queue_drafts qd ON qd.product_id=p.id ';
class Service {
  constructor(db, publicUrl) { this.db = db; this.publicUrl = publicUrl; }
  async q(sql, args = []) { return (await this.db.query(sql, args))[0]; }
  async one(sql, args = []) { const rows = await this.q(sql, args); check(rows.length, 'Record not found.', 404); return rows[0]; }
  async productsByIds(ids){const products=[];for(let i=0;i<ids.length;i+=500){const batch=ids.slice(i,i+500);if(batch.length)products.push(...(await this.q(productSql+'WHERE p.id IN ('+batch.map(()=>'?').join(',')+')',batch)).map(row=>this.hydrate(row)));}return products;}
  async audit(user, action, entity) { await this.q('INSERT INTO app_audit(user_id,action,entity_id) VALUES (?,?,?)', [user, action, entity]); }
  async transaction(action) {
    const conn = await this.db.getConnection();
    try { await conn.beginTransaction(); const result = await action(new Service(conn, this.publicUrl)); await conn.commit(); return result; }
    catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
  }
  async createCustomer(input, user, {fillMissingArea=false} = {}) {
    const name=text(input,'name',255),address=text(input,'address',2000),area=require('./areas').canonical(text(input,'area',150)),phone=text(input,'phone',80);check(name,'Enter the customer name.');
    await require('./areas').remember(this,area);
    const key=require('./customer-key'),identity=key.identity({name,address,area}),legacy=hash(normalized(name)+'\n'+normalized(address)),blank=key.identity({name,address,area:''});
    const existing=await this.q('SELECT * FROM app_customers WHERE identity_hash IN (?,?,?) AND '+key.sql('name')+'=CAST(? AS BINARY) AND '+key.sql('address')+'=CAST(? AS BINARY) AND ('+key.sql('area')+'=CAST(? AS BINARY)'+(fillMissingArea?" OR TRIM(area)=''":'')+') ORDER BY (identity_hash=?) DESC,id LIMIT 1',[identity,legacy,fillMissingArea?blank:identity,normalized(name),normalized(address),normalized(area),identity]);
    if(existing.length){const current=existing[0],deleted=await this.q('SELECT customer_id FROM app_deleted_customers WHERE customer_id=?',[current.id]);check(!deleted.length,'This customer was deleted. An administrator can restore it from Deleted customers.',409);
      if(fillMissingArea&&!current.area.trim()&&area){await this.q('UPDATE app_customers SET identity_hash=?,area=?,version=version+1 WHERE id=?',[identity,area,current.id]);return this.customer(current.id);}
      if(current.identity_hash!==identity)await this.q('UPDATE app_customers SET identity_hash=?,updated_at=updated_at WHERE id=?',[identity,current.id]);return {...current,identity_hash:identity};
    }
    const customerId=id();await this.q('INSERT INTO app_customers(id,identity_hash,name,address,area,phone,created_by) VALUES (?,?,?,?,?,?,?)',[customerId,identity,name,address,area,phone,user]);await this.audit(user,'customer.create',customerId);return {...await this.customer(customerId),newly_created:true};
  }
  async productCustomer(current,next,user){
    const key=require('./customer-key');if(key.identity(current)!==key.identity(next))return this.createCustomer(next,user);
    // A product-only correction must not mutate a shared customer's contact/format fields.
    const customerId=id(),identity=hash(key.identity(next)+'\nproduct-customer:'+customerId);await this.q('INSERT INTO app_customers(id,identity_hash,name,address,area,phone,created_by) VALUES (?,?,?,?,?,?,?)',[customerId,identity,next.name,next.address,next.area,next.phone,user]);await this.audit(user,'customer.create',customerId);return this.customer(customerId);
  }
  async createManualCustomer(input,user){const key=require('./customer-key'),name=text(input,'name',255),address=text(input,'address',2000),area=require('./areas').canonical(text(input,'area',150));check(name,'Enter the customer name.');const matches=await this.q('SELECT * FROM app_customers WHERE '+key.sql('name')+'=CAST(? AS BINARY) AND '+key.sql('address')+'=CAST(? AS BINARY) AND '+key.sql('area')+'=CAST(? AS BINARY) AND NOT EXISTS(SELECT 1 FROM app_deleted_customers d WHERE d.customer_id=app_customers.id) ORDER BY (identity_hash=?) DESC,id LIMIT 1',[normalized(name),normalized(address),normalized(area),key.identity({name,address,area})]);const customer=matches[0]||await this.createCustomer(input,user);await this.q('INSERT IGNORE INTO app_manual_customers(customer_id) VALUES (?)',[customer.id]);return customer;}
  async customer(customerId) {for(let depth=0;depth<20;depth++){const rows=await this.q('SELECT target_id FROM app_customer_merges WHERE source_id=?',[customerId]);if(!rows.length)return this.one('SELECT * FROM app_customers WHERE id=? AND NOT EXISTS(SELECT 1 FROM app_deleted_customers dc WHERE dc.customer_id=app_customers.id)',[customerId]);customerId=rows[0].target_id;}throw new HttpError(409,'Customer changed. Reload its latest details.');}
  async customers(q) {
    check(q.length <= 100, 'Search text is too long.');
    return this.q('SELECT * FROM app_customers WHERE NOT EXISTS(SELECT 1 FROM app_deleted_customers dc WHERE dc.customer_id=app_customers.id) AND (name LIKE ? OR phone LIKE ? OR address LIKE ?) ORDER BY updated_at DESC LIMIT 100', [`%${q}%`, `%${q}%`, `%${q}%`]);
  }
  async updateCustomer(customerId,input,user,{propagateAddress=true}={}) {
    const next=Object.fromEntries([['name',255],['address',2000],['area',150],['phone',80]].map(([field,max])=>[field,text(input,field,max).toUpperCase()]));check(next.name,'Enter the customer name.');check(Number.isInteger(input.version),'Reload the record.');
    next.area=require('./areas').canonical(next.area);await require('./areas').remember(this,next.area);
    const before=await this.customer(customerId);check(before.id===customerId,'Customer was merged. Reopen its latest details before saving.',409);const key=require('./customer-key'),fields=['name','address','area'],match=fields.map(field=>key.sql(field)+'=CAST(? AS BINARY)').join(' AND '),active='NOT EXISTS(SELECT 1 FROM app_deleted_customers dc WHERE dc.customer_id=app_customers.id)';
    const rows=await this.q('SELECT * FROM app_customers WHERE '+(propagateAddress?match:'id=?')+' AND '+active+' ORDER BY id FOR UPDATE',propagateAddress?fields.map(field=>normalized(before[field])):[customerId]);const source=rows.find(row=>row.id===customerId);check(source&&source.version===input.version,'This customer changed. Reload it and try again.',409);
    const canonical=key.identity(next),matches=await this.q('SELECT * FROM app_customers WHERE '+match+' AND '+active+' ORDER BY (identity_hash=?) DESC,id FOR UPDATE',[...fields.map(field=>normalized(next[field])),canonical]);let target=matches[0]||source;
    if(rows.some(row=>row.id===target.id)){const held=await this.q('SELECT id FROM app_customers WHERE identity_hash=? AND id<>?',[canonical,target.id]);await this.q('UPDATE app_customers SET identity_hash=?,name=?,address=?,area=?,phone=?,version=version+1 WHERE id=?',[held.length?target.identity_hash:canonical,next.name,next.address,next.area,next.phone,target.id]);await this.audit(user,'customer.update',target.id);target=await this.customer(target.id);}
    const mergedIds=[],versions={};for(const row of rows){if(row.id===target.id)continue;const merged=await require('./customer-merge').merge(this,row,target,user);mergedIds.push(...merged.merged_customer_ids);Object.assign(versions,merged.product_versions);target=merged;}
    const result={...await this.customer(target.id),merged_customer_ids:mergedIds,product_versions:versions};return {...result,affected_customers:[result]};
  }

  async customerDeletionInfo(customerId,user){
    check(user.role==='ADMIN','Administrator access is required.',403);
    const c=await this.customer(customerId),count=await this.one('SELECT COUNT(*) AS products FROM app_products WHERE customer_id=?',[customerId]);
    return {...c,products:Number(count.products)};
  }
  async deleteCustomer(customerId,input,user){
    check(user.role==='ADMIN','Administrator access is required.',403);
    const c=await this.one('SELECT * FROM app_customers WHERE id=? FOR UPDATE',[customerId]);
    check(Number.isInteger(input?.version)&&c.version===input.version,'This customer changed. Reload it before deleting.',409);
    const info=await this.customerDeletionInfo(customerId,user);
    check(Number.isInteger(input?.products)&&input.products===info.products,'The linked products changed. Review the customer again before deleting.',409);
    await this.q('INSERT INTO app_deleted_customers(customer_id,deleted_by) VALUES (?,?)',[customerId,user.id]);
    await this.q('UPDATE app_customers SET version=version+1 WHERE id=?',[customerId]);
    await this.audit(user.id,'customer.delete',customerId);
    return {success:true,customer_id:customerId,products:info.products};
  }
  async deletedCustomers(q,user){
    check(user.role==='ADMIN','Administrator access is required.',403);check(q.length<=100,'Search text is too long.');
    return this.q('SELECT c.*,dc.deleted_at,(SELECT COUNT(*) FROM app_products p WHERE p.customer_id=c.id) AS products FROM app_customers c JOIN app_deleted_customers dc ON dc.customer_id=c.id WHERE c.name LIKE ? OR c.address LIKE ? OR c.phone LIKE ? ORDER BY dc.deleted_at DESC,c.id LIMIT 100',Array(3).fill('%'+q+'%'));
  }
  async restoreCustomer(customerId,user){
    check(user.role==='ADMIN','Administrator access is required.',403);
    await this.one('SELECT id FROM app_customers WHERE id=? FOR UPDATE',[customerId]);
    const result=await this.q('DELETE FROM app_deleted_customers WHERE customer_id=?',[customerId]);check(result.affectedRows===1,'Deleted customer not found.',404);
    await this.q('UPDATE app_customers SET version=version+1 WHERE id=?',[customerId]);await this.audit(user.id,'customer.restore',customerId);return this.customer(customerId);
  }
  hydrate(row) { return { ...row, details: decode(row.details), template_page: formats.types.indexOf(row.product_type) + 1 }; }
  async product(productId) { return this.hydrate(await this.one(productSql + 'WHERE p.id=?', [productId])); }
  productSearch(q) {
    check(typeof q==='string'&&q.length<=100, 'Search text is too long.');
    const filter = "WHERE c.name LIKE ? OR p.serial_no LIKE ? OR p.brand LIKE ? OR p.model LIKE ? OR c.address LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(p.details,'$.new_reg')) LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(p.details,'$.old_reg')) LIKE ?";
    const args = Array(7).fill(`%${q}%`);
    if(!q.replace(/[\s/-]/g,''))return {filter,args};
    const regExpression=key=>"UPPER(REPLACE(REPLACE(REPLACE(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.details,'$."+key+"')),''),' ',''),'-',''),'/','')) LIKE ?";
    return {filter:filter+' OR '+regExpression('new_reg')+' OR '+regExpression('old_reg'),args:[...args,...Array(2).fill('%'+q.replace(/[\s/-]/g,'').toUpperCase()+'%')]};
  }
  async products(q,page,sort='sequence',direction='asc') {
    check(Number.isInteger(page)&&page>=0,'Invalid search conditions.');
    const order=require('./product-sort').orderBy(sort,direction);
    const {filter,args}=this.productSearch(q);
    const count = await this.one('SELECT COUNT(*) AS count FROM app_products p JOIN app_customers c ON c.id=p.customer_id AND NOT EXISTS(SELECT 1 FROM app_deleted_products dp WHERE dp.product_id=p.id) AND NOT EXISTS(SELECT 1 FROM app_deleted_customers dc WHERE dc.customer_id=c.id) ' + filter, args);
    const rows = await this.q(productSql + filter + ' ORDER BY '+order+' LIMIT 30 OFFSET ?', [...args, page * 30]);
    return { total: Number(count.count), page, items: rows.map(row => this.hydrate(row)) };
  }
  async deleteProduct(productId,input,user){
    const product=await this.product(productId);
    const locked=await this.one('SELECT version FROM app_products WHERE id=? FOR UPDATE',[productId]);
    check(Number.isInteger(input?.version)&&locked.version===input.version,'This product changed. Reload it before deleting.',409);
    await this.q('INSERT INTO app_deleted_products(product_id,deleted_by) VALUES (?,?)',[productId,user.id]);
    await this.q('UPDATE app_products SET identity_hash=NULL,version=version+1,updated_at=updated_at WHERE id=?',[productId]);
    await this.q('DELETE FROM app_group_queue WHERE product_id=?',[productId]);
    await this.q('DELETE FROM app_group_products WHERE product_id=?',[productId]);
    await this.q('DELETE FROM app_queue_drafts WHERE product_id=?',[productId]);
    await this.q('DELETE FROM app_scan_items WHERE product_id=?',[productId]);
    await this.audit(user.id,'product.delete',productId);
    return {success:true,product_id:product.id};
  }
  async qrProducts(q){const {filter,args}=this.productSearch(q);return (await this.q(productSql+filter+' ORDER BY p.updated_at DESC,p.id',args)).map(row=>this.hydrate(row));}
  async qrLabels(input){const ids=input?.product_ids;check(Array.isArray(ids)&&ids.length>0,'Select at least 1 product for QR labels.');check(ids.every(value=>typeof value==='string'&&/^[0-9a-f-]{36}$/i.test(value))&&new Set(ids).size===ids.length,'Invalid or duplicate product IDs.');const rows=await this.productsByIds(ids),byId=new Map(rows.map(row=>[row.id,row]));check(rows.length===ids.length,'Some selected products no longer exist. Refresh the QR selection.',404);return require('./qr-labels').generate(ids.map(id=>byId.get(id)),this.publicUrl);}
  async saveProduct(existing, input, user, {preserveSavedDate=false} = {}) {
    check(input&&typeof input==='object'&&!Array.isArray(input),'Invalid product details.');
    const upper=keys=>Object.fromEntries(keys.map(k=>[k,text(input,k,150).toUpperCase()]));input={...input,...upper(['brand','model','serial_no'])};if(input.customer){check(typeof input.customer==='object'&&!Array.isArray(input.customer),'Invalid customer details.');const c=input.customer;input.customer=Object.fromEntries([['name',255],['address',2000],['phone',80],['area',150]].map(([k,max])=>[k,text(c,k,max).toUpperCase()]));}
    check(input.details==null||typeof input.details==='object'&&!Array.isArray(input.details),'Invalid product details.');
    if(input.details)input.details={...input.details,...Object.fromEntries(['new_reg','old_reg','last_reg','capacity','manufacturer','notes','last_branch'].filter(k=>Object.hasOwn(input.details,k)).map(k=>[k,text(input.details,k,k==='notes'?1000:200).toUpperCase()]))};
    const originalProduct=existing?await this.product(existing):null;let saveVersion=input.version;if(existing){const locked=await this.one('SELECT version FROM app_products WHERE id=? FOR UPDATE',[existing]);check(locked.version===input.version,'This product changed. Reload it and try again.',409);}
    let customerChanges=[];let customer = text(input, 'customer_id', 36);
    if (!customer) {
      check(input.customer && typeof input.customer === 'object' && !Array.isArray(input.customer), 'Select or enter a customer.');
      customer = (await this.createCustomer(input.customer, user)).id;
    } else {const current=await this.customer(customer);customer=current.id;if(input.customer&&Object.hasOwn(input,'customer_version')){check(Number.isInteger(input.customer_version)&&current.version===input.customer_version,'Customer changed. Reload before saving.',409);const next=Object.fromEntries(['name','address','area','phone'].map(k=>[k,String(input.customer[k]??'').toUpperCase()]));if(Object.keys(next).some(k=>current[k]!==next[k]))customer=(await this.productCustomer(current,next,user)).id;}}
    const company = text(input, 'company', 3), type = text(input, 'product_type', 20), brand = text(input, 'brand', 150), model = text(input, 'model', 150), serial = text(input, 'serial_no', 150);
    check(formats.valid(company, type), 'Choose DE / MCM and a valid product type.'); check(brand, 'Enter the brand.');
    let identity = serial ? hash([customer, normalized(brand), normalized(model), normalized(serial)].join('\n')) : null;
    if(existing&&identity){const duplicate=await this.q('SELECT id FROM app_products WHERE identity_hash=? AND id<>?',[identity,existing]);if(duplicate.length&&((originalProduct.customer_id!==customer&&normalized(originalProduct.brand)===normalized(brand)&&normalized(originalProduct.model)===normalized(model)&&normalized(originalProduct.serial_no)===normalized(serial))||originalProduct.identity_hash===hash(identity+'\nproduct:'+existing)))identity=hash(identity+'\nproduct:'+existing);}
    check(input.details == null || typeof input.details === 'object' && !Array.isArray(input.details), 'Invalid product details.');
    const details = Object.fromEntries(Object.keys(formats.details).map(key => [key, require('./counterpoise').detailText(input.details || {}, key, key === 'notes' ? 1000 : 200)]));
    if (details.last_date) date(details.last_date);
    details.shop_out=require('./product-fields').shopOut(details.shop_out);
    const productId = existing || id();
    if (!existing) {
      await this.q('INSERT INTO app_products(id,customer_id,company,product_type,brand,model,serial_no,identity_hash,details,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)', [productId, customer, company, type, brand, model, serial, identity, JSON.stringify(details), user]);
    } else {
      check(Number.isInteger(input.version), 'Reload the record.');
      const result = await this.q('UPDATE app_products SET customer_id=?,company=?,product_type=?,brand=?,model=?,serial_no=?,identity_hash=?,details=?,updated_at='+ (preserveSavedDate?'updated_at':'CURRENT_TIMESTAMP') +',version=version+1 WHERE id=? AND version=?', [customer, company, type, brand, model, serial, identity, JSON.stringify(details), productId, saveVersion]);
      check(result.affectedRows === 1, 'This product changed. Reload it and try again.', 409);
    }
    await this.audit(user, existing ? 'product.update' : 'product.create', productId);
    return {...await this.product(productId),...(customerChanges.length?{customer_changes:customerChanges}:{})};
  }
  async qr(productId) {
    const product = await this.product(productId), link = this.publicUrl + '/#product=' + productId;
    const matrix=QRCode.create(link,{errorCorrectionLevel:'M'}).modules;
    return { product, link, image: await QRCode.toDataURL(link, { width: 350, margin: 2 }),modules:{size:matrix.size,data:Array.from(matrix.data)} };
  }
  async activePairs(user) { return this.q('SELECT s.id,s.created_at,s.expires_at,(s.mobile_hash IS NOT NULL) AS paired,d.desktop_name,d.mobile_name FROM app_scan_sessions s LEFT JOIN app_pair_devices d ON d.session_id=s.id WHERE s.owner_id=? AND s.expires_at>NOW() ORDER BY s.created_at DESC', [user]); }
  async createPair(user,input={}) {
    await this.q('DELETE FROM app_scan_sessions WHERE expires_at<CURRENT_TIMESTAMP');
    const count = await this.one('SELECT COUNT(*) AS count FROM app_scan_sessions WHERE owner_id=?', [user]);
    check(count.count < 5, 'At most 5 pairings are allowed. End an old session first.');
    const sessionId = id(), pair = require('node:crypto').randomBytes(32).toString('hex');
    await this.q('INSERT INTO app_scan_sessions(id,owner_id,pair_hash,pair_expires,expires_at) VALUES (?,?,?,DATE_ADD(NOW(),INTERVAL 5 MINUTE),DATE_ADD(NOW(),INTERVAL 30 DAY))', [sessionId, user, hash(pair)]);
    await require('./pair-devices').desktop(this,sessionId,input);
    const link = this.publicUrl + '/#session=' + sessionId + '&pair=' + pair;
    await this.audit(user, 'pair.create', sessionId);
    return { id: sessionId, link, image: await QRCode.toDataURL(link, { width: 280, margin: 2 }) };
  }
  async acceptPair(sessionId, pair, user,input={}) {
    const mobile = require('node:crypto').randomBytes(32).toString('hex');
    const result = await this.q('UPDATE app_scan_sessions SET pair_hash=NULL,mobile_hash=? WHERE id=? AND pair_hash=? AND pair_expires>NOW() AND expires_at>NOW()', [hash(mobile), sessionId, hash(pair)]);
    check(result.affectedRows === 1, 'Pairing code expired or was used. Create a new one on the computer.');
    await this.q('UPDATE app_scan_sessions SET expires_at=DATE_ADD(NOW(),INTERVAL 30 DAY) WHERE id=?',[sessionId]);
    await require('./pair-devices').phone(this,sessionId,input,user);await this.audit(user, 'pair.accept', sessionId);
    const row=await this.one('SELECT UNIX_TIMESTAMP(expires_at)*1000 AS expires_ms FROM app_scan_sessions WHERE id=?',[sessionId]);return { id: sessionId, mobile,devices:await require('./pair-devices').devices(this,sessionId),expires_at:new Date(Number(row.expires_ms)).toISOString() };
  }
  async ownedPair(sessionId, user) { return this.one('SELECT *,UNIX_TIMESTAMP(expires_at)*1000 AS expires_ms FROM app_scan_sessions WHERE id=? AND owner_id=? AND expires_at>NOW()', [sessionId, user]); }
  async pairStatus(sessionId, user) {
    const pair = await this.ownedPair(sessionId, user);
    await this.q('UPDATE app_pair_devices SET desktop_seen_at=UTC_TIMESTAMP(3) WHERE session_id=?',[sessionId]);
    const rows = await this.q(productSql.replace('SELECT p.*,','SELECT p.*,COALESCE(delivery.version,0) AS delivery_version,COALESCE(delivery.acknowledged,0) AS delivery_acknowledged,') + 'JOIN app_scan_items i ON i.product_id=p.id LEFT JOIN app_scan_deliveries delivery ON delivery.session_id=i.session_id AND delivery.product_id=i.product_id WHERE i.session_id=? ORDER BY i.scanned_at,p.id', [sessionId]);
    return { id:pair.id,expires_at:new Date(Number(pair.expires_ms)).toISOString(),paired: !!pair.mobile_hash,devices:await require('./pair-devices').devices(this,sessionId), items: rows.map(row => this.hydrate(row)) };
  }
  async send(sessionId, mobile, productId, user) {
    const active=await this.q('SELECT id FROM app_scan_sessions WHERE id=? AND mobile_hash=? AND expires_at>NOW() FOR UPDATE',[sessionId,hash(mobile)]);check(active.length,'Phone pairing expired or was ended. Create a new pairing QR on the computer and scan it again.',410);
    await require('./pair-devices').verifyPhone(this,sessionId,mobile,user);await this.q('UPDATE app_pair_devices SET mobile_seen_at=UTC_TIMESTAMP(3) WHERE session_id=?',[sessionId]);
    const product = await this.product(productId);
    await this.q('INSERT INTO app_scan_items(session_id,product_id,scanned_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE scanned_by=VALUES(scanned_by)', [sessionId, productId, user]);
    await this.q('INSERT INTO app_scan_deliveries(session_id,product_id) VALUES (?,?) ON DUPLICATE KEY UPDATE version=version+1',[sessionId,productId]);const delivery=await this.one('SELECT version FROM app_scan_deliveries WHERE session_id=? AND product_id=?',[sessionId,productId]);
    return { success: true, product,delivery_version:Number(delivery.version) };
  }
  async acknowledgeDeliveries(sessionId,input,user){
    await this.ownedPair(sessionId,user);check(Array.isArray(input.items),'Invalid delivery acknowledgements.');
    for(const item of input.items){check(typeof item.product_id==='string'&&Number.isInteger(item.version)&&item.version>=0,'Invalid delivery version.');await this.q('UPDATE app_scan_deliveries SET acknowledged=GREATEST(acknowledged,LEAST(version,?)) WHERE session_id=? AND product_id=?',[item.version,sessionId,item.product_id]);}
    return {success:true};
  }
  async deliveryStatus(sessionId,input,user){
    const active=await this.q('SELECT id FROM app_scan_sessions WHERE id=? AND mobile_hash=? AND expires_at>NOW()',[sessionId,hash(text(input,'mobile',100))]);check(active.length,'Phone pairing expired or was ended. Pair again on the computer.',410);
    await require('./pair-devices').verifyPhone(this,sessionId,text(input,'mobile',100),user);
    const delivery=await this.one('SELECT version,acknowledged FROM app_scan_deliveries WHERE session_id=? AND product_id=?',[sessionId,text(input,'product',36)]);check(Number.isInteger(input.version)&&input.version>0,'Invalid delivery version.');return {received:Number(delivery.acknowledged)>=input.version,version:Number(delivery.version)};
  }
  async endPair(sessionId, user) { await this.ownedPair(sessionId, user); await this.q('DELETE FROM app_scan_sessions WHERE id=?', [sessionId]); await this.audit(user, 'pair.end', sessionId); return { success: true }; }
  async snapshot(input, listPreview = false) {
    const ids = input.product_ids;
    check(Array.isArray(ids) && ids.length > 0 && ids.every(value => typeof value === 'string') && new Set(ids).size === ids.length, 'Select at least 1 different product to print.');
    check(formats.companies.includes(input.company), 'Choose DE or MCM before printing.');
    const settings = Object.fromEntries(['stamping_date', 'bill_no', 'branch', 'stamping_fee', 'total_price'].map(key => [key, text(input, key, 150)]));
    date(settings.stamping_date);settings.title=text(input,'title',200);
    settings.list_entries = {};
    check(input.product_overrides == null || typeof input.product_overrides === 'object' && !Array.isArray(input.product_overrides), 'Invalid form details.');
    check(input.list_entries == null || typeof input.list_entries === 'object' && !Array.isArray(input.list_entries), 'Invalid list data.');
    const checkedTemplates=new Set(),products = [],loaded=new Map((await this.productsByIds(ids)).map(product=>[product.id,product]));check(loaded.size===ids.length,'A selected product no longer exists. Refresh and select again.',404);
    for (const productId of ids) {
      const p = loaded.get(productId),currentRegistration=p.details.new_reg||p.details.old_reg||'';
      const override = input.product_overrides?.[productId];
      if (override) {
        for (const key of ['name','address','area','phone','brand','model','serial_no','product_type']) if(Object.hasOwn(override,key))p[key]=text(override,key,key==='address'?2000:255);
        if (override.details) for(const key of Object.keys(formats.details)) if(Object.hasOwn(override.details,key))p.details[key]=require('./counterpoise').detailText(override.details,key,key==='notes'?1000:200);
        check(p.name.trim(), 'Enter the customer name.');
      }
      p.details.shop_out=require('./product-fields').shopOut(p.details.shop_out);
      if(input.workflow_mode||listPreview){p.details.new_reg=override?.details?.new_reg??p.queue_new_reg??'';p.details.old_reg=currentRegistration;p.details.last_reg=currentRegistration;if(!listPreview)p.details.new_reg=p.details.new_reg||currentRegistration;}
      check(p.brand.trim(), 'Enter the product brand first.'); check(formats.types.includes(p.product_type), 'Confirm the product type before printing.');
      if(!listPreview&&!checkedTemplates.has(p.product_type)){await require('./form-templates').assertActive(this,input.company,p.product_type);checkedTemplates.add(p.product_type);}
      const entry = input.list_entries?.[productId] || {stamping_fee:p.details.stamping_fee||''};
      const fee = text(entry, 'stamping_fee', 20), sticker = text(entry, 'sticker_no', 80);
      check(!fee || /^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(fee), 'Stamping fee must be non-negative with at most two decimal places.');
      settings.list_entries[productId] = { stamping_fee: fee, sticker_no: sticker };
      products.push({ ...p, default_company: p.company, company: input.company });
    }
    return { settings, products };
  }
  async previewList(input) { return pdf.generateList(await this.snapshot(input, true)); }
  async jobList(jobId) { return pdf.generateList(decode((await this.one('SELECT snapshot FROM app_jobs WHERE id=?', [jobId])).snapshot)); }
  async preview(input) { const snap=await this.snapshot(input);return pdf.generate(snap,await require('./form-templates').resolved(this,snap)); }
  async saveJob(input, user) {
    const requestId = text(input, 'request_id', 36); check(/^[0-9a-f-]{36}$/i.test(requestId), 'Refresh the page and retry.');
    const existing = await this.q('SELECT id FROM app_jobs WHERE request_id=? AND created_by=?', [requestId, user]); if (existing.length) return existing[0];
    const snapshot = await this.snapshot(input), bytes = await pdf.generate(snapshot,await require('./form-templates').resolved(this,snapshot)), jobId = id();
    await this.q('INSERT INTO app_jobs(id,request_id,title,stamping_date,snapshot,pdf,created_by) VALUES (?,?,?,?,?,?,?)', [jobId, requestId, text(input, 'title', 200) || 'Stamping ' + snapshot.settings.stamping_date, snapshot.settings.stamping_date, JSON.stringify(snapshot), bytes, user]);
    for (const product of snapshot.products) await this.q('INSERT INTO app_job_items(job_id,product_id) VALUES (?,?)', [jobId, product.id]);
    await this.audit(user, 'job.create', jobId); return { id: jobId };
  }
  async job(jobId) { const row=await this.one('SELECT id,title,created_by,snapshot FROM app_jobs WHERE id=?',[jobId]);return {...row,snapshot:decode(row.snapshot)}; }
  async ownedJob(jobId,user) { const job=await this.job(jobId);check(user.role==='ADMIN'||job.created_by===user.id,'You can only edit or delete your own saved forms.',403);return job; }
  async updateJob(jobId,input,user) {
    await this.ownedJob(jobId,user);const snapshot=await this.snapshot(input),bytes=await pdf.generate(snapshot,await require('./form-templates').resolved(this,snapshot));
    await this.q('UPDATE app_jobs SET title=?,stamping_date=?,snapshot=?,pdf=? WHERE id=?',[text(input,'title',200)||'Stamping '+snapshot.settings.stamping_date,snapshot.settings.stamping_date,JSON.stringify(snapshot),bytes,jobId]);
    await this.q('DELETE FROM app_job_items WHERE job_id=?',[jobId]);for(const p of snapshot.products)await this.q('INSERT INTO app_job_items(job_id,product_id) VALUES (?,?)',[jobId,p.id]);
    await this.audit(user.id,'job.update',jobId);return {id:jobId};
  }
  async deleteJob(jobId,user) { await this.ownedJob(jobId,user);await this.q('DELETE FROM app_job_items WHERE job_id=?',[jobId]);await this.q('DELETE FROM app_jobs WHERE id=?',[jobId]);await this.audit(user.id,'job.delete',jobId);return {success:true}; }
  async exportProducts() { const rows=await this.q(productSql+' ORDER BY p.created_at');return require('./export').records(rows.map(p=>({p:{...p,details:decode(p.details)},settings:{},index:0}))); }
  async recordSummary() {
    const row=await this.one("SELECT COUNT(*) AS forms,COALESCE(SUM(JSON_LENGTH(JSON_EXTRACT(snapshot,'$.products'))),0) AS records,DATE_FORMAT(MIN(stamping_date),'%Y-%m-%d') AS first_date,DATE_FORMAT(MAX(stamping_date),'%Y-%m-%d') AS last_date FROM app_jobs");
    return {...row,forms:Number(row.forms),records:Number(row.records)};
  }
  async exportRecords(jobId,filter={}) {
    const f=require('./workflow').filters(filter);
    const rows=jobId?[await this.job(jobId)]:await this.q('SELECT title,snapshot FROM app_jobs'+f.where+' ORDER BY stamping_date,created_at',f.args);
    let records=rows.flatMap(row=>{const snap=typeof row.snapshot==='object'&&row.snapshot.products?row.snapshot:decode(row.snapshot);return snap.products.map((p,index)=>({p,settings:snap.settings,index}));});
    if(filter.q)records=records.filter(row=>require('./workflow').matchesRecord(row.p,filter.q));

    return require('./export').records(records,{completed:true});
  }
  async jobs() { return this.q("SELECT j.id,j.title,j.stamping_date,j.created_at,j.created_by,u.username,JSON_LENGTH(JSON_EXTRACT(j.snapshot,'$.products')) AS count FROM app_jobs j JOIN app_users u ON u.id=j.created_by ORDER BY j.created_at DESC LIMIT 200"); }
  async jobPdf(jobId) { return (await this.one('SELECT pdf FROM app_jobs WHERE id=?', [jobId])).pdf; }
  async history(productId) {
    await this.product(productId);
    const jobs = await this.q('SELECT j.id,j.title,j.stamping_date FROM app_jobs j JOIN app_job_items i ON i.job_id=j.id WHERE i.product_id=? ORDER BY j.created_at DESC', [productId]);
    const rows = await this.q('SELECT payload FROM app_legacy_history WHERE product_id=? ORDER BY created_at DESC LIMIT 100', [productId]);
    return { jobs, imported: rows.map(row => decode(row.payload)) };
  }
  async users() { return (await this.q('SELECT id,username,role,active,created_at FROM app_users ORDER BY username')).map(row => ({ ...row, active: !!row.active })); }
  async saveUser(existing, input, actor) {
    const username = text(input, 'username', 80), role = text(input, 'role', 16);
    check(username.length>0,'Enter a username.');
    check(['ADMIN', 'EMPLOYEE'].includes(role), 'Invalid role.');
    const password = input.password ?? ''; check(typeof password === 'string', 'Invalid password format.');
    if (!existing || password) check(password.length>0,'Enter a password.');
    const userId = existing || id();
    if (!existing) await this.q('INSERT INTO app_users(id,username,password_hash,role) VALUES (?,?,?,?)', [userId, username, await require('./passwords').encode(password), role]);
    else {
      await this.one('SELECT id FROM app_users WHERE id=?', [userId]);
      const admins = await this.q("SELECT id FROM app_users WHERE role='ADMIN' AND active=TRUE FOR UPDATE");
      const active = input.active !== false;
      if (admins.some(row => row.id === userId) && (!active || role !== 'ADMIN')) check(admins.length > 1, 'Keep at least one active administrator.');
      await this.q('UPDATE app_users SET username=?,role=?,active=? WHERE id=?', [username, role, active, userId]);
      if (password) await this.q('UPDATE app_users SET password_hash=? WHERE id=?', [await require('./passwords').encode(password), userId]);
    }
    await this.audit(actor, 'user.save', userId); return { success: true };
  }
}
module.exports = { Service };
