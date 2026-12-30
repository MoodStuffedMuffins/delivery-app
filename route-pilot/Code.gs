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
function coordinate_(address) {
  const r = Maps.newGeocoder().setRegion('us').geocode(address);
  if (r.status !== 'OK' || !r.results || r.results.length !== 1 || r.results[0].partial_match) throw new Error('An address could not be resolved unambiguously. Check the full street, city, state and ZIP.');
  const x = r.results[0], p = x.geometry && x.geometry.location;
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || !['ROOFTOP','RANGE_INTERPOLATED'].includes(x.geometry.location_type)) throw new Error('An address did not resolve to a street-level location. Check the address.');
  return {latitude:p.lat, longitude:p.lng};
}
function datePlus_(date,n) {
  const d = new Date(date+'T00:00:00Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,10)!==date) throw new Error('Enter a valid Monday date.');
  d.setUTCDate(d.getUTCDate()+n);
  return d.toISOString().slice(0,10);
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
function normalize_(response,addresses,vehicles) {
  const seen=new Set(),routes=[];
  for (const r of response.routes || []) {
    const v=Number(r.vehicleIndex || 0);
    if (!Number.isInteger(v) || !vehicles[v]) throw new Error('Routing response contained an unknown shift.');
    const stops=[];
    for(const visit of r.visits || []) {
      const i=Number(visit.shipmentIndex || 0);
      if(!Number.isInteger(i)||i<0||i>=addresses.length||seen.has(i)||visit.isPickup) throw new Error('Routing response could not be verified.');
      seen.add(i); stops.push({address:addresses[i],eta:visit.startTime||null});
    }
    if(stops.length) routes.push({day:vehicles[v].label,stops:stops,meters:r.metrics && r.metrics.travelDistanceMeters || 0,duration:r.metrics && r.metrics.totalDuration || null});
  }
  return {routes:routes,unassigned:addresses.filter((a,i)=>!seen.has(i)),count:addresses.length};
}
function planRoute(input) {
  requireOwner_();
  const project=(PropertiesService.getScriptProperties().getProperty('CLOUD_PROJECT_ID')||'').trim();
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(project)) throw new Error('Configure CLOUD_PROJECT_ID in Script Properties.');
  if (!input || typeof input!=='object') throw new Error('Missing route details.');
  const date=String(input.monday||'');
  datePlus_(date,0);
  if(new Date(date+'T00:00:00Z').getUTCDay()!==1) throw new Error('Select a Monday.');
  const addresses=String(input.addresses||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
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
    if(n>=3)throw new Error('Daily pilot planning limit reached (3 runs).');
    props.setProperty(key,String(n+1));
    const from=coordinate_(origin),to=destination===origin?from:coordinate_(destination);
    const mon=shift_(date,input.monStart,input.monEnd,from,to,'Monday');
    const tue=shift_(datePlus_(date,1),input.tueStart,input.tueEnd,from,to,'Tuesday');
    if(mon.startTimeWindows[0].startTime <= new Date().toISOString())throw new Error('Choose a future Monday and start time.');
    const shipments=addresses.map((address,i)=>({label:'stop-'+i,penaltyCost:100000,deliveries:[{arrivalLocation:coordinate_(address),duration:(minutes*60)+'s'}]}));
    const monday=normalize_(optimize_(project,shipments,[mon]),addresses,[mon]);
    if(!monday.unassigned.length)return monday;
    // Strong per-stop Tuesday weighting: favor serving every stop, then Monday, then travel cost.
    // These are solver weights only, not prices or billing charges.
    const overflowShipments=shipments.map(s=>Object.assign({},s,{penaltyCost:10000000,costsPerVehicle:[0,10000]}));
    return normalize_(optimize_(project,overflowShipments,[mon,Object.assign({},tue,{fixedCost:100})]),addresses,[mon,tue]);
  } finally {lock.releaseLock();}
}
