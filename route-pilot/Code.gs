// Owner-only route planning pilot. No public JSON endpoints or live orders.
const TZ = 'America/Chicago';
function requireOwner_() {
  const owner = (PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL') || '').trim().toLowerCase();
  const active = (Session.getActiveUser().getEmail() || '').toLowerCase();
  if (!owner || !active || active !== owner) throw new Error('Private driver access required. Configure OWNER_EMAIL and deploy only to yourself.');
}
function doGet() {
  requireOwner_();
  return HtmlService.createHtmlOutputFromFile('Driver').setTitle('Moodie Route Planner');
}
function coordinate_(address,label) {
  label=label||'Address';
  let r;
  try {r=Maps.newGeocoder().setRegion('us').geocode(address);}
  catch(e){throw new Error(label+': Google address validation is temporarily unavailable.');}
  if(!r||r.status!=='OK'||!Array.isArray(r.results)||!r.results.length) {
    throw new Error(label+': no confirmed address match. Check street number, city and ZIP.');
  }
  if(r.results.length!==1||r.results[0].partial_match) {
    throw new Error(label+': ambiguous or partial address match. Check street number, city and ZIP.');
  }
  const x=r.results[0],p=x.geometry&&x.geometry.location;
  if(!p||!Number.isFinite(p.lat)||!Number.isFinite(p.lng)||
    !['ROOFTOP','RANGE_INTERPOLATED'].includes(x.geometry.location_type)) {
    const type=x.geometry&&x.geometry.location_type;
    const reason=type==='GEOMETRIC_CENTER'?'Google returned a center point':type==='APPROXIMATE'?'Google returned an approximate location':'Google did not confirm a street-level location';
    throw new Error(label+': '+reason+'. Verify the complete street address.');
  }
  return {latitude:p.lat,longitude:p.lng};
}
function validateLocations_(origin,destination,addresses,orders) {
  const errors=[];
  function check(address,label) {
    try{return coordinate_(address,label);}
    catch(e){errors.push(e.message);return null;}
  }
  const from=check(origin,'Departure address');
  const to=destination===origin?from:check(destination,'Return address');
  const stops=addresses.map((address,i)=>check(orders?orders[i].navigationAddress:address,orders?'Order #'+orders[i].orderId:'Manual stop #'+(i+1)));
  if(errors.length)throw new Error('Address validation failed. No route optimization attempt used.\n'+errors.join('\n'));
  return {from:from,to:to,stops:stops};
}
function datePlus_(date,n) {
  const d = new Date(date+'T00:00:00Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,10)!==date) throw new Error('Enter a valid Monday date.');
  d.setUTCDate(d.getUTCDate()+n);
  return d.toISOString().slice(0,10);
}
// The delivery Monday is six calendar days after the cutoff Tuesday.
const PILOT_HEADERS=['Mode','Cutoff Tuesday','Order ID','DUOs','Street Address','Address 2','City','State','ZIP Code','Country'];
function cutoffForMonday_(monday) {
  datePlus_(monday,0);
  if(new Date(monday+'T00:00:00Z').getUTCDay()!==1) throw new Error('Select a Monday.');
  return datePlus_(monday,-6);
}
function inactiveRouteError_(message) {
  const error=new Error(message);error.inactiveTestRoute=true;return error;
}
function parsePilotRows_(values,cycle) {
  if(!Array.isArray(values)||!Array.isArray(values[0])||JSON.stringify(values[0])!==JSON.stringify(PILOT_HEADERS)) {
    throw new Error('Unexpected test snapshot headers. Re-export from Moodie Order Sync.');
  }
  const orders=[],ids=new Set();
  for(const row of values.slice(1)) {
    if(!Array.isArray(row)) throw new Error('Invalid test snapshot row.');
    if(row.every(v=>v===''||v==null))continue;
    if(row.length!==10||row[0]!=='TEST ONLY'||row[1]!==cycle)throw new Error('Non-test or wrong-cycle row found. Import blocked.');
    const id=String(row[2]),qty=Number(row[3]);
    if(!/^[1-9][0-9]{0,9}$/.test(id)||ids.has(id)||typeof row[3]!=='number'||!Number.isSafeInteger(qty)||qty<1)throw new Error('Invalid or duplicate order ID or quantity. Import blocked.');
    const [street,unit,city,state,zip,country]=row.slice(4).map(v=>String(v==null?'':v).trim());
    if(!street||!city||!/^[A-Z]{2}$/.test(state)||!/^\d{5}(?:-\d{4})?$/.test(zip)||country!=='US'||[street,unit,city].some(v=>/[\r\n]/.test(v)))throw new Error('A test order has an incomplete US delivery address.');
    const navigationAddress=[street,city,state+' '+zip,country].join(', ');
    const address=[street,unit,city,state+' '+zip,country].filter(Boolean).join(', ');
    if(address.length>300)throw new Error('A test delivery address is too long.');
    ids.add(id);orders.push({orderId:id,duos:qty,address:address,navigationAddress:navigationAddress});
  }
  if(!orders.length)throw inactiveRouteError_('No test orders in this cycle. Export test orders from WooCommerce first.');
  if(orders.length>36)throw new Error('Pilot supports at most 36 stops. Reduce the test snapshot.');
  return orders;
}
function fingerprint_(orders) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,JSON.stringify(orders),Utilities.Charset.UTF_8));
}
function pilotSnapshot_(monday) {
  const cycle=cutoffForMonday_(monday);
  const id=(PropertiesService.getScriptProperties().getProperty('DELIVERY_SPREADSHEET_ID')||'').trim();
  if(!/^[A-Za-z0-9_-]{15,150}$/.test(id))throw new Error('Set DELIVERY_SPREADSHEET_ID in Script Properties.');
  const range=encodeURIComponent("'Pilot Orders "+cycle+"'!A1:J101");
  const r=UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values/'+range+'?valueRenderOption=UNFORMATTED_VALUE',{
    method:'get',headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},muteHttpExceptions:true,followRedirects:false
  });
  const status=r.getResponseCode();
  if(status===400||status===404)throw new Error('Test snapshot not found for cutoff '+cycle+'. Export selected test orders in WooCommerce first.');
  if(status!==200)throw new Error('Google Sheets read failed (HTTP '+status+'). Check authorization, spreadsheet access and Sheets API.');
  const orders=parsePilotRows_(JSON.parse(r.getContentText()).values,cycle);
  return {cycle:cycle,monday:monday,orders:orders,duos:orders.reduce((n,o)=>n+o.duos,0),fingerprint:fingerprint_(orders)};
}
function loadPilotOrders(monday) {
  requireOwner_();
  return pilotSnapshot_(String(monday||''));
}
function time_(date,t) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error('Enter valid delivery hours.');
  const d=Utilities.parseDate(date+' '+t,TZ,'yyyy-MM-dd HH:mm');
  if (Utilities.formatDate(d,TZ,'yyyy-MM-dd HH:mm')!==date+' '+t) throw new Error('Invalid local time.');
  return d.toISOString();
}
function shift_(date,start,end,origin,destination,label) {
  const a=time_(date,start),b=time_(date,end);
  if (a>=b) throw new Error('End time must be after start time.');
  return {label:label,startLocation:origin,endLocation:destination,startTimeWindows:[{startTime:a,endTime:b}],endTimeWindows:[{startTime:a,endTime:b}],costPerHour:18,costPerKilometer:0.35};
}
function optimize_(project,shipments,vehicles) {
  const start=vehicles[0].startTimeWindows[0].startTime;
  const end=vehicles[vehicles.length-1].endTimeWindows[0].endTime;
  const request={timeout:'25s',considerRoadTraffic:true,model:{globalStartTime:start,globalEndTime:end,shipments:shipments,vehicles:vehicles}};
  const r=UrlFetchApp.fetch('https://routeoptimization.googleapis.com/v1/projects/'+encodeURIComponent(project)+':optimizeTours',{
    method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},payload:JSON.stringify(request),muteHttpExceptions:true
  });
  if (r.getResponseCode()!==200) throw new Error('Google routing returned HTTP '+r.getResponseCode()+'. Check Cloud API, billing, permissions and project configuration. No route was saved.');
  return JSON.parse(r.getContentText());
}
function normalize_(response,addresses,vehicles,orders) {
  const seen=new Set(),routes=[];
  for (const r of response.routes || []) {
    const v=Number(r.vehicleIndex || 0);
    if (!Number.isInteger(v) || !vehicles[v]) throw new Error('Routing response contained an unknown shift.');
    const stops=[];
    for(const visit of r.visits || []) {
      const i=Number(visit.shipmentIndex || 0);
      if(!Number.isInteger(i)||i<0||i>=addresses.length||seen.has(i)||visit.isPickup) throw new Error('Routing response could not be verified.');
      seen.add(i); stops.push(Object.assign({address:addresses[i],eta:visit.startTime||null},orders?orders[i]:{}));
    }
    if(stops.length) routes.push({day:vehicles[v].label,stops:stops,meters:r.metrics && r.metrics.travelDistanceMeters || 0,duration:r.metrics && r.metrics.totalDuration || null});
  }
  return {routes:routes,unassigned:addresses.map((a,i)=>orders?orders[i]:a).filter((a,i)=>!seen.has(i)),count:addresses.length};
}
// One explicitly saved test route, scoped to the signed-in owner.
const SAVED_ROUTE_PREFIX='MOODIE_SAVED_ROUTE_';
function savedRouteLock_(fn) {
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(1000))throw new Error('Another route operation is in progress. Try again.');
  try{return fn();}finally{lock.releaseLock();}
}
function routeUsable_(record) {
  if(!record||record.mode!=='TEST ONLY'||!record.plan||record.plan.unassigned.length||!record.plan.count)throw new Error('Only a complete test route can be saved.');
  if(Utilities.formatDate(new Date(),TZ,'yyyy-MM-dd')>=datePlus_(record.monday,2))throw inactiveRouteError_('The saved delivery window has ended. Calculate a new test route.');
  const current=pilotSnapshot_(record.monday);
  if(current.fingerprint!==record.fingerprint)throw inactiveRouteError_('The order snapshot changed. This saved route cannot be used. Load the current test orders and calculate a new route.');
}
function candidate_(plan,date,fingerprint) {
  if(plan.unassigned.length||!plan.count) return plan;
  const id=Utilities.getUuid();
  const record={mode:'TEST ONLY',monday:date,fingerprint:fingerprint,calculatedAt:new Date().toISOString(),plan:plan};
  try {
    CacheService.getUserCache().put('moodie_candidate_'+id,JSON.stringify(record),1800);
    return Object.assign({},plan,{candidateId:id,monday:date});
  }catch(e){return Object.assign({},plan,{saveUnavailable:true,monday:date});}
}
function readSavedRoute_() {
  const props=PropertiesService.getUserProperties(),raw=props.getProperty(SAVED_ROUTE_PREFIX+'INDEX');
  if(!raw)return null;
  try {
    const index=JSON.parse(raw);
    if(!/^[a-f0-9-]{36}$/i.test(index.id)||!Number.isInteger(index.parts)||index.parts<1||index.parts>12)throw new Error('Bad index');
    let encoded='';
    for(let i=0;i<index.parts;i++){
      const value=props.getProperty(SAVED_ROUTE_PREFIX+index.id+'_'+i);
      if(!value)throw new Error('Missing route data');
      encoded+=value;
    }
    const record=JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(encoded)).getDataAsString('UTF-8'));
    if(fingerprint_(record)!==index.digest)throw new Error('Invalid route data');
    return record;
  }catch(e){throw new Error('Saved route data could not be verified. Clear it and calculate a new test route.');}
}
function writeSavedRoute_(record) {
  const props=PropertiesService.getUserProperties(),id=Utilities.getUuid();
  const encoded=Utilities.base64EncodeWebSafe(JSON.stringify(record),Utilities.Charset.UTF_8);
  const parts=encoded.match(/.{1,6000}/g)||[];
  if(!parts.length||parts.length>12)throw new Error('Test route is too large to save.');
  const newProps={};
  for(let i=0;i<parts.length;i++)newProps[SAVED_ROUTE_PREFIX+id+'_'+i]=parts[i];
  // Write chunks before moving the index; a failed chunk write cannot replace the previous route.
  props.setProperties(newProps);
  for(const k of Object.keys(newProps))if(props.getProperty(k)!==newProps[k])throw new Error('Could not verify saved route data.');
  props.setProperty(SAVED_ROUTE_PREFIX+'INDEX',JSON.stringify({id:id,parts:parts.length,digest:fingerprint_(record)}));
  const verified=readSavedRoute_();
  if(!verified||fingerprint_(verified)!==fingerprint_(record))throw new Error('Could not verify saved route.');
  for(const key of Object.keys(props.getProperties())){
    if(key.startsWith(SAVED_ROUTE_PREFIX)&&key!==SAVED_ROUTE_PREFIX+'INDEX'&&!(key in newProps))props.deleteProperty(key);
  }
}
// Pilot delivery state lives with the saved owner-only route, not in WooCommerce.
const DELIVERY_STATES=['pending','out_for_delivery','delivered','issue'];
function routeVersion_(record) {
  return record.routeId||fingerprint_([record.monday,record.fingerprint,record.savedAt]);
}
function deliveryState_(record,id) {
  const entry=(record.deliveryProgress||{})[id];
  return entry||{status:'pending',updatedAt:null,revision:0};
}
function savedRouteView_(record,restored) {
  const progress={};
  for(const route of record.plan.routes)for(const stop of route.stops) {
    progress[stop.orderId]=deliveryState_(record,stop.orderId);
  }
  return Object.assign({},record.plan,{monday:record.monday,savedAt:record.savedAt,restored:restored===true,routeVersion:routeVersion_(record),deliveryProgress:progress,notificationTemplates:TEST_EMAIL_TEMPLATES,automation:Object.assign({enabled:false,days:{},receipts:{}},record.automation||{},{active:autoActive_(record)})});
}
function checkPreviousProgress_(record) {
  const old=readSavedRoute_();
  if(!old)return;
  const same=old.monday===record.monday&&old.fingerprint===record.fingerprint;
  const progress=old.deliveryProgress||{};
  if(!same&&(Object.keys(progress).length||Object.keys((old.automation||{}).receipts||{}).length))throw new Error('The previous test route has delivery progress. Clear it explicitly before replacing it with a different order snapshot.');
  if(same){record.deliveryProgress=progress;if(old.automation)record.automation=Object.assign({},old.automation,{enabled:false,days:{}});}
}
function replaceSavedRoute_(record) {
  checkPreviousProgress_(record);
  record.savedAt=new Date().toISOString();
  record.routeId=Utilities.getUuid();
  writeSavedRoute_(record);
  return savedRouteView_(record,false);
}
// Drive access is deliberately limited to files created/authorized by this app.
const PROOF_FOLDER_KEY='MOODIE_TEST_PROOF_FOLDER_ID';
const PROOF_FIELDS='id,mimeType,trashed,ownedByMe,shared,parents,size,md5Checksum,appProperties';
const PROOF_MAX_BYTES=2*1024*1024;
function driveRequest_(path,options) {
  const url='https://www.googleapis.com/'+path;
  const opts=Object.assign({method:'get',muteHttpExceptions:true,followRedirects:false},options||{});
  opts.headers={Authorization:'Bearer '+ScriptApp.getOAuthToken()};
  let response;
  try{response=UrlFetchApp.fetch(url,opts);}catch(e){throw new Error('Drive connection unavailable. No delivery completion confirmed.');}
  const code=response.getResponseCode();
  if(code<200||code>=300)throw new Error('Private Drive request failed (HTTP '+code+'). Check Drive API and authorization. No delivery completion confirmed.');
  return JSON.parse(response.getContentText());
}
function driveId_(id) {return typeof id==='string'&&/^[A-Za-z0-9_-]{10,200}$/.test(id);}
function privateDriveFile_(file,mime) {
  if(!file||!driveId_(file.id)||file.mimeType!==mime||file.ownedByMe!==true||file.shared!==false||file.trashed!==false)throw new Error('Drive item is not verified private and owned by this account. Upload blocked.');
  return file;
}
function proofFolder_() {
  const props=PropertiesService.getUserProperties(),mime='application/vnd.google-apps.folder';
  let id=props.getProperty(PROOF_FOLDER_KEY);
  if(id){
    if(!driveId_(id))throw new Error('Invalid proof folder configuration.');
    return privateDriveFile_(driveRequest_('drive/v3/files/'+encodeURIComponent(id)+'?fields='+encodeURIComponent(PROOF_FIELDS)),mime).id;
  }
  const folder=privateDriveFile_(driveRequest_('drive/v3/files?fields='+encodeURIComponent(PROOF_FIELDS),{
    method:'post',contentType:'application/json',payload:JSON.stringify({name:'Moodie TEST Delivery Proof',mimeType:mime})
  }),mime);
  props.setProperty(PROOF_FOLDER_KEY,folder.id);
  return folder.id;
}
function photoBytes_(base64) {
  if(typeof base64!=='string'||base64.length>Math.ceil(PROOF_MAX_BYTES/3)*4||base64.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))throw new Error('A valid delivery JPEG photo (up to 2 MB) is required.');
  let bytes;
  try{bytes=Utilities.base64Decode(base64);}catch(e){throw new Error('The delivery photo could not be decoded.');}
  if(bytes.length<4||bytes.length>PROOF_MAX_BYTES||(bytes[0]&255)!==255||(bytes[1]&255)!==216||(bytes[bytes.length-2]&255)!==255||(bytes[bytes.length-1]&255)!==217)throw new Error('Invalid JPEG delivery photo.');
  return bytes;
}
function md5Hex_(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,bytes).map(b=>(b&255).toString(16).padStart(2,'0')).join('');
}
function verifyProof_(file,folder,checksum,size,key) {
  privateDriveFile_(file,'image/jpeg');
  if(!Array.isArray(file.parents)||file.parents.length!==1||file.parents[0]!==folder||file.md5Checksum!==checksum||Number(file.size)!==size||!file.appProperties||file.appProperties.moodieProofKey!==key)throw new Error('Drive photo could not be verified. Delivery was not marked complete.');
  return file.id;
}
function saveProof_(record,id,revision,base64) {
  const bytes=photoBytes_(base64),checksum=md5Hex_(bytes),folder=proofFolder_();
  // A retry of the same photo for the same status revision can reuse the upload.
  const key=fingerprint_([routeVersion_(record),id,revision,checksum]);
  const q="'"+folder+"' in parents and trashed = false and appProperties has { key='moodieProofKey' and value='"+key+"' }";
  const listed=driveRequest_('drive/v3/files?q='+encodeURIComponent(q)+'&fields='+encodeURIComponent('nextPageToken,files('+PROOF_FIELDS+')')+'&pageSize=10');
  const matches=listed.files||[];
  if(listed.nextPageToken||matches.length>1)throw new Error('Multiple matching test photos found. Review the private Drive folder before retrying.');
  let file=matches[0];
  if(!file){
    const boundary='moodie_'+Utilities.getUuid();
    const meta={name:'TEST-order-'+id+'-'+record.monday+'-'+key.slice(0,10)+'.jpg',mimeType:'image/jpeg',parents:[folder],appProperties:{moodieProofKey:key}};
    const start='--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta)+'\r\n--'+boundary+'\r\nContent-Type: image/jpeg\r\n\r\n';
    const end='\r\n--'+boundary+'--\r\n';
    const payload=Utilities.newBlob(start).getBytes().concat(bytes,Utilities.newBlob(end).getBytes());
    file=driveRequest_('upload/drive/v3/files?uploadType=multipart&fields='+encodeURIComponent(PROOF_FIELDS),{
      method:'post',contentType:'multipart/related; boundary='+boundary,payload:payload
    });
  }
  const fileId=verifyProof_(file,folder,checksum,bytes.length,key);
  return {fileId:fileId,uploadedAt:new Date().toISOString()};
}
function checkPilotProofStorage() {
  requireOwner_();
  return savedRouteLock_(()=>({folderId:proofFolder_(),private:true}));
}
// Owner-only notification pilot. Never sends to customer addresses.
const TEST_EMAIL_TEMPLATES=[
  {key:'on_way',label:'On the way',headline:'Your Moodies are on the way.',message:'Good moods are on the move! Your Moodies are on our delivery route. We look forward to bringing a little joy to your day.'},
  {key:'approaching',label:'Almost there',headline:'Your Moodies are almost here.',message:'Your delivery is approaching. Please make sure your delivery area is accessible so we can drop off your Moodies.'},
  {key:'delivered',label:'Delivered',headline:'Your Moodies Have Arrived. Let the Moments Begin.',message:'Your Moodies have been delivered. Take a moment to slow down, savor every layer, and enjoy your Moodie moment.'}
];
const MAIL_LOG_KEY='MOODIE_TEST_MAIL_DAILY';
function ownerMailAddress_() {
  const owner=(PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL')||'').trim().toLowerCase();
  if(!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(owner))throw new Error('Configure one valid owner email address.');
  return owner;
}
function htmlEscape_(value) {
  return String(value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
function testEmailContent_(template,stop,proofAttached) {
  const order='Test order #'+stop.orderId+' · '+stop.duos+' DUO(s)';
  const note='TEST ONLY — This is a simulated delivery notification, not a real customer delivery.';
  const proof=proofAttached?'A test delivery photo is attached.':'';
  const body=[note,template.headline,template.message,order,proof,'Mood Muffins','Every Mood Has Layers.'].filter(Boolean).join('\n\n');
  const h=htmlEscape_;
  const html='<div style="background:#f7f2e9;padding:24px 12px;font-family:Arial,sans-serif;color:#312521"><div style="max-width:580px;margin:auto;background:#fffaf4;border:1px solid #e0d5c9;border-radius:12px;overflow:hidden"><div style="background:#482039;color:white;padding:24px"><div style="font-size:20px;font-weight:bold;letter-spacing:1px">MOOD MUFFINS</div><div style="color:#f0d9ba;margin-top:6px">Every Mood Has Layers.</div></div><div style="padding:24px"><div style="font-size:12px;font-weight:bold;color:#8e342a">'+h(note)+'</div><h1 style="font: bold 28px Georgia,serif;color:#482039">'+h(template.headline)+'</h1><p style="line-height:1.6">'+h(template.message)+'</p><p style="background:#edf3ee;padding:12px;border-radius:8px">'+h(order)+'</p>'+(proof?'<p>'+h(proof)+'</p>':'')+'<p style="color:#76635d;font-size:13px">Every Mood Deserves Its Moment.</p></div></div></div>';
  return {subject:'[TEST] '+template.headline,body:body,htmlBody:html};
}
function privateProofAttachment_(state,orderId) {
  if(state.status!=='delivered'||!state.proof||!driveId_(state.proof.fileId))throw new Error('A verified saved delivery photo is required for an attachment.');
  const folderId=PropertiesService.getUserProperties().getProperty(PROOF_FOLDER_KEY);
  if(!driveId_(folderId))throw new Error('Private proof folder is missing.');
  const folder=privateDriveFile_(driveRequest_('drive/v3/files/'+encodeURIComponent(folderId)+'?fields='+encodeURIComponent(PROOF_FIELDS)),'application/vnd.google-apps.folder');
  const id=state.proof.fileId;
  const file=privateDriveFile_(driveRequest_('drive/v3/files/'+encodeURIComponent(id)+'?fields='+encodeURIComponent(PROOF_FIELDS)),'image/jpeg');
  if(file.id!==id||!Array.isArray(file.parents)||file.parents.length!==1||file.parents[0]!==folder.id||!file.appProperties||!file.appProperties.moodieProofKey||!Number.isSafeInteger(Number(file.size))||Number(file.size)<4||Number(file.size)>PROOF_MAX_BYTES)throw new Error('Stored proof is not verified.');
  const response=UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?alt=media',{
    method:'get',headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},muteHttpExceptions:true,followRedirects:false
  });
  if(response.getResponseCode()!==200)throw new Error('Cannot read private proof attachment.');
  const bytes=response.getContent();
  if(bytes.length!==Number(file.size)||md5Hex_(bytes)!==file.md5Checksum)throw new Error('Proof attachment could not be verified.');
  return Utilities.newBlob(bytes,'image/jpeg','TEST-order-'+orderId+'-proof.jpg');
}
function sendPilotNotification(input) {
  requireOwner_();
  if(!input||typeof input!=='object'||input.confirm!==true)throw new Error('Explicit test email confirmation required.');
  const template=TEST_EMAIL_TEMPLATES.find(t=>t.key===input.event);
  const id=String(input.orderId||'');
  if(!template||!/^[1-9][0-9]{0,9}$/.test(id))throw new Error('Choose a valid test order and notification.');
  if(input.attachProof===true&&template.key!=='delivered')throw new Error('Proof may only be attached to a delivered test email.');
  const to=ownerMailAddress_();
  return savedRouteLock_(()=>{
    const record=readSavedRoute_();
    if(!record||input.routeVersion!==routeVersion_(record))throw new Error('Load the current saved test route.');
    routeUsable_(record);
    const stop=record.plan.routes.reduce((all,r)=>all.concat(r.stops),[]).find(s=>s.orderId===id);
    if(!stop)throw new Error('The selected test order is not in the saved route.');
    return sendTestMail_(record,stop,template,input.attachProof===true,'manual',to);
  });
}
function dailyMailLog_() {
  const props=PropertiesService.getUserProperties(),day=Utilities.formatDate(new Date(),TZ,'yyyy-MM-dd');
  const raw=props.getProperty(MAIL_LOG_KEY);
  let log=raw?JSON.parse(raw):{day:day,attempts:{}};
  if(log.day!==day)log={day:day,attempts:{}};
  return {props:props,log:log};
}
function sendTestMail_(record,stop,template,attachProof,channel,to) {
  const {props,log}=dailyMailLog_(),id=stop.orderId;
  // Manual template testing and the explicitly armed automation exercise have
  // separate deduplication keys but share the same six-attempt daily cap.
  const key=fingerprint_(channel==='auto'?[record.monday,id,template.key,'auto']:[record.monday,id,template.key]);
  if(log.attempts[key])throw new Error('This test notification was already attempted today. Check the owner inbox or spam folder. No duplicate sent.');
  if(Object.keys(log.attempts).length>=6||MailApp.getRemainingDailyQuota()<1)throw new Error('Daily test email limit reached (6 attempts or available Google quota).');
  const attachment=attachProof?privateProofAttachment_(deliveryState_(record,id),id):null;
  routeUsable_(record);
  const content=testEmailContent_(template,stop,!!attachment);
  const message={to:to,subject:content.subject,body:content.body,htmlBody:content.htmlBody,name:'Mood Muffins'};
  if(attachment)message.attachments=[attachment];
  log.attempts[key]={status:'attempted',at:new Date().toISOString()};
  props.setProperty(MAIL_LOG_KEY,JSON.stringify(log));
  try{MailApp.sendEmail(message);}catch(e){
    throw new Error('Test email send was not confirmed. Check the owner inbox and spam folder; this attempt will not be automatically repeated.');
  }
  log.attempts[key]={status:'sent',at:new Date().toISOString()};
  props.setProperty(MAIL_LOG_KEY,JSON.stringify(log));
  return {sent:true,subject:content.subject,to:to,attached:!!attachment};
}
function autoActive_(record) {
  const a=record.automation;
  return !!(a&&a.enabled===true&&Date.parse(a.expiresAt)>Date.now());
}
function automationRecord_(record) {
  if(!record.automation)record.automation={enabled:false,expiresAt:null,days:{},receipts:{}};
  return record.automation;
}
function checkedSavedRoute_(input) {
  const record=readSavedRoute_();
  if(!record||input.routeVersion!==routeVersion_(record))throw new Error('Load the current saved test route.');
  routeUsable_(record);
  return record;
}
function configurePilotAutomation(input) {
  requireOwner_();
  if(!input||input.confirm!==true||typeof input.enabled!=='boolean')throw new Error('Explicit test automation confirmation required.');
  return savedRouteLock_(()=>{
    const record=checkedSavedRoute_(input),a=automationRecord_(record);
    a.enabled=input.enabled;
    a.expiresAt=input.enabled?new Date(Date.now()+24*60*60*1000).toISOString():null;
    writeSavedRoute_(record);
    return savedRouteView_(record,true);
  });
}
function autoReceipt_(record,id,event) {
  return ((record.automation||{}).receipts||{})[id+':'+event];
}
function autoEvent_(record,stop,event) {
  const a=automationRecord_(record),key=stop.orderId+':'+event;
  if(a.receipts[key])return a.receipts[key];
  if(!autoActive_(record))return null;
  // Persist the intent before the external send. A crash never triggers another
  // send for this event, and delivery state is not rolled back on mail failures.
  a.receipts[key]={status:'attempted',at:new Date().toISOString()};
  writeSavedRoute_(record);
  try{
    const template=TEST_EMAIL_TEMPLATES.find(t=>t.key===event);
    sendTestMail_(record,stop,template,event==='delivered','auto',ownerMailAddress_());
    a.receipts[key]={status:'sent',at:new Date().toISOString()};
  }catch(e){
    a.receipts[key]={status:'not_confirmed',at:new Date().toISOString(),message:String(e.message||'Test email not confirmed.').slice(0,250)};
  }
  writeSavedRoute_(record);
  return a.receipts[key];
}
function startPilotDeliveryDay(input) {
  requireOwner_();
  if(!input||input.confirm!==true||!['Monday','Tuesday'].includes(input.day))throw new Error('Confirm one test delivery day.');
  return savedRouteLock_(()=>{
    const record=checkedSavedRoute_(input),a=automationRecord_(record);
    if(!autoActive_(record))throw new Error('Enable test notification automation first.');
    const day=record.plan.routes.find(r=>r.day===input.day);
    if(!day||a.days[input.day])throw new Error('This test delivery day is missing or already started.');
    const eligible=day.stops.filter(s=>['pending','out_for_delivery'].includes(deliveryState_(record,s.orderId).status)&&!autoReceipt_(record,s.orderId,'on_way'));
    if(!eligible.length)throw new Error('No eligible test stops. Reset a delivered test stop before enabling automation.');
    const {log}=dailyMailLog_();
    if(eligible.length>Math.min(6-Object.keys(log.attempts).length,MailApp.getRemainingDailyQuota()))throw new Error('Insufficient daily test email allowance to start this route. No emails sent.');
    a.days[input.day]={startedAt:new Date().toISOString()};
    writeSavedRoute_(record);
    for(const stop of eligible)autoEvent_(record,stop,'on_way');
    return savedRouteView_(record,true);
  });
}

// The return-path pilot publishes a private, read-only-for-WooCommerce
// receipt snapshot. This version never modifies WooCommerce order status.
const RECEIPT_SHEET_KEY='MOODIE_TEST_FULFILLMENT_SHEET_ID';
const RECEIPT_TAB='Test Receipts';
const RECEIPT_HEADERS=['Mode','Cutoff Tuesday','Order ID','DUOs','Status','Delivered UTC','Proof','Order digest','Receipt ID','Published UTC'];
function receiptSheetsRequest_(suffix,method,payload) {
  const opts={method:method||'get',headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},muteHttpExceptions:true,followRedirects:false};
  if(payload!==undefined){opts.contentType='application/json';opts.payload=JSON.stringify(payload);}
  let r;
  try{r=UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets'+suffix,opts);}catch(e){throw new Error('Fulfillment receipt spreadsheet is unavailable.');}
  const status=r.getResponseCode();
  if(status<200||status>=300)throw new Error('Fulfillment receipt spreadsheet request failed (HTTP '+status+'). No WooCommerce changes made.');
  return JSON.parse(r.getContentText());
}
function receiptSheetId_() {
  const props=PropertiesService.getUserProperties();
  let id=props.getProperty(RECEIPT_SHEET_KEY);
  if(!id){
    const created=receiptSheetsRequest_('?fields=spreadsheetId','post',{properties:{title:'Moodie TEST Fulfillment Receipts'},sheets:[{properties:{title:RECEIPT_TAB,gridProperties:{rowCount:101,columnCount:10,frozenRowCount:1}}}]});
    id=created.spreadsheetId;
    if(!driveId_(id))throw new Error('Receipt spreadsheet ID could not be verified.');
    props.setProperty(RECEIPT_SHEET_KEY,id);
  }
  if(!driveId_(id))throw new Error('Invalid fulfillment spreadsheet configuration.');
  const file=driveRequest_('drive/v3/files/'+encodeURIComponent(id)+'?fields='+encodeURIComponent('id,mimeType,ownedByMe,trashed,shared,permissions(type,role,emailAddress)'));
  if(file.id!==id||file.mimeType!=='application/vnd.google-apps.spreadsheet'||file.ownedByMe!==true||file.trashed!==false)throw new Error('Receipt spreadsheet ownership could not be verified.');
  if(file.shared!==false){
    const viewer=(PropertiesService.getScriptProperties().getProperty('FULFILLMENT_VIEWER_EMAIL')||'').trim().toLowerCase();
    const perms=file.permissions;
    if(!viewer||!Array.isArray(perms)||!perms.some(p=>p.type==='user'&&p.role==='reader'&&String(p.emailAddress||'').toLowerCase()===viewer)||perms.some(p=>p.role!=='owner'&&(p.type!=='user'||p.role!=='reader'||String(p.emailAddress||'').toLowerCase()!==viewer)))throw new Error('Receipt spreadsheet has unexpected sharing. Keep it restricted or share only with the configured read-only fulfillment service account.');
  }
  const meta=receiptSheetsRequest_('/'+encodeURIComponent(id)+'?fields='+encodeURIComponent('spreadsheetId,sheets(properties(title,gridProperties(rowCount,columnCount)))'));
  const tabs=meta.sheets||[];
  if(tabs.length!==1||tabs[0].properties.title!==RECEIPT_TAB||tabs[0].properties.gridProperties.rowCount!==101||tabs[0].properties.gridProperties.columnCount!==10)throw new Error('Unexpected receipt spreadsheet structure. Nothing overwritten.');
  return id;
}
function receiptDigest_(cycle,stop) {
  return fingerprint_([cycle,stop.orderId,stop.duos,stop.address]).replace(/=+$/,'');
}
function fulfillmentRows_(record,proofHashes) {
  const cycle=cutoffForMonday_(record.monday),publishedAt=new Date().toISOString(),rows=[RECEIPT_HEADERS];
  for(const r of record.plan.routes)for(const stop of r.stops){
    const state=deliveryState_(record,stop.orderId);
    if(state.status!=='delivered')continue;
    if(!state.proof||!state.updatedAt)throw new Error('Delivered order #'+stop.orderId+' has no verified photo. Nothing published.');
    const proof=privateProofAttachment_(state,stop.orderId);
    if(proofHashes)proofHashes[stop.orderId]=md5Hex_(proof.getBytes());
    const digest=receiptDigest_(cycle,stop);
    const receipt=fingerprint_([cycle,stop.orderId,digest,state.updatedAt,state.proof.fileId]).replace(/=+$/,'');
    rows.push(['TEST ONLY',cycle,stop.orderId,stop.duos,'delivered',state.updatedAt,'verified',digest,receipt,publishedAt]);
  }
  if(rows.length===1)throw new Error('No delivered test orders with proof to publish.');
  return rows;
}
function publishPilotFulfillment(input) {
  requireOwner_();
  if(!input||input.confirm!==true)throw new Error('Explicit test receipt publication confirmation required.');
  return savedRouteLock_(()=>{
    const record=checkedSavedRoute_(input);
    const rows=fulfillmentRows_(record),id=receiptSheetId_(),cycle=cutoffForMonday_(record.monday);
    const range='/'+encodeURIComponent(id)+'/values/'+encodeURIComponent("'"+RECEIPT_TAB+"'!A1:J101");
    const existing=receiptSheetsRequest_(range+'?valueRenderOption=UNFORMATTED_VALUE').values||[];
    if(existing.length&&JSON.stringify(existing[0])!==JSON.stringify(RECEIPT_HEADERS))throw new Error('Unexpected receipt headers. Nothing overwritten.');
    for(const row of existing.slice(1))if(row[0]!=='TEST ONLY'||row[1]!==cycle)throw new Error('Receipt sheet contains a different cycle or unexpected data. Nothing overwritten.');
    routeUsable_(record);
    const padded=rows.slice();while(padded.length<101)padded.push(Array(10).fill(''));
    receiptSheetsRequest_(range+'?valueInputOption=RAW','put',{values:padded});
    const verified=receiptSheetsRequest_(range+'?valueRenderOption=UNFORMATTED_VALUE').values||[];
    if(JSON.stringify(verified)!==JSON.stringify(rows))throw new Error('Receipt write could not be read-verified. Inspect the sheet before retrying.');
    return {spreadsheetId:id,count:rows.length-1,cycle:cycle};
  });
}
function updatePilotDelivery(input) {
  requireOwner_();
  if(!input||typeof input!=='object'||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0)throw new Error('Missing delivery status revision. Reload the saved route.');
  const id=String(input.orderId||''),action=String(input.action||'');
  if(!/^[1-9][0-9]{0,9}$/.test(id)||!['start','deliver','issue','reset'].includes(action))throw new Error('Invalid test delivery action.');
  return savedRouteLock_(()=>{
    const record=readSavedRoute_();
    if(!record||input.routeVersion!==routeVersion_(record))throw new Error('The saved route was replaced. Load the current saved route.');
    routeUsable_(record);
    const route=record.plan.routes.find(r=>r.stops.some(stop=>stop.orderId===id));
    if(!route)throw new Error('Order not found in the verified saved route.');
    const stop=route.stops.find(s=>s.orderId===id);
    const previous=deliveryState_(record,id);
    if(previous.revision!==input.expectedRevision)throw new Error('This order was updated on another device. Reload the saved route.');
    const next={start:'out_for_delivery',deliver:'delivered',issue:'issue',reset:'pending'}[action];
    const allowed={pending:['start','deliver','issue'],out_for_delivery:['deliver','issue','reset'],issue:['start','deliver','reset'],delivered:['reset']};
    if(!DELIVERY_STATES.includes(previous.status)||!allowed[previous.status].includes(action))throw new Error('This test delivery action is not available for the current status.');
    const auto=autoActive_(record);
    if(auto&&action==='reset')throw new Error('Disable test notification automation before resetting a stop.');
    if(auto&&['start','deliver'].includes(action)&&!record.automation.days[route.day])throw new Error('Start this test delivery day first.');
    if(auto&&action==='deliver'&&previous.status!=='out_for_delivery')throw new Error('Head to this stop before completing the test delivery.');
    let proof=null;
    if(action==='deliver'){
      proof=saveProof_(record,id,previous.revision,input.photoBase64);
      // WooCommerce sync may change while the photo is uploading.
      routeUsable_(record);
    }
    const timestamp=new Date().toISOString();
    record.deliveryProgress=record.deliveryProgress||{};
    record.deliveryProgress[id]=Object.assign({status:next,updatedAt:timestamp,revision:previous.revision+1},proof?{proof:proof}:{});
    writeSavedRoute_(record);
    if(auto&&action==='start')autoEvent_(record,stop,'approaching');
    if(auto&&action==='deliver')autoEvent_(record,stop,'delivered');
    return savedRouteView_(record,true);
  });
}
function savePilotRoute(candidateId) {
  requireOwner_();
  // Exercise the same RPC and owner-only property store without changing a route
  // or calling Google routing/geocoding. Use a unique, isolated probe key.
  if(candidateId==='storage-check')return savedRouteLock_(()=>{
    const props=PropertiesService.getUserProperties(),key='MOODIE_SAVE_PROBE_'+Utilities.getUuid();
    const sample=JSON.stringify({mode:'TEST ONLY',probe:true});
    const encoded=Utilities.base64EncodeWebSafe(sample,Utilities.Charset.UTF_8);
    try {
      props.setProperty(key,encoded);
      const decoded=Utilities.newBlob(Utilities.base64DecodeWebSafe(props.getProperty(key))).getDataAsString('UTF-8');
      if(decoded!==sample)throw new Error('Storage check could not verify the saved value.');
      return {storageChecked:true};
    }finally{props.deleteProperty(key);}
  });
  if(!/^[a-f0-9-]{36}$/i.test(String(candidateId||'')))throw new Error('Calculate a test route before saving.');
  return savedRouteLock_(()=>{
    const cache=CacheService.getUserCache(),key='moodie_candidate_'+candidateId,raw=cache.get(key);
    if(!raw)throw new Error('The calculated route preview expired. Calculate it again before saving.');
    const record=JSON.parse(raw);
    routeUsable_(record);
    const view=replaceSavedRoute_(record);
    cache.remove(key);
    return view;
  });
}
// An inactive route must never be reopened for delivery actions. The owner can
// view its last recorded delivery history only when every saved stop has a
// matching published receipt and the private proof still verifies. This is
// driver-side history, not an independent WooCommerce completion check.
function historyStops_(record) {
  if(!record||record.mode!=='TEST ONLY'||!record.plan||!Array.isArray(record.plan.routes)||!Array.isArray(record.plan.unassigned)||record.plan.unassigned.length)return null;
  cutoffForMonday_(record.monday);
  const stops=record.plan.routes.flatMap(r=>r.stops);
  if(!stops.length||stops.length>36||stops.length!==record.plan.count||new Set(stops.map(s=>s.orderId)).size!==stops.length||
    stops.some(s=>{const state=deliveryState_(record,s.orderId);return typeof s.orderId!=='string'||!/^[1-9][0-9]{0,9}$/.test(s.orderId)||!Number.isSafeInteger(s.duos)||s.duos<1||state.status!=='delivered'||!state.proof||!state.updatedAt;}))return null;
  return stops;
}
function verifyHistoryReceipts_(record,rows,proofHashes) {
  const stops=historyStops_(record);
  if(!stops||!Array.isArray(rows)||rows.length!==stops.length+1||JSON.stringify(rows[0])!==JSON.stringify(RECEIPT_HEADERS))throw new Error('Completed history receipts could not be matched.');
  const expected=fulfillmentRows_(record,proofHashes); // rechecks private photos; no writes
  const seen=new Set();
  for(const row of rows.slice(1)){
    if(!Array.isArray(row)||row.length!==10||seen.has(row[2]))throw new Error('Completed history receipts could not be matched.');
    seen.add(row[2]);
    const match=expected.slice(1).find(r=>r[2]===row[2]);
    const t=Date.parse(row[9]),delivered=Date.parse(row[5]);
    if(!match||JSON.stringify(row.slice(0,9))!==JSON.stringify(match.slice(0,9))||
      !Number.isFinite(t)||!Number.isFinite(delivered)||t<delivered||t>Date.now()+300000||
      new Date(t).toISOString()!==row[9])throw new Error('Completed history receipts could not be matched.');
  }
}
function readOnlyHistoryView_(record) {
  const view=savedRouteView_(record,true);
  view.historyOnly=true;
  view.receiptsVerified=true;
  view.automation=Object.assign({},view.automation,{active:false,enabled:false});
  return view;
}
function completedHistoryView_(record,capture) {
  if(!historyStops_(record))return null;
  // Never create a receipt spreadsheet or publish anything during a history read.
  const stored=PropertiesService.getUserProperties().getProperty(RECEIPT_SHEET_KEY);
  if(!driveId_(stored))return null;
  const id=receiptSheetId_();
  if(id!==stored)throw new Error('The saved receipt spreadsheet changed.');
  const range='/'+encodeURIComponent(id)+'/values/'+encodeURIComponent("'"+RECEIPT_TAB+"'!A1:J101");
  const rows=receiptSheetsRequest_(range+'?valueRenderOption=UNFORMATTED_VALUE').values||[];
  const hashes=capture?{}:null;
  verifyHistoryReceipts_(record,rows,hashes);
  if(capture){capture.rows=rows;capture.proofHashes=hashes;}
  return readOnlyHistoryView_(record);
}
// Explicit, owner-only, read-back-verified private archive. The archive is
// independent of the current saved route and the rotating receipt snapshot.
const ARCHIVE_FOLDER_KEY='MOODIE_TEST_ARCHIVE_FOLDER_ID';
const ARCHIVE_KIND='moodie-test-history-v1';
const ARCHIVE_FIELDS=PROOF_FIELDS+',name,createdTime';
const ARCHIVE_LIMIT=128*1024;
function archiveFolder_(create) {
  const props=PropertiesService.getUserProperties(),mime='application/vnd.google-apps.folder';
  let id=props.getProperty(ARCHIVE_FOLDER_KEY),folder;
  if(!id){
    if(!create)return null;
    folder=privateDriveFile_(driveRequest_('drive/v3/files?fields='+encodeURIComponent(PROOF_FIELDS),{method:'post',contentType:'application/json',payload:JSON.stringify({name:'Moodie TEST Delivery History',mimeType:mime,appProperties:{moodieKind:ARCHIVE_KIND+'-folder'}})}),mime);
    id=folder.id;
  }else{
    if(!driveId_(id))throw new Error('Invalid private archive folder configuration.');
    folder=privateDriveFile_(driveRequest_('drive/v3/files/'+encodeURIComponent(id)+'?fields='+encodeURIComponent(PROOF_FIELDS)),mime);
  }
  if(folder.id!==id||!folder.appProperties||folder.appProperties.moodieKind!==ARCHIVE_KIND+'-folder')throw new Error('Private delivery history folder could not be verified.');
  if(create&&!props.getProperty(ARCHIVE_FOLDER_KEY))props.setProperty(ARCHIVE_FOLDER_KEY,id);
  return id;
}
function archiveKey_(record) {
  return fingerprint_([routeVersion_(record),record.monday,record.fingerprint]).replace(/=+$/,'');
}
function archiveFile_(file,folder) {
  privateDriveFile_(file,'application/json');
  const a=file.appProperties||{};
  if(!Array.isArray(file.parents)||file.parents.length!==1||file.parents[0]!==folder||a.moodieKind!==ARCHIVE_KIND||
    !/^[A-Za-z0-9_-]{43}$/.test(a.archiveKey||'')||!/^[A-Za-z0-9_-]{43}$/.test(a.archiveDigest||'')||
    !/^\d{4}-\d{2}-\d{2}$/.test(a.monday||'')||!Number.isSafeInteger(Number(file.size))||Number(file.size)<1||Number(file.size)>ARCHIVE_LIMIT||
    !/^[a-f0-9]{32}$/.test(file.md5Checksum||''))throw new Error('Private archive file metadata could not be verified.');
  return file;
}
function archiveOrderIds_(file) {
  return Object.keys(file.appProperties).filter(k=>/^order_[1-9][0-9]{0,9}$/.test(k)&&file.appProperties[k]==='1').map(k=>k.slice(6)).sort((a,b)=>Number(a)-Number(b));
}
function archiveList_(folder,filters) {
  let q="'"+folder+"' in parents and trashed = false and appProperties has { key='moodieKind' and value='"+ARCHIVE_KIND+"' }";
  for(const [key,value] of Object.entries(filters.matches||{}))q+=" and appProperties has { key='"+key+"' and value='"+value+"' }";
  const suffix='drive/v3/files?q='+encodeURIComponent(q)+'&fields='+encodeURIComponent('nextPageToken,files('+ARCHIVE_FIELDS+')')+'&pageSize=25&orderBy=createdTime%20desc'+(filters.pageToken?'&pageToken='+encodeURIComponent(filters.pageToken):'');
  const result=driveRequest_(suffix);
  return {files:(result.files||[]).map(f=>archiveFile_(f,folder)),nextPageToken:result.nextPageToken||null};
}
function readArchive_(file,folder) {
  archiveFile_(file,folder);
  const response=UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(file.id)+'?alt=media',{method:'get',headers:{Authorization:'Bearer '+ScriptApp.getOAuthToken()},muteHttpExceptions:true,followRedirects:false});
  if(response.getResponseCode()!==200)throw new Error('Private delivery archive could not be read.');
  const bytes=response.getContent();
  if(bytes.length!==Number(file.size)||md5Hex_(bytes)!==file.md5Checksum)throw new Error('Delivery archive checksum mismatch.');
  let payload;
  try{payload=JSON.parse(Utilities.newBlob(bytes).getDataAsString('UTF-8'));}catch(e){throw new Error('Invalid delivery archive data.');}
  if(!payload||typeof payload!=='object')throw new Error('Invalid delivery archive data.');
  const a=file.appProperties,record=payload.record,stops=historyStops_(record);
  if(payload.schema!==1||payload.kind!==ARCHIVE_KIND||!stops||a.archiveKey!==archiveKey_(record)||a.monday!==record.monday||
    a.archiveDigest!==fingerprint_(payload).replace(/=+$/,'')||
    JSON.stringify(archiveOrderIds_(file))!==JSON.stringify(stops.map(s=>s.orderId).sort((x,y)=>Number(x)-Number(y))))throw new Error('Delivery archive digest or order index mismatch.');
  const hashes={};
  verifyHistoryReceipts_(record,payload.receipts,hashes);
  if(!payload.proofHashes||Object.keys(payload.proofHashes).length!==stops.length||stops.some(s=>payload.proofHashes[s.orderId]!==hashes[s.orderId]))throw new Error('Archived delivery proof no longer matches the archived checksum.');
  const view=readOnlyHistoryView_(record);
  view.archived=true;view.archivedAt=payload.archivedAt;view.archiveId=file.id;
  return {payload:payload,view:view};
}
function archivePilotHistory(input) {
  requireOwner_();
  if(!input||input.confirm!==true)throw new Error('Explicit test archive confirmation required.');
  return savedRouteLock_(()=>{
    const record=readSavedRoute_();
    if(!record||input.routeVersion!==routeVersion_(record)||!historyStops_(record))throw new Error('Load the fully delivered saved test route first.');
    let inactive=false;
    try{routeUsable_(record);}catch(e){if(!e.inactiveTestRoute)throw e;inactive=true;}
    if(!inactive)throw new Error('Only inactive, fully delivered test routes may be archived.');
    const key=archiveKey_(record),existingFolder=archiveFolder_(false);
    if(existingFolder){
      const existing=archiveList_(existingFolder,{matches:{archiveKey:key}});
      if(existing.nextPageToken||existing.files.length>1)throw new Error('Duplicate archive records found. Inspect private Drive.');
      if(existing.files.length){
        const verified=readArchive_(existing.files[0],existingFolder);
        if(fingerprint_(verified.payload.record)!==fingerprint_(record))throw new Error('The saved route differs from its existing archive. No archive overwritten.');
        return verified.view;
      }
    }
    const capture={};
    if(!completedHistoryView_(record,capture))throw new Error('Verified published receipts and private proof are required.');
    const payload={schema:1,kind:ARCHIVE_KIND,archivedAt:new Date().toISOString(),record:record,receipts:capture.rows,proofHashes:capture.proofHashes};
    const body=JSON.stringify(payload),bytes=Utilities.newBlob(body).getBytes();
    if(bytes.length>ARCHIVE_LIMIT)throw new Error('Delivery archive exceeds the permitted size.');
    const folder=existingFolder||archiveFolder_(true),appProperties={moodieKind:ARCHIVE_KIND,archiveKey:key,archiveDigest:fingerprint_(payload).replace(/=+$/,''),monday:record.monday};
    for(const stop of historyStops_(record))appProperties['order_'+stop.orderId]='1';
    const boundary='moodie_archive_'+Utilities.getUuid();
    const meta={name:'TEST delivery history '+record.monday+' '+key.slice(0,10)+'.json',mimeType:'application/json',parents:[folder],appProperties:appProperties};
    const start='--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta)+'\r\n--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n';
    const end='\r\n--'+boundary+'--\r\n';
    const file=driveRequest_('upload/drive/v3/files?uploadType=multipart&fields='+encodeURIComponent(ARCHIVE_FIELDS),{method:'post',contentType:'multipart/related; boundary='+boundary,payload:Utilities.newBlob(start).getBytes().concat(bytes,Utilities.newBlob(end).getBytes())});
    if(file.md5Checksum!==md5Hex_(bytes))throw new Error('Archive write checksum not confirmed. Search history before retrying.');
    archiveFile_(file,folder);
    const metadata=driveRequest_('drive/v3/files/'+encodeURIComponent(file.id)+'?fields='+encodeURIComponent(ARCHIVE_FIELDS));
    if(metadata.id!==file.id)throw new Error('Archive ID mismatch. Search history before retrying.');
    const verified=readArchive_(metadata,folder);
    if(fingerprint_(verified.payload)!==fingerprint_(payload))throw new Error('Archive readback differs. Search history before retrying.');
    return verified.view;
  });
}
function searchPilotHistory(input) {
  requireOwner_();input=input||{};
  const monday=String(input.monday||''),order=String(input.orderId||'').trim(),pageToken=String(input.pageToken||'');
  if(monday)cutoffForMonday_(monday);
  if(order&&!/^[1-9][0-9]{0,9}$/.test(order))throw new Error('Enter a valid order number.');
  if(pageToken.length>2000)throw new Error('Invalid archive page token.');
  return savedRouteLock_(()=>{
    const folder=archiveFolder_(false);
    if(!folder)return {records:[],nextPageToken:null};
    const matches={};if(monday)matches.monday=monday;if(order)matches['order_'+order]='1';
    const listed=archiveList_(folder,{matches:matches,pageToken:pageToken});
    return {records:listed.files.map(f=>({archiveId:f.id,monday:f.appProperties.monday,orderIds:archiveOrderIds_(f),createdAt:f.createdTime||null})),nextPageToken:listed.nextPageToken};
  });
}
function loadPilotArchive(id) {
  requireOwner_();
  if(!driveId_(id))throw new Error('Choose a saved history record.');
  return savedRouteLock_(()=>{
    const folder=archiveFolder_(false);
    if(!folder)throw new Error('No private delivery history folder yet.');
    const file=driveRequest_('drive/v3/files/'+encodeURIComponent(id)+'?fields='+encodeURIComponent(ARCHIVE_FIELDS));
    if(file.id!==id)throw new Error('Archive ID mismatch.');
    return readArchive_(file,folder).view;
  });
}
function loadSavedPilotRoute() {
  requireOwner_();
  return savedRouteLock_(()=>{
    const record=readSavedRoute_();
    if(!record)throw new Error('No saved test route yet. Calculate and save one first.');
    try{routeUsable_(record);}
    catch(error){
      if(!error.inactiveTestRoute)throw error;
      const history=completedHistoryView_(record);
      if(history)return history;
      throw error;
    }
    return savedRouteView_(record,true);
  });
}
function clearSavedPilotRoute() {
  requireOwner_();
  return savedRouteLock_(()=>{
    const props=PropertiesService.getUserProperties();
    for(const key of Object.keys(props.getProperties()))if(key.startsWith(SAVED_ROUTE_PREFIX))props.deleteProperty(key);
    return true;
  });
}
// Called only while planRoute holds its script lock. An explicit opt-in saves
// a complete, revalidated route in the already-working optimization RPC.
function finishPilotPlan_(plan,date,fingerprint,saveAfterCalculation) {
  if(!saveAfterCalculation||plan.unassigned.length||!plan.count)return candidate_(plan,date,fingerprint);
  const record={mode:'TEST ONLY',monday:date,fingerprint:fingerprint,calculatedAt:new Date().toISOString(),plan:plan};
  try {
    routeUsable_(record);
    return replaceSavedRoute_(record);
  }catch(e){
    return Object.assign({},candidate_(plan,date,fingerprint),{saveError:'Route calculated but not confirmed saved: '+e.message});
  }
}
function planRoute(input) {
  requireOwner_();
  const project=(PropertiesService.getScriptProperties().getProperty('CLOUD_PROJECT_ID')||'').trim();
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(project)) throw new Error('Configure CLOUD_PROJECT_ID in Script Properties.');
  if (!input || typeof input!=='object') throw new Error('Missing route details.');
  const date=String(input.monday||'');
  cutoffForMonday_(date);
  const source=String(input.source||'manual');
  if(!['manual','sheet'].includes(source))throw new Error('Unknown address source.');
  let orders=null,snapshotFingerprint=null;
  if(source==='sheet') {
    const snapshot=pilotSnapshot_(date);
    if(String(input.fingerprint||'')!==snapshot.fingerprint)throw new Error('Test orders changed or were not loaded. Load test orders again before planning.');
    orders=snapshot.orders;
    snapshotFingerprint=snapshot.fingerprint;
  }
  const addresses=orders?orders.map(o=>o.address):String(input.addresses||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const origin=String(input.origin||'').trim(),destination=String(input.destination||'').trim()||origin;
  if(!origin||origin.length>300||destination.length>300||!addresses.length||addresses.length>36||addresses.some(a=>a.length>300)) throw new Error('Provide a departure address and 1–36 full delivery addresses.');
  const minutes=Number(input.serviceMinutes);
  if(!Number.isInteger(minutes)||minutes<1||minutes>30)throw new Error('Service time must be 1–30 minutes per stop.');
  // Serialize clicks and enforce a small daily cap (maximum two Google requests per plan).
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(1000))throw new Error('A route is being calculated. Try again later.');
  try {
    const props=PropertiesService.getScriptProperties(),day=Utilities.formatDate(new Date(),TZ,'yyyy-MM-dd');
    const key='PILOT_RUNS_'+day,n=Number(props.getProperty(key)||0);
    if(orders&&input.saveAfterCalculation===true)checkPreviousProgress_({monday:date,fingerprint:snapshotFingerprint});
    // Validate delivery hours before any paid routing or geocoding work.
    const mon=shift_(date,input.monStart,input.monEnd,null,null,'Monday');
    const tue=shift_(datePlus_(date,1),input.tueStart,input.tueEnd,null,null,'Tuesday');
    if(mon.startTimeWindows[0].startTime <= new Date().toISOString())throw new Error('Choose a future Monday and start time.');
    // Separate bounded quota for geocoding; a rejected address does not consume a routing run.
    const validationKey='PILOT_ADDRESS_CHECKS_'+day,v=Number(props.getProperty(validationKey)||0);
    if(!Number.isSafeInteger(v)||v<0||v>=10)throw new Error('Daily pilot address validation limit reached (10 checks).');
    props.setProperty(validationKey,String(v+1));
    const locations=validateLocations_(origin,destination,addresses,orders);
    mon.startLocation=tue.startLocation=locations.from;
    mon.endLocation=tue.endLocation=locations.to;
    const shipments=locations.stops.map((location,i)=>({label:'stop-'+i,penaltyCost:100000,deliveries:[{arrivalLocation:location,duration:(minutes*60)+'s'}]}));
    if(!Number.isSafeInteger(n)||n<0||n>=3)throw new Error('Address validation passed, but daily pilot planning limit reached (3 runs).');
    props.setProperty(key,String(n+1));
    const monday=normalize_(optimize_(project,shipments,[mon]),addresses,[mon],orders);
    if(!monday.unassigned.length)return orders?finishPilotPlan_(monday,date,snapshotFingerprint,input.saveAfterCalculation===true):monday;
    // Strong per-stop Tuesday weighting: favor serving every stop, then Monday, then travel cost.
    // These are solver weights only, not prices or billing charges.
    const overflowShipments=shipments.map(s=>Object.assign({},s,{penaltyCost:10000000,costsPerVehicle:[0,10000]}));
    const result=normalize_(optimize_(project,overflowShipments,[mon,Object.assign({},tue,{fixedCost:100})]),addresses,[mon,tue],orders);
    return orders?finishPilotPlan_(result,date,snapshotFingerprint,input.saveAfterCalculation===true):result;
  } finally {lock.releaseLock();}
}



