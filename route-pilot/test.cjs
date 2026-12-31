const fs=require('fs'),vm=require('vm'),assert=require('assert');
const ctx=vm.createContext({});vm.runInContext(fs.readFileSync(__dirname+'/Code.gs','utf8'),ctx);
const out=ctx.normalize_({routes:[{visits:[{}, {shipmentIndex:2}],metrics:{travelDistanceMeters:123,totalDuration:'90s'}}]},['A','B','C'],[{label:'Monday'}]);
assert.equal(out.routes[0].stops.map(x=>x.address).join(','),'A,C');
assert.equal(out.unassigned.join(','),'B');
assert.equal(out.routes[0].meters,123);
assert.throws(()=>ctx.normalize_({routes:[{visits:[{},{}]}]},['A'],[{label:'Monday'}]));
assert.throws(()=>ctx.normalize_({routes:[{vehicleIndex:3,visits:[{}]}]},['A'],[{label:'Monday'}]));
assert.equal(ctx.datePlus_('2027-01-04',1),'2027-01-05');
assert.throws(()=>ctx.datePlus_('2027-02-30',0));
console.log('Route response and date checks passed.');


const crypto=require('crypto');
const header=['Mode','Cutoff Tuesday','Order ID','DUOs','Street Address','Address 2','City','State','ZIP Code','Country'];
const row=['TEST ONLY','2027-01-05','123',2,'100 Example Way','Unit 4','Example City','TX','75001','US'];
assert.equal(ctx.cutoffForMonday_('2027-01-11'),'2027-01-05');
assert.throws(()=>ctx.cutoffForMonday_('2027-01-12'),/Monday/);
const orders=ctx.parsePilotRows_([header,row], '2027-01-05');
assert.equal(orders[0].orderId,'123');
assert.equal(orders[0].duos,2);
assert.ok(orders[0].address.includes('Unit 4'));
assert.ok(!orders[0].navigationAddress.includes('Unit 4'));
const withMetadata=ctx.normalize_({routes:[{visits:[{}]}]},[orders[0].address],[{label:'Monday'}],orders);
assert.equal(withMetadata.routes[0].stops[0].orderId,'123');
assert.equal(withMetadata.routes[0].stops[0].duos,2);
assert.equal(ctx.normalize_({routes:[]},[orders[0].address],[{label:'Monday'}],orders).unassigned[0].orderId,'123');
for (const bad of [
 [header,row,row], [header,['LIVE',...row.slice(1)]],
 [header,[row[0],'2027-01-12',...row.slice(2)]],
 [header,[...row.slice(0,3),0,...row.slice(4)]],
 [header,[...row.slice(0,8),'badZIP',row[9]]],
 [header,[...row.slice(0,3),true,...row.slice(4)]],
 [header], [['Wrong header'],row]
]) assert.throws(()=>ctx.parsePilotRows_(bad,'2027-01-05'));
let actor='owner@example.com',reads=0;
const props={OWNER_EMAIL:'owner@example.com',CLOUD_PROJECT_ID:'example-project',DELIVERY_SPREADSHEET_ID:'example_sheet_id_123456'};
ctx.PropertiesService={getScriptProperties:()=>({getProperty:k=>props[k]})};
ctx.Session={getActiveUser:()=>({getEmail:()=>actor})};
ctx.ScriptApp={getOAuthToken:()=>'fake-token'};
ctx.Utilities={DigestAlgorithm:{SHA_256:'sha256'},Charset:{UTF_8:'utf8'},
 computeDigest:(algorithm,input)=>crypto.createHash(algorithm).update(input).digest(),
 base64EncodeWebSafe:bytes=>Buffer.from(bytes).toString('base64url')};
ctx.UrlFetchApp={fetch:(url,options)=>{
 reads++;
 assert.ok(url.includes('sheets.googleapis.com'));
 assert.ok(decodeURIComponent(url).includes("'Pilot Orders 2027-01-05'!A1:J101"));
 assert.equal(options.method,'get');
 return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({values:[header,row]})};
}};
actor='other@example.com';
assert.throws(()=>ctx.loadPilotOrders('2027-01-11'),/Private driver access/);
assert.equal(reads,0);
actor='owner@example.com';
const snapshot=ctx.loadPilotOrders('2027-01-11');
assert.equal(snapshot.duos,2);
assert.equal(snapshot.orders.length,1);
assert.equal(reads,1);
assert.throws(()=>ctx.planRoute({source:'sheet',monday:'2027-01-11',fingerprint:'stale'}),/changed or were not loaded/);
assert.equal(reads,2);
console.log('Test snapshot, read-only request, ownership, stale snapshot and order mapping checks passed.');

let fakeAddresses = {};
ctx.Maps={newGeocoder:()=>({setRegion:()=>({geocode:a=>fakeAddresses[a]||{status:'OK',results:[{geometry:{location:{lat:32,lng:-96},location_type:'ROOFTOP'}}]}})})};
fakeAddresses['bad stop']={status:'OK',results:[{geometry:{location:{lat:32,lng:-96},location_type:'APPROXIMATE'}}]};
fakeAddresses['bad origin']={status:'ZERO_RESULTS',results:[]};
assert.throws(()=>ctx.validateLocations_('bad origin','good return',['bad stop'],[{orderId:'123',navigationAddress:'bad stop'}]),err=>err.message.includes('Departure address')&&err.message.includes('Order #123')&&err.message.includes('approximate')&&err.message.includes('No route optimization attempt used'));
assert.equal(ctx.validateLocations_('good origin','good origin',['good stop'],null).stops.length,1);
// Route-level quota regression: a failed geocode increments validation only.
ctx.Utilities.parseDate=(v)=>new Date(v.replace(' ','T')+':00Z');
ctx.Utilities.formatDate=(d,tz,pattern)=>pattern==='yyyy-MM-dd'?d.toISOString().slice(0,10):d.toISOString().slice(0,16).replace('T',' ');
const propWrites={};ctx.PropertiesService={getScriptProperties:()=>({getProperty:k=>props[k]||propWrites[k],setProperty:(k,v)=>{propWrites[k]=v;}})};
ctx.LockService={getScriptLock:()=>({tryLock:()=>true,releaseLock:()=>{}})};
const future='2099-01-05';
assert.equal(new Date(future+'T00:00:00Z').getUTCDay(),1);
const input={source:'manual',monday:future,origin:'good origin',addresses:'bad stop',serviceMinutes:5,monStart:'09:00',monEnd:'17:00',tueStart:'09:00',tueEnd:'17:00'};
assert.throws(()=>ctx.planRoute(input),/Manual stop #1/);
assert.ok(Object.keys(propWrites).some(k=>k.startsWith('PILOT_ADDRESS_CHECKS_')));
assert.ok(!Object.keys(propWrites).some(k=>k.startsWith('PILOT_RUNS_')));
console.log('Specific failed-address labels and independent validation quota checks passed.');

// Saved-route round trip, account isolation, stale snapshots and explicit clearing.
const savedStore={},cacheStore={};
const userProperties={getProperty:k=>savedStore[k]||null,getProperties:()=>({...savedStore}),
 setProperty:(k,v)=>{savedStore[k]=v;},setProperties:o=>Object.assign(savedStore,o),deleteProperty:k=>{delete savedStore[k];}};
ctx.PropertiesService.getUserProperties=()=>userProperties;
ctx.CacheService={getUserCache:()=>({put:(k,v)=>{cacheStore[k]=v;},get:k=>cacheStore[k]||null,remove:k=>{delete cacheStore[k];}})};
ctx.Utilities.getUuid=()=>crypto.randomUUID();
ctx.Utilities.base64DecodeWebSafe=s=>Buffer.from(s,'base64url');
ctx.Utilities.newBlob=b=>({getDataAsString:()=>Buffer.from(b).toString('utf8')});
ctx.Utilities.formatDate=(d,tz,p)=>p==='yyyy-MM-dd'?'2026-12-31':d.toISOString().slice(0,16).replace('T',' ');
const current=ctx.loadPilotOrders('2027-01-11');
const complete=ctx.normalize_({routes:[{visits:[{startTime:'2027-01-11T15:15:00Z'}]}]},[current.orders[0].address],[{label:'Monday'}],current.orders);
const candidate=ctx.candidate_(complete,'2027-01-11',current.fingerprint);
assert.ok(candidate.candidateId);
assert.equal(ctx.readSavedRoute_(),null);
assert.throws(()=>ctx.savePilotRoute('00000000-0000-0000-0000-000000000000'),/expired/);
const meta=ctx.savePilotRoute(candidate.candidateId);
assert.equal(meta.count,1);
const restored=ctx.loadSavedPilotRoute();
assert.equal(restored.restored,true);
assert.equal(restored.routes[0].stops[0].orderId,'123');
assert.equal(restored.routes[0].stops[0].duos,2);
assert.ok(Object.keys(savedStore).every(k=>k.startsWith('MOODIE_SAVED_ROUTE_')));
actor='other@example.com';
assert.throws(()=>ctx.loadSavedPilotRoute(),/Private driver access/);
assert.throws(()=>ctx.clearSavedPilotRoute(),/Private driver access/);
actor='owner@example.com';
row[4]='200 Example Way';
assert.throws(()=>ctx.loadSavedPilotRoute(),/snapshot changed/);
row[4]='100 Example Way';
assert.equal(ctx.loadSavedPilotRoute().count,1);
assert.equal(ctx.clearSavedPilotRoute(),true);
assert.throws(()=>ctx.loadSavedPilotRoute(),/No saved test route/);
console.log('Saved route persistence, owner checks, stale snapshot rejection and removal passed.');

// Storage diagnostic exercises the same save endpoint with no order/route API read.
const readsBeforeProbe=reads;
const storedBeforeProbe=JSON.stringify(savedStore);
assert.equal(ctx.savePilotRoute('storage-check').storageChecked,true);
assert.equal(reads,readsBeforeProbe);
assert.equal(JSON.stringify(savedStore),storedBeforeProbe);
actor='other@example.com';
assert.throws(()=>ctx.savePilotRoute('storage-check'),/Private driver access/);
actor='owner@example.com';
// Integrated opt-in save, including fresh-snapshot rejection and no implicit save.
const unsaved=ctx.finishPilotPlan_(complete,'2027-01-11',current.fingerprint,false);
assert.ok(unsaved.candidateId);
assert.equal(ctx.readSavedRoute_(),null);
const integrated=ctx.finishPilotPlan_(complete,'2027-01-11',current.fingerprint,true);
assert.ok(integrated.savedAt);
assert.equal(ctx.loadSavedPilotRoute().count,1);
assert.equal(ctx.savePilotRoute('storage-check').storageChecked,true);
assert.equal(ctx.loadSavedPilotRoute().count,1);
ctx.clearSavedPilotRoute();
row[4]='200 Example Way';
const stale=ctx.finishPilotPlan_(complete,'2027-01-11',current.fingerprint,true);
assert.ok(stale.saveError.includes('snapshot changed'));
assert.equal(ctx.readSavedRoute_(),null);
row[4]='100 Example Way';
console.log('Storage diagnostic and automatic opt-in save checks passed.');

// Mock Drive's per-file API. No external API is called in these tests.
const sheetFetch=ctx.UrlFetchApp.fetch;
const folderId='test_private_folder_12345';
let folderShared=false,uploadFailed=false,wrongChecksum=false,uploadCount=0,folderCount=0;
const drivePhotos=[];
const fakePhoto=Buffer.from([255,216,255,224,3,42,255,217]);
const photoBase64=fakePhoto.toString('base64');
ctx.Utilities.DigestAlgorithm.MD5='md5';
ctx.Utilities.computeDigest=(algorithm,input)=>Array.from(crypto.createHash(algorithm).update(typeof input==='string'?input:Buffer.from(input)).digest());
ctx.Utilities.base64Decode=s=>Array.from(Buffer.from(s,'base64'));
ctx.Utilities.newBlob=b=>({getDataAsString:()=>Buffer.from(b).toString('utf8'),getBytes:()=>Array.from(Buffer.from(b))});
const driveReply=(data,code=200)=>({getResponseCode:()=>code,getContentText:()=>JSON.stringify(data)});
const folderMeta=()=>({id:folderId,mimeType:'application/vnd.google-apps.folder',trashed:false,ownedByMe:true,shared:folderShared});
ctx.UrlFetchApp.fetch=(url,opt)=>{
 if(url.includes('sheets.googleapis.com'))return sheetFetch(url,opt);
 assert.ok(url.startsWith('https://www.googleapis.com/'));
 assert.equal(opt.headers.Authorization,'Bearer fake-token');
 assert.equal(opt.followRedirects,false);
 if(url.startsWith('https://www.googleapis.com/drive/v3/files/'+folderId+'?'))return driveReply(folderMeta());
 if(url.includes('/drive/v3/files?fields=')&&opt.method==='post'){
  folderCount++;
  assert.equal(JSON.parse(opt.payload).name,'Moodie TEST Delivery Proof');
  return driveReply(folderMeta());
 }
 if(url.includes('/drive/v3/files?q=')){
  const q=new URL(url).searchParams.get('q');
  const match=q.match(/value='([^']+)'/);
  assert.ok(q.includes(folderId)&&match);
  return driveReply({files:drivePhotos.filter(p=>p.appProperties.moodieProofKey===match[1])});
 }
 if(url.includes('/upload/drive/v3/files?')){
  uploadCount++;
  if(uploadFailed)return driveReply({},503);
  const boundary=opt.contentType.split('boundary=')[1],body=Buffer.from(opt.payload);
  const split=Buffer.from('\r\n\r\n');
  const first=body.indexOf(split)+4,second=body.indexOf(Buffer.from('\r\n--'+boundary),first);
  const meta=JSON.parse(body.subarray(first,second).toString());
  const photoStart=body.indexOf(split,second)+4,photoEnd=body.indexOf(Buffer.from('\r\n--'+boundary),photoStart);
  const bytes=body.subarray(photoStart,photoEnd);
  assert.deepEqual(bytes,fakePhoto);
  assert.equal(meta.parents[0],folderId);
  assert.ok(meta.name.startsWith('TEST-order-123-'));
  const file={id:'test_photo_id_'+uploadCount,mimeType:'image/jpeg',trashed:false,ownedByMe:true,shared:false,parents:[folderId],size:String(bytes.length),md5Checksum:wrongChecksum?'bad':crypto.createHash('md5').update(bytes).digest('hex'),appProperties:meta.appProperties};
  if(!wrongChecksum)drivePhotos.push(file);
  return driveReply(file);
 }
 throw new Error('Unexpected Drive URL');
};
actor='other@example.com';
assert.throws(()=>ctx.checkPilotProofStorage(),/Private driver access/);
actor='owner@example.com';
assert.equal(ctx.checkPilotProofStorage().private,true);
assert.equal(ctx.checkPilotProofStorage().folderId,folderId);
assert.equal(folderCount,1);
folderShared=true;
assert.throws(()=>ctx.checkPilotProofStorage(),/not verified private/);
folderShared=false;
assert.throws(()=>ctx.photoBytes_('not an image'),/valid delivery JPEG/);
assert.throws(()=>ctx.photoBytes_(Buffer.from('not jpeg').toString('base64')),/Invalid JPEG/);
// Load a route saved before delivery tracking was added; no recalc or migration required.
ctx.writeSavedRoute_({mode:'TEST ONLY',monday:'2027-01-11',fingerprint:current.fingerprint,calculatedAt:'2026-12-31T06:00:00Z',savedAt:'2026-12-31T06:01:00Z',plan:complete});
let view=ctx.loadSavedPilotRoute();
assert.equal(view.deliveryProgress['123'].status,'pending');
assert.equal(view.deliveryProgress['123'].revision,0);
const stableRouteVersion=view.routeVersion;
const action=(type,revision,orderId='123',routeVersion=stableRouteVersion,photo=photoBase64)=>ctx.updatePilotDelivery({routeVersion,orderId,expectedRevision:revision,action:type,photoBase64:photo});
const quotaBefore=JSON.stringify(propWrites);
actor='other@example.com';
assert.throws(()=>action('start',0),/Private driver access/);
actor='owner@example.com';
assert.throws(()=>action('deliver',0,'456'),/Order not found/);
assert.throws(()=>action('start',0,'123','old-route'),/replaced/);
view=action('start',0);
assert.equal(view.deliveryProgress['123'].status,'out_for_delivery');
assert.ok(view.deliveryProgress['123'].updatedAt);
assert.equal(ctx.loadSavedPilotRoute().deliveryProgress['123'].revision,1);
assert.throws(()=>action('deliver',0),/another device/);
view=action('issue',1);
assert.equal(view.deliveryProgress['123'].status,'issue');
view=action('start',2);
assert.equal(view.deliveryProgress['123'].status,'out_for_delivery');
assert.throws(()=>action('deliver',3,'123',stableRouteVersion,null),/JPEG photo/);
folderShared=true;
assert.throws(()=>action('deliver',3),/not verified private/);
folderShared=false;
uploadFailed=true;
assert.throws(()=>action('deliver',3),/HTTP 503/);
uploadFailed=false;
wrongChecksum=true;
assert.throws(()=>action('deliver',3),/could not be verified/);
wrongChecksum=false;
assert.equal(ctx.loadSavedPilotRoute().deliveryProgress['123'].status,'out_for_delivery');
const recordForRetry=ctx.readSavedRoute_();
const proof1=ctx.saveProof_(recordForRetry,'123',3,photoBase64);
const uploadsBeforeRetry=uploadCount;
const proof2=ctx.saveProof_(recordForRetry,'123',3,photoBase64);
assert.equal(proof1.fileId,proof2.fileId);
assert.equal(uploadCount,uploadsBeforeRetry);
view=action('deliver',3);
assert.equal(view.deliveryProgress['123'].proof.fileId,proof1.fileId);
assert.equal(uploadCount,uploadsBeforeRetry);
assert.equal(view.deliveryProgress['123'].status,'delivered');
assert.equal(ctx.loadSavedPilotRoute().deliveryProgress['123'].updatedAt,view.deliveryProgress['123'].updatedAt);
assert.throws(()=>action('start',4),/not available/);
row[4]='200 Example Way';
assert.throws(()=>action('reset',4),/snapshot changed/);
const changedSnapshot=ctx.loadPilotOrders('2027-01-11');
const changedPlan=ctx.normalize_({routes:[{visits:[{}]}]},[changedSnapshot.orders[0].address],[{label:'Monday'}],changedSnapshot.orders);
assert.ok(ctx.finishPilotPlan_(changedPlan,'2027-01-11',changedSnapshot.fingerprint,true).saveError.includes('previous test route'));
row[4]='100 Example Way';
const same=ctx.finishPilotPlan_(complete,'2027-01-11',current.fingerprint,true);
assert.equal(same.deliveryProgress['123'].status,'delivered');
assert.notEqual(same.routeVersion,stableRouteVersion);
assert.throws(()=>action('reset',4),/replaced/);
view=action('reset',4,'123',same.routeVersion);
assert.equal(view.deliveryProgress['123'].status,'pending');
assert.equal(view.deliveryProgress['123'].revision,5);
assert.equal(view.deliveryProgress['123'].proof,undefined);
assert.equal(drivePhotos.length,1);
assert.equal(JSON.stringify(propWrites),quotaBefore);
ctx.clearSavedPilotRoute();
assert.throws(()=>ctx.loadSavedPilotRoute(),/No saved test route/);
console.log('Delivery status, cross-device revisions, private Drive checks, upload failures, proof checksum, identical retry, and no optimization quota use passed.');

// Notifications use only the configured owner. Customer addresses are never inputs.
const priorDriveFetch=ctx.UrlFetchApp.fetch;
ctx.UrlFetchApp.fetch=(url,opt)=>{
 const file=drivePhotos.find(f=>url.startsWith('https://www.googleapis.com/drive/v3/files/'+f.id+'?'));
 if(file){
  if(url.endsWith('?alt=media'))return {getResponseCode:()=>200,getContent:()=>Array.from(fakePhoto)};
  return driveReply(file);
 }
 return priorDriveFetch(url,opt);
};
ctx.Utilities.newBlob=(b,type,name)=>({getDataAsString:()=>Buffer.from(b).toString('utf8'),getBytes:()=>Array.from(Buffer.from(b)),getName:()=>name,getContentType:()=>type});
const sentMessages=[];let mailQuota=10,mailThrows=false;
ctx.MailApp={getRemainingDailyQuota:()=>mailQuota,sendEmail:message=>{if(mailThrows)throw new Error('simulation');sentMessages.push(message);}};
const notificationRecord={mode:'TEST ONLY',monday:'2027-01-11',fingerprint:current.fingerprint,calculatedAt:'2026-12-31T06:00:00Z',savedAt:'2026-12-31T06:01:00Z',plan:complete,deliveryProgress:{'123':{status:'delivered',updatedAt:'2026-12-31T07:00:00Z',revision:4,proof:proof1}}};
ctx.writeSavedRoute_(notificationRecord);
const notificationRoute=ctx.loadSavedPilotRoute();
assert.equal(notificationRoute.notificationTemplates.length,3);
const sendInput={routeVersion:notificationRoute.routeVersion,orderId:'123',event:'on_way',confirm:true,attachProof:false,to:'customer@example.com'};
actor='intruder@example.com';
assert.throws(()=>ctx.sendPilotNotification(sendInput),/Private driver access/);
actor='owner@example.com';
assert.throws(()=>ctx.sendPilotNotification({...sendInput,confirm:false}),/confirmation/);
assert.throws(()=>ctx.sendPilotNotification({...sendInput,orderId:'444'}),/not in the saved route/);
assert.throws(()=>ctx.sendPilotNotification({...sendInput,routeVersion:'old'}),/current saved test route/);
assert.throws(()=>ctx.sendPilotNotification({...sendInput,event:'bad'}),/valid test order/);
assert.throws(()=>ctx.sendPilotNotification({...sendInput,attachProof:true}),/only be attached/);
row[4]='200 Example Way';
assert.throws(()=>ctx.sendPilotNotification(sendInput),/snapshot changed/);
row[4]='100 Example Way';
mailQuota=0;
assert.throws(()=>ctx.sendPilotNotification(sendInput),/Daily test email limit/);
mailQuota=10;
assert.equal(sentMessages.length,0);
assert.equal(ctx.sendPilotNotification(sendInput).sent,true);
assert.equal(sentMessages[0].to,'owner@example.com');
assert.equal(sentMessages[0].subject,'[TEST] Your Moodies are on the way.');
assert.ok(sentMessages[0].body.includes('TEST ONLY'));
assert.ok(!sentMessages[0].body.includes(current.orders[0].address));
assert.ok(sentMessages[0].htmlBody.includes('Every Mood Has Layers.'));
assert.throws(()=>ctx.sendPilotNotification(sendInput),/already attempted/);
assert.equal(ctx.sendPilotNotification({...sendInput,event:'approaching'}).sent,true);
assert.equal(ctx.sendPilotNotification({...sendInput,event:'delivered',attachProof:true}).attached,true);
assert.equal(sentMessages.length,3);
assert.equal(sentMessages[2].attachments[0].getName(),'TEST-order-123-proof.jpg');
assert.equal(sentMessages[2].attachments[0].getContentType(),'image/jpeg');
assert.deepEqual(Buffer.from(sentMessages[2].attachments[0].getBytes()),fakePhoto);
assert.equal(JSON.stringify(propWrites),quotaBefore);
// Simulate a new day and a provider error. Ambiguous attempts cannot auto-resend.
savedStore.MOODIE_TEST_MAIL_DAILY=JSON.stringify({day:'2026-12-30',attempts:{}});
mailThrows=true;
assert.throws(()=>ctx.sendPilotNotification(sendInput),/send was not confirmed/);
mailThrows=false;
assert.throws(()=>ctx.sendPilotNotification(sendInput),/already attempted/);
assert.equal(sentMessages.length,3);
savedStore.MOODIE_TEST_MAIL_DAILY=JSON.stringify({day:'2026-12-31',attempts:{a:{},b:{},c:{},d:{},e:{},f:{}}});
assert.throws(()=>ctx.sendPilotNotification({...sendInput,event:'approaching'}),/Daily test email limit/);
ctx.clearSavedPilotRoute();
console.log('Owner-only email, three templates, private proof attachment, quota, duplicate protection and explicit confirmation tests passed.');

// Automatic notifications start disabled; existing manual email tests still count
// against the same daily quota. The simulated route uses one stop.
savedStore.MOODIE_TEST_MAIL_DAILY=JSON.stringify({day:'2026-12-31',attempts:{manual1:{},manual2:{},manual3:{}}});
ctx.writeSavedRoute_({mode:'TEST ONLY',monday:'2027-01-11',fingerprint:current.fingerprint,calculatedAt:'2026-12-31T06:00:00Z',savedAt:'2026-12-31T06:01:00Z',plan:complete});
let automated=ctx.loadSavedPilotRoute();
const version=automated.routeVersion;
const dayInput={routeVersion:version,day:'Monday',confirm:true};
const config={routeVersion:version,enabled:true,confirm:true};
const step=(action,expectedRevision,photo=null)=>ctx.updatePilotDelivery({routeVersion:version,orderId:'123',action,expectedRevision,photoBase64:photo});
const beforeAuto=sentMessages.length;
assert.equal(automated.automation.active,false);
assert.throws(()=>ctx.startPilotDeliveryDay(dayInput),/Enable test/);
actor='intruder@example.com';assert.throws(()=>ctx.configurePilotAutomation(config),/Private driver access/);actor='owner@example.com';
assert.throws(()=>ctx.configurePilotAutomation({...config,confirm:false}),/confirmation/);
automated=ctx.configurePilotAutomation(config);
assert.equal(automated.automation.active,true);
assert.equal(sentMessages.length,beforeAuto);
assert.throws(()=>step('start',0),/Start this test delivery day/);
row[4]='200 Example Way';assert.throws(()=>ctx.startPilotDeliveryDay(dayInput),/snapshot changed/);row[4]='100 Example Way';
automated=ctx.startPilotDeliveryDay(dayInput);
assert.equal(automated.automation.receipts['123:on_way'].status,'sent');
assert.equal(sentMessages.length,beforeAuto+1);
assert.throws(()=>ctx.startPilotDeliveryDay(dayInput),/already started/);
assert.throws(()=>step('deliver',0,photoBase64),/Head to this stop/);
automated=step('start',0);
assert.equal(automated.deliveryProgress['123'].status,'out_for_delivery');
assert.equal(automated.automation.receipts['123:approaching'].status,'sent');
assert.throws(()=>step('reset',1),/Disable test/);
assert.throws(()=>step('deliver',1),/JPEG photo/);
assert.equal(sentMessages.length,beforeAuto+2);
automated=step('deliver',1,photoBase64);
assert.equal(automated.deliveryProgress['123'].status,'delivered');
assert.equal(automated.automation.receipts['123:delivered'].status,'sent');
assert.equal(sentMessages.length,beforeAuto+3);
assert.equal(sentMessages[beforeAuto].to,'owner@example.com');
assert.equal(sentMessages[beforeAuto+2].attachments[0].getName(),'TEST-order-123-proof.jpg');
assert.equal(Object.keys(JSON.parse(savedStore.MOODIE_TEST_MAIL_DAILY).attempts).length,6);
assert.equal(JSON.stringify(propWrites),quotaBefore);
assert.throws(()=>step('deliver',1,photoBase64),/another device/);
automated=ctx.configurePilotAutomation({...config,enabled:false});
assert.equal(automated.automation.active,false);
automated=step('reset',2);
assert.equal(automated.deliveryProgress['123'].status,'pending');
assert.equal(automated.automation.receipts['123:delivered'].status,'sent');
assert.equal(sentMessages.length,beforeAuto+3);
// Separate-day provider failure never automatically retries or rolls back delivery state.
ctx.clearSavedPilotRoute();
savedStore.MOODIE_TEST_MAIL_DAILY=JSON.stringify({day:'2026-12-30',attempts:{}});
ctx.writeSavedRoute_({mode:'TEST ONLY',monday:'2027-01-11',fingerprint:current.fingerprint,calculatedAt:'2026-12-31T06:00:00Z',savedAt:'2026-12-31T06:02:00Z',plan:complete});
const next=ctx.loadSavedPilotRoute();
ctx.configurePilotAutomation({...config,routeVersion:next.routeVersion});
mailThrows=true;
let nextView=ctx.startPilotDeliveryDay({...dayInput,routeVersion:next.routeVersion});
assert.equal(nextView.automation.receipts['123:on_way'].status,'not_confirmed');
nextView=ctx.updatePilotDelivery({routeVersion:next.routeVersion,orderId:'123',action:'start',expectedRevision:0});
assert.equal(nextView.deliveryProgress['123'].status,'out_for_delivery');
assert.equal(nextView.automation.receipts['123:approaching'].status,'not_confirmed');
nextView=ctx.updatePilotDelivery({routeVersion:next.routeVersion,orderId:'123',action:'deliver',expectedRevision:1,photoBase64});
assert.equal(nextView.deliveryProgress['123'].status,'delivered');
assert.ok(nextView.deliveryProgress['123'].proof);
assert.equal(nextView.automation.receipts['123:delivered'].status,'not_confirmed');
mailThrows=false;
assert.equal(sentMessages.length,beforeAuto+3);
assert.equal(JSON.stringify(propWrites),quotaBefore);
ctx.clearSavedPilotRoute();
console.log('Automatic trigger opt-in, day start, next-stop alert, photo confirmation, shared quota, stale route checks and send-failure independence passed.');

// Receipt return path: owner-only private sheet, no WooCommerce mutation or PII.
const receiptId='mock_receipts_sheet_id_123';
const existingFetch=ctx.UrlFetchApp.fetch;
let receiptRows=[],receiptShared=false,receiptWrites=0;
ctx.UrlFetchApp.fetch=(url,opt)=>{
 if(url==='https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId'){
  assert.equal(opt.method,'post');
  const body=JSON.parse(opt.payload);
  assert.equal(body.properties.title,'Moodie TEST Fulfillment Receipts');
  assert.equal(body.sheets[0].properties.gridProperties.columnCount,10);
  return driveReply({spreadsheetId:receiptId});
 }
 if(url.startsWith('https://www.googleapis.com/drive/v3/files/'+receiptId+'?')){
  return driveReply({id:receiptId,mimeType:'application/vnd.google-apps.spreadsheet',ownedByMe:true,trashed:false,shared:receiptShared,permissions:receiptShared?[{type:'anyone',role:'reader'}]:[{type:'user',role:'owner'}]});
 }
 if(url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/'+receiptId+'?fields='))return driveReply({spreadsheetId:receiptId,sheets:[{properties:{title:'Test Receipts',gridProperties:{rowCount:101,columnCount:10}}}]});
 if(url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/'+receiptId+'/values/')){
  if(opt.method==='put'){
   assert.ok(url.endsWith('valueInputOption=RAW'));
   const rows=JSON.parse(opt.payload).values;
   assert.equal(rows.length,101);
   receiptRows=rows.filter(r=>r.some(v=>v!==''));
   receiptWrites++;
   return driveReply({});
  }
  return driveReply({values:receiptRows});
 }
 return existingFetch(url,opt);
};
ctx.writeSavedRoute_(notificationRecord);
const receiptView=ctx.loadSavedPilotRoute(),receiptInput={routeVersion:receiptView.routeVersion,confirm:true};
actor='intruder@example.com';assert.throws(()=>ctx.publishPilotFulfillment(receiptInput),/Private driver access/);actor='owner@example.com';
assert.throws(()=>ctx.publishPilotFulfillment({...receiptInput,confirm:false}),/confirmation/);
row[4]='200 Example Way';assert.throws(()=>ctx.publishPilotFulfillment(receiptInput),/snapshot changed/);row[4]='100 Example Way';
assert.equal(receiptWrites,0);
const published=ctx.publishPilotFulfillment(receiptInput);
assert.equal(published.count,1);
assert.equal(published.spreadsheetId,receiptId);
assert.equal(receiptRows[1][0],'TEST ONLY');
assert.equal(receiptRows[1][2],'123');
assert.equal(receiptRows[1][4],'delivered');
assert.equal(receiptRows[1][6],'verified');
assert.equal(receiptRows[1][7].length,43);
assert.ok(!JSON.stringify(receiptRows).includes(current.orders[0].address));
assert.ok(!JSON.stringify(receiptRows).includes(proof1.fileId));
receiptShared=true;assert.throws(()=>ctx.publishPilotFulfillment(receiptInput),/unexpected sharing/);receiptShared=false;
assert.equal(receiptWrites,1);
const stableReceipt=receiptRows[1][8];
ctx.publishPilotFulfillment(receiptInput);
assert.equal(receiptRows[1][8],stableReceipt);
receiptRows[1][1]='2027-01-12';
assert.throws(()=>ctx.publishPilotFulfillment(receiptInput),/different cycle/);
assert.equal(receiptWrites,2);
assert.equal(JSON.stringify(propWrites),quotaBefore);
console.log('Private receipt publication, readback, no PII, stable receipt, sharing and cycle gates passed.');

// A completed route can be read after Woo removes it from the active snapshot.
// Every prior mutation endpoint still requires the unchanged active snapshot.
receiptRows[1][1]='2027-01-05';
const priorHistoryFetch=ctx.UrlFetchApp.fetch;
let historySnapshot=[header],historyStatus=200,historyGets=0;
ctx.UrlFetchApp.fetch=(url,opt)=>{
 if(decodeURIComponent(url).includes("'Pilot Orders 2027-01-05'!A1:J101")){
  assert.equal(opt.method,'get');historyGets++;
  return {getResponseCode:()=>historyStatus,getContentText:()=>JSON.stringify({values:historySnapshot})};
 }
 return priorHistoryFetch(url,opt);
};
const beforeHistoryStore=JSON.stringify(savedStore),beforeHistoryMails=sentMessages.length;
const historical=ctx.loadSavedPilotRoute();
assert.equal(historical.historyOnly,true);
assert.equal(historical.receiptsVerified,true);
assert.equal(historical.deliveryProgress['123'].status,'delivered');
assert.equal(historical.deliveryProgress['123'].proof.fileId,proof1.fileId);
assert.equal(historical.automation.active,false);
assert.equal(JSON.stringify(savedStore),beforeHistoryStore);
assert.equal(receiptWrites,2);
assert.equal(sentMessages.length,beforeHistoryMails);
assert.equal(JSON.stringify(propWrites),quotaBefore);
assert.throws(()=>ctx.loadPilotOrders('2027-01-11'),/No test orders/);
assert.throws(()=>ctx.updatePilotDelivery({routeVersion:historical.routeVersion,orderId:'123',action:'reset',expectedRevision:4}),/No test orders/);
assert.throws(()=>ctx.configurePilotAutomation({routeVersion:historical.routeVersion,enabled:true,confirm:true}),/No test orders/);
assert.throws(()=>ctx.startPilotDeliveryDay({routeVersion:historical.routeVersion,day:'Monday',confirm:true}),/No test orders/);
assert.throws(()=>ctx.sendPilotNotification({...sendInput,routeVersion:historical.routeVersion}),/No test orders/);
assert.throws(()=>ctx.publishPilotFulfillment({routeVersion:historical.routeVersion,confirm:true}),/No test orders/);
actor='intruder@example.com';assert.throws(()=>ctx.loadSavedPilotRoute(),/Private driver access/);actor='owner@example.com';
receiptRows[1][8]='bad-receipt';
assert.throws(()=>ctx.loadSavedPilotRoute(),/could not be matched/);
receiptRows[1][8]=stableReceipt;
receiptShared=true;assert.throws(()=>ctx.loadSavedPilotRoute(),/unexpected sharing/);receiptShared=false;
historyStatus=503;assert.throws(()=>ctx.loadSavedPilotRoute(),/HTTP 503/);historyStatus=200;
const originalRecord=ctx.readSavedRoute_();
ctx.writeSavedRoute_({...originalRecord,deliveryProgress:{}});
assert.throws(()=>ctx.loadSavedPilotRoute(),/No test orders/);
ctx.writeSavedRoute_(originalRecord);
historySnapshot=[header, row];
assert.equal(ctx.loadSavedPilotRoute().historyOnly,undefined);
historySnapshot=[header];
ctx.Utilities.formatDate=(d,tz,p)=>p==='yyyy-MM-dd'?'2027-01-14':d.toISOString().slice(0,16).replace('T',' ');
assert.equal(ctx.loadSavedPilotRoute().historyOnly,true);
assert.throws(()=>ctx.publishPilotFulfillment({routeVersion:historical.routeVersion,confirm:true}),/window has ended/);
assert.equal(receiptWrites,2);
assert.equal(sentMessages.length,beforeHistoryMails);
assert.equal(JSON.stringify(propWrites),quotaBefore);
const driver=fs.readFileSync(__dirname+'/Driver.html','utf8');
new vm.Script(driver.match(/<script>([\s\S]*?)<\/script>/)[1]);
console.log('Completed history, receipt mismatch, private sharing, owner checks, read-only mutation gates, expired history and client syntax passed.');

// Independent private archive persists even when active route and receipt sheet
// are removed. Mock Drive multipart writes, metadata queries and media readback.
const archiveFetch=ctx.UrlFetchApp.fetch,archiveFolderId='mock_history_folder_id_123';
let archiveFolderCreated=0,archiveUploads=0,archiveShared=false,archiveFolderShared=false,archiveBytesCorrupted=false;
const archiveFiles=[];
const archiveFolderMeta=()=>({id:archiveFolderId,mimeType:'application/vnd.google-apps.folder',ownedByMe:true,shared:archiveFolderShared,trashed:false,appProperties:{moodieKind:'moodie-test-history-v1-folder'}});
ctx.UrlFetchApp.fetch=(url,opt)=>{
 if(url.startsWith('https://www.googleapis.com/drive/v3/files?fields=')&&opt.method==='post'){
  const meta=JSON.parse(opt.payload);
  assert.equal(meta.name,'Moodie TEST Delivery History');assert.equal(meta.appProperties.moodieKind,'moodie-test-history-v1-folder');
  archiveFolderCreated++;return driveReply(archiveFolderMeta());
 }
 if(url.startsWith('https://www.googleapis.com/drive/v3/files/'+archiveFolderId+'?'))return driveReply(archiveFolderMeta());
 if(url.startsWith('https://www.googleapis.com/drive/v3/files?q=')&&decodeURIComponent(url).includes(archiveFolderId)){
  const q=decodeURIComponent(url);
  const conditions=Array.from(q.matchAll(/key='([^']+)' and value='([^']+)'/g)).map(m=>[m[1],m[2]]);
  return driveReply({files:archiveFiles.filter(f=>conditions.every(([k,v])=>f.meta.appProperties[k]===v)).map(f=>({...f.meta,shared:archiveShared}))});
 }
 if(url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart')){
  const boundary=opt.contentType.split('boundary=')[1],raw=Buffer.from(opt.payload).toString('utf8');
  const parts=raw.split('--'+boundary);
  const meta=JSON.parse(parts[1].split('\r\n\r\n')[1].trim());
  const body=Buffer.from(parts[2].split('\r\n\r\n')[1].replace(/\r\n$/,''));
  assert.equal(meta.mimeType,'application/json');assert.deepEqual(meta.parents,[archiveFolderId]);
  assert.equal(meta.appProperties.order_123,'1');assert.equal(meta.appProperties.monday,'2027-01-11');
  const file={id:'mock_history_file_'+(++archiveUploads),name:meta.name,mimeType:'application/json',ownedByMe:true,shared:false,trashed:false,parents:[archiveFolderId],size:String(body.length),md5Checksum:crypto.createHash('md5').update(body).digest('hex'),appProperties:meta.appProperties,createdTime:new Date().toISOString()};
  archiveFiles.push({meta:file,body});return driveReply(file);
 }
 const hit=archiveFiles.find(f=>url.startsWith('https://www.googleapis.com/drive/v3/files/'+f.meta.id+'?'));
 if(hit){
  if(url.endsWith('?alt=media'))return {getResponseCode:()=>200,getContent:()=>Array.from(archiveBytesCorrupted?Buffer.from('corrupted'):hit.body)};
  return driveReply({...hit.meta,shared:archiveShared});
 }
 return archiveFetch(url,opt);
};
assert.equal(ctx.searchPilotHistory({}).records.length,0);
assert.equal(archiveFolderCreated,0);
const recordToArchive=ctx.readSavedRoute_();
recordToArchive.automation={enabled:true,expiresAt:new Date(Date.now()+60000).toISOString(),days:{},receipts:{'123:delivered':{status:'sent',at:new Date().toISOString()}}};
ctx.writeSavedRoute_(recordToArchive);
const archiveInput={routeVersion:ctx.loadSavedPilotRoute().routeVersion,confirm:true};
const beforeArchiveIndex=savedStore.MOODIE_SAVED_ROUTE_INDEX;
actor='intruder@example.com';assert.throws(()=>ctx.archivePilotHistory(archiveInput),/Private driver access/);assert.throws(()=>ctx.searchPilotHistory({}),/Private driver access/);actor='owner@example.com';
assert.throws(()=>ctx.archivePilotHistory({...archiveInput,confirm:false}),/confirmation/);
const archived=ctx.archivePilotHistory(archiveInput);
assert.ok(archived.archived&&archived.historyOnly&&archived.receiptsVerified);
assert.equal(archived.automation.active,false);
assert.equal(archived.automation.receipts['123:delivered'].status,'sent');
assert.equal(archived.deliveryProgress['123'].proof.fileId,proof1.fileId);
assert.equal(archiveFolderCreated,1);assert.equal(archiveUploads,1);
assert.equal(savedStore.MOODIE_SAVED_ROUTE_INDEX,beforeArchiveIndex);
assert.equal(ctx.archivePilotHistory(archiveInput).archiveId,archived.archiveId);
assert.equal(archiveUploads,1);
assert.equal(ctx.searchPilotHistory({orderId:'123'}).records[0].archiveId,archived.archiveId);
assert.equal(ctx.searchPilotHistory({monday:'2027-01-11',orderId:'123'}).records.length,1);
assert.equal(ctx.searchPilotHistory({orderId:'999'}).records.length,0);
assert.equal(ctx.searchPilotHistory({monday:'2027-01-18'}).records.length,0);
assert.throws(()=>ctx.searchPilotHistory({orderId:"123'"}),/valid order/);
assert.throws(()=>ctx.searchPilotHistory({monday:'2027-01-12'}),/Monday/);
archiveShared=true;assert.throws(()=>ctx.loadPilotArchive(archived.archiveId),/not verified private/);archiveShared=false;
archiveFolderShared=true;assert.throws(()=>ctx.searchPilotHistory({}),/not verified private/);archiveFolderShared=false;
archiveBytesCorrupted=true;assert.throws(()=>ctx.loadPilotArchive(archived.archiveId),/checksum mismatch/);archiveBytesCorrupted=false;
actor='intruder@example.com';assert.throws(()=>ctx.loadPilotArchive(archived.archiveId),/Private driver access/);actor='owner@example.com';
ctx.clearSavedPilotRoute();receiptRows=[];
assert.equal(ctx.readSavedRoute_(),null);
const recovered=ctx.loadPilotArchive(archived.archiveId);
assert.equal(recovered.deliveryProgress['123'].status,'delivered');
assert.equal(recovered.deliveryProgress['123'].proof.fileId,proof1.fileId);
assert.equal(recovered.archived,true);
assert.throws(()=>ctx.updatePilotDelivery({routeVersion:recovered.routeVersion,orderId:'123',action:'reset',expectedRevision:4}),/replaced/);
assert.equal(receiptWrites,2);assert.equal(sentMessages.length,beforeHistoryMails);assert.equal(JSON.stringify(propWrites),quotaBefore);
console.log('Separate private archive, readback, exact search, idempotent save, proof, sharing, corruption and independence from active route and receipts passed.');
