import {digest} from '../core/canonical.js';
import {
  day,distinct,fields,integer,label,moment,ordered,pattern,ref,requireValue,vector
} from '../core/input.js';
import {ensureOpen,permissions,stationOf} from './directory.js';
import {measures} from './supply.js';
import type {
  Context, Event, Intake, State, WeighDisposition, WeighLine, WeighReceipt,
  WeighReceiptEntry, WeighReturn, WeighSource, WeighVerdict
} from './model.js';
import {weighSources,weighVerdicts} from './model.js';

const MAX_QTY=100_000_000;

interface ReceiptCore {
  id:string;
  source:WeighSource;
  station:string;
  trip:string;
  sourceTicket:string;
  credential:string;
  day:string;
  handoverAt:string;
  correctionOf:string|null;
  changeScopes:string[];
  reason:string;
  lines:WeighLine[];
}

function parseReceipt(raw:unknown,now:string):ReceiptCore {
  const v=fields(raw,[
    'id','source','station','trip','sourceTicket','credential','day','handoverAt','lines'
  ],['correctionOf','changeScopes','reason']);
  const id=ref(v.id,'回执编号');
  const source=selectedSource(v.source);
  const station=ref(v.station,'站点');
  const trip=ref(v.trip,'车次号');
  const sourceTicket=label(v.sourceTicket,'来源磅单号',80);
  const credential=label(v.credential,'来源凭据',160);
  const businessDay=day(v.day);
  const handoverAt=moment(v.handoverAt,'交接时刻');
  requireValue(businessDay<=now.slice(0,10),'weigh-day','业务日不能晚于登记日');
  requireValue(Date.parse(handoverAt)<=Date.parse(now),'weigh-handover','交接时刻不能晚于登记时刻');
  const lines=vector(v.lines,1,50,rawLine=>{
    const item=fields(rawLine,['scope','acceptedKg','heldKg','returnedKg'],['note']);
    const line:WeighLine={
      scope:ref(item.scope,'范围编号'),
      acceptedKg:integer(item.acceptedKg,0,MAX_QTY,'签收量'),
      heldKg:integer(item.heldKg,0,MAX_QTY,'暂挂量'),
      returnedKg:integer(item.returnedKg,0,MAX_QTY,'退回量'),
      note:optionalText(item.note,'明细说明',200)
    };
    requireValue(line.acceptedKg+line.heldKg+line.returnedKg>0,'weigh-line-blank',
      '范围 '+line.scope+' 至少要有签收、暂挂或退回数量');
    return line;
  });
  distinct(lines,line=>line.scope);
  lines.sort((a,b)=>ordered(a.scope,b.scope));
  const correctionOf=v.correctionOf===null||v.correctionOf===undefined?null:ref(v.correctionOf,'原回执编号');
  const changeScopes=v.changeScopes===undefined?[]:distinct(
    vector(v.changeScopes,0,50,x=>ref(x,'改动范围')),x=>x);
  const reason=optionalText(v.reason,'订正或交接说明',400);
  if (correctionOf!==null){
    requireValue(correctionOf!==id,'weigh-correction-self','订正不能指向自己');
    requireValue(changeScopes.length>0,'weigh-change-scopes','订正必须指出改动范围');
    const own=new Set(lines.map(line=>line.scope));
    requireValue(changeScopes.length===own.size&&changeScopes.every(scope=>own.has(scope)),
      'weigh-change-scope','改动范围必须与订正明细一一对应',422);
  }
  return {
    id,source,station,trip,sourceTicket,credential,day:businessDay,handoverAt,
    correctionOf,changeScopes,reason,lines
  };
}

function selectedSource(raw:unknown):WeighSource{
  requireValue(typeof raw==='string'&&weighSources.some(x=>x===raw),'choice','不支持的回执来源路径',400);
  return raw as WeighSource;
}
function optionalText(raw:unknown,field:string,length:number){
  if (raw===undefined||raw===null||raw==='') return '';
  return label(raw,field,length);
}
function selectedVerdict(raw:unknown):WeighVerdict{
  requireValue(typeof raw==='string'&&weighVerdicts.some(x=>x===raw),'choice','不支持的处置结论',422);
  return raw as WeighVerdict;
}

export function receiveWeighReceipt(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const core=parseReceipt(raw,at);
  permissions(actor,['receiving','administrator'],core.station);
  stationOf(state,core.station);
  const contentHash=digest(core);
  const existing=state.weighReceipts.get(core.id);
  if (existing){
    const old=existing.receipt;
    requireValue(old.source===core.source&&old.station===core.station&&old.trip===core.trip&&
      old.contentHash===contentHash,
    'weigh-receipt-changed','同一回执编号递送了不同内容；订正请使用新回执编号并指向原回执',409);
    return [{
      type:'weigh-receipt-redelivered',receipt:core.id,station:core.station,trip:core.trip,at,by:actor.id
    }];
  }
  if (core.correctionOf!==null){
    const targetEntry=state.weighReceipts.get(core.correctionOf);
    if (targetEntry){
      const target=targetEntry.receipt;
      requireValue(target.source===core.source&&target.station===core.station&&target.trip===core.trip,
        'weigh-correction-scope','订正必须指向同一来源路径、站点和车次的原回执',409);
      requireValue(target.correctionOf===null,'weigh-correction-chain','订正只能指向原始回执',409);
      for (const scope of core.changeScopes){
        requireValue(target.lines.some(line=>line.scope===scope),
          'weigh-change-scope','改动范围不在原回执中：'+scope,409);
      }
    }
    // 原回执尚未到达时允许先收订正：投影保持等待证据，不参与比较。
  }
  const receipt:WeighReceipt={...core,receivedAt:at,by:actor.id,contentHash};
  return [{type:'weigh-receipt-received',value:receipt}];
}

/* ---------- 归并投影：纯读模型，重启重放后一致 ---------- */

export interface EffectiveClaim {
  receiptId:string;
  sourceTicket:string;
  credential:string;
  day:string;
  handoverAt:string;
  line:WeighLine;
  chain:string[];
  corrected:boolean;
  receivedAt:string;
  by:string;
  redeliveries:number;
}
export interface QuantityDifference {
  field:'acceptedKg'|'heldKg'|'returnedKg';
  station:number;
  partner:number;
  delta:number;
}
export interface PendingClaim {
  receiptId:string;
  reason:string;
  line:WeighLine;
  missingTarget:string;
}
export interface ScopeCase {
  scope:string;
  status:'matched'|'disputed'|'single-source'|'pending-correction'|'disposed';
  station:EffectiveClaim|null;
  partner:EffectiveClaim|null;
  pendingClaims:PendingClaim[];
  differences:QuantityDifference[];
  quantityMatch:boolean;
  handoverMatch:boolean|null;
  disposition:WeighDisposition|null;
}
export interface TripCase {
  station:string;
  trip:string;
  receipts:WeighReceipt[];
  entries:WeighReceiptEntry[];
  pendingCorrections:Array<{receipt:WeighReceipt;missingTarget:string}>;
  scopes:ScopeCase[];
  dispositions:WeighDisposition[];
  status:'awaiting-evidence'|'awaiting-counterpart'|'comparable'|'partially-resolved'|'resolved';
  handover:{station:string|null;partner:string|null;match:boolean|null};
}

function receiptsOfTrip(state:State,station:string,trip:string):WeighReceiptEntry[]{
  return [...state.weighReceipts.values()]
    .filter(entry=>entry.receipt.station===station&&entry.receipt.trip===trip);
}

function effectiveForSource(entries:WeighReceiptEntry[],source:WeighSource){
  const own=entries.filter(entry=>entry.receipt.source===source);
  const effective=new Map<string,{claim:EffectiveClaim}>();
  // 原件先入版，按到达顺序（Map 插入顺序即日志顺序）。
  for (const entry of own){
    const r=entry.receipt;
    if (r.correctionOf!==null) continue;
    for (const line of r.lines){
      effective.set(line.scope,{claim:toClaim(entry,r,line,[r.id],false)});
    }
  }
  const pending:PendingClaim[]=[];
  for (const entry of own){
    const r=entry.receipt;
    if (r.correctionOf===null) continue;
    const target=entries.some(e=>e.receipt.id===r.correctionOf);
    if (!target){
      for (const line of r.lines){
        pending.push({receiptId:r.id,reason:r.reason,line,missingTarget:r.correctionOf});
      }
      continue;
    }
    for (const line of r.lines){
      const previous=effective.get(line.scope);
      const chain=[...(previous?.claim.chain??[r.correctionOf]),r.id];
      effective.set(line.scope,{claim:toClaim(entry,r,line,chain,true)});
    }
  }
  return {effective,pending};
}

function toClaim(entry:WeighReceiptEntry,r:WeighReceipt,line:WeighLine,chain:string[],corrected:boolean):EffectiveClaim{
  return {
    receiptId:r.id,sourceTicket:r.sourceTicket,credential:r.credential,day:r.day,
    handoverAt:r.handoverAt,line:{...line},chain,corrected,receivedAt:r.receivedAt,by:r.by,
    redeliveries:entry.redeliveries.length
  };
}

export function buildTripCase(state:State,station:string,trip:string):TripCase{
  const entries=receiptsOfTrip(state,station,trip).sort((a,b)=>
    ordered(a.receipt.receivedAt,b.receipt.receivedAt)||ordered(a.receipt.id,b.receipt.id));
  const stationSide=effectiveForSource(entries,'station');
  const partnerSide=effectiveForSource(entries,'partner');
  const dispositions=[...state.weighDispositions.values()]
    .filter(d=>d.station===station&&d.trip===trip)
    .sort((a,b)=>ordered(a.id,b.id));
  const byScope=new Map(dispositions.map(d=>[d.scope,d]));
  const scopes=new Set<string>();
  for (const entry of entries) for (const line of entry.receipt.lines) scopes.add(line.scope);
  const pendingCorrections=entries
    .filter(e=>e.receipt.correctionOf!==null&&!entries.some(x=>x.receipt.id===e.receipt.correctionOf))
    .map(e=>({receipt:e.receipt,missingTarget:e.receipt.correctionOf!}));
  const scopeCases:ScopeCase[]=[...scopes].sort(ordered).map(scope=>{
    const stationClaim=stationSide.effective.get(scope)?.claim??null;
    const partnerClaim=partnerSide.effective.get(scope)?.claim??null;
    const pendingClaims=[...stationSide.pending,...partnerSide.pending].filter(p=>p.line.scope===scope);
    const differences:QuantityDifference[]=[];
    if (stationClaim&&partnerClaim){
      for (const field of ['acceptedKg','heldKg','returnedKg'] as const){
        const sv=stationClaim.line[field];
        const pv=partnerClaim.line[field];
        if (sv!==pv) differences.push({field,station:sv,partner:pv,delta:pv-sv});
      }
    }
    const quantityMatch=!!stationClaim&&!!partnerClaim&&differences.length===0;
    const handoverMatch=stationClaim&&partnerClaim?stationClaim.handoverAt===partnerClaim.handoverAt:null;
    const disposition=byScope.get(scope)??null;
    let status:ScopeCase['status'];
    if (disposition) status='disposed';
    else if (quantityMatch) status='matched';
    else if (stationClaim&&partnerClaim) status='disputed';
    else if (stationClaim||partnerClaim) status='single-source';
    else status='pending-correction';
    return {scope,status,station:stationClaim,partner:partnerClaim,pendingClaims,
      differences,quantityMatch,handoverMatch,disposition};
  });
  const handover={
    station:scopeCases.find(s=>s.station)?.station?.handoverAt??null,
    partner:scopeCases.find(s=>s.partner)?.partner?.handoverAt??null,
    match:scopeCases.some(s=>s.handoverMatch===false)?false:
      scopeCases.some(s=>s.handoverMatch===true)?true:null
  };
  let status:TripCase['status'];
  if (scopes.size>0&&scopeCases.every(s=>s.disposition)) status='resolved';
  else if (dispositions.length>0) status='partially-resolved';
  else if (pendingCorrections.length>0||scopeCases.some(s=>s.status==='pending-correction')) status='awaiting-evidence';
  else if (!scopeCases.some(s=>s.station)||!scopeCases.some(s=>s.partner)) status='awaiting-counterpart';
  else status='comparable';
  return {
    station,trip,receipts:entries.map(e=>e.receipt),entries,pendingCorrections,
    scopes:scopeCases,dispositions,status,handover
  };
}

export function tripFingerprint(c:TripCase):string{
  return digest({
    station:c.station,trip:c.trip,status:c.status,
    scopes:c.scopes.map(s=>({
      scope:s.scope,status:s.status,quantityMatch:s.quantityMatch,handoverMatch:s.handoverMatch,
      station:s.station?{receipt:s.station.receiptId,chain:s.station.chain,line:s.station.line}:null,
      partner:s.partner?{receipt:s.partner.receiptId,chain:s.partner.chain,line:s.partner.line}:null,
      pending:s.pendingClaims.map(p=>({receipt:p.receiptId,line:p.line})),
      disposition:s.disposition?{id:s.disposition.id,accepted:s.disposition.acceptedKg,
        held:s.disposition.heldKg,returned:s.disposition.returnedKg}:null
    })),
    dispositions:c.dispositions.map(d=>d.id)
  });
}

/* ---------- 实际占用与发放归属 ---------- */

export interface OccupancyRow {
  allocation:string;
  batch:string;
  kg:number;
  certificate:string|null;
  state:'reserved'|'issued'|'released';
  claim:string|null;
  customer:string|null;
  statement:string|null;
  centsPerKg:number|null;
}
export interface ScopeLinkage {
  intake:Intake|null;
  batch:string|null;
  certificate:string|null;
  releasedCertificate:string|null;
  booked:{acceptedKg:number;heldKg:number}|null;
  occupancy:OccupancyRow[];
}

export function findIntakeByTicket(state:State,station:string,ticket:string):Intake|null{
  for (const entry of state.batches.values()){
    if (entry.batch.station!==station) continue;
    const found=entry.intakes.find(i=>i.ticket===ticket);
    if (found) return found;
  }
  return null;
}

/** 处置新建的签收按范围编号归属；同一来源磅单含多个范围时，不能跨范围认领对方的签收。 */
function weighIntakeScope(state:State):Map<string,string>{
  const map=new Map<string,string>();
  for (const d of state.weighDispositions.values()){
    if (d.intakeId) map.set(d.intakeId,d.scope);
  }
  return map;
}

export function scopeLinkage(state:State,station:string,claim:EffectiveClaim|null,
  explicitIntake:string|null,scope?:string):ScopeLinkage{
  let intake:Intake|null=null;
  if (explicitIntake){
    for (const entry of state.batches.values()){
      const found=entry.intakes.find(i=>i.id===explicitIntake);
      if (found){intake=found;break;}
    }
    requireValue(intake,'weigh-intake','找不到关联的站内签收记录',404);
    requireValue(intake.station===station,'weigh-intake-station','关联签收不属于该车次站点',409);
  } else if (claim){
    const weighScopes=weighIntakeScope(state);
    for (const entry of state.batches.values()){
      if (entry.batch.station!==station) continue;
      const found=entry.intakes.find(i=>{
        if (i.ticket!==claim.sourceTicket) return false;
        const ownerScope=weighScopes.get(i.id);
        // 别的范围经归并处置新建的签收不算本范围的站内原单
        return ownerScope===undefined||ownerScope===scope;
      });
      if (found){intake=found;break;}
    }
  }
  if (!intake) return {intake:null,batch:null,certificate:null,releasedCertificate:null,booked:null,occupancy:[]};
  const batchEntry=state.batches.get(intake.batch);
  requireValue(batchEntry,'weigh-batch','签收关联的批次不存在',500);
  const occupancy:OccupancyRow[]=[];
  for (const hold of state.allocations.values()){
    const item=hold.allocation.items.find(line=>line.batch===intake!.batch);
    if (!item) continue;
    const claimId=hold.claim;
    const claimRow=claimId?state.claims.get(claimId):null;
    const statement=claimRow?[...state.statements.values()]
      .find(e=>e.statement.lines.some(line=>line.claim===claimRow.id))?.statement:null;
    occupancy.push({
      allocation:hold.allocation.id,batch:intake.batch,kg:item.kg,
      certificate:item.certificate,
      state:hold.releasedNote?'released':claimId?'issued':'reserved',
      claim:claimId,customer:claimRow?.customer??null,statement:statement?.id??null,
      centsPerKg:claimRow?.centsPerKilogram??null
    });
  }
  occupancy.sort((a,b)=>ordered(a.allocation,b.allocation));
  return {
    intake,batch:intake.batch,certificate:batchEntry.certificate,
    releasedCertificate:batchEntry.releasedCertificate,
    booked:{acceptedKg:intake.acceptedKg,heldKg:intake.heldKg},occupancy
  };
}

/* ---------- 审核员处置 ---------- */

interface DispositionInput {
  id:string; station:string; trip:string; scope:string; verdict:WeighVerdict;
  acceptedKg:number; heldKg:number; returnedKg:number; note:string;
  intake?:string; batch?:string; ticket?:string; day?:string;
}

function parseDisposition(raw:unknown):DispositionInput{
  const v=fields(raw,['id','station','trip','scope','verdict','acceptedKg','heldKg','returnedKg','note'],
    ['intake','batch','ticket','day']);
  return {
    id:pattern(v.id,/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/,'处置编号'),
    station:ref(v.station,'站点'),
    trip:ref(v.trip,'车次号'),
    scope:ref(v.scope,'范围编号'),
    verdict:selectedVerdict(v.verdict),
    acceptedKg:integer(v.acceptedKg,0,MAX_QTY,'裁决签收量'),
    heldKg:integer(v.heldKg,0,MAX_QTY,'裁决暂挂量'),
    returnedKg:integer(v.returnedKg,0,MAX_QTY,'裁决退回量'),
    note:label(v.note,'处置依据',400),
    intake:v.intake===undefined?undefined:ref(v.intake,'关联签收编号'),
    batch:v.batch===undefined?undefined:ref(v.batch,'供给批次'),
    ticket:v.ticket===undefined?undefined:label(v.ticket,'裁决磅单号',80),
    day:v.day===undefined?undefined:day(v.day)
  };
}

export function disposeWeighScope(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const input=parseDisposition(raw);
  permissions(actor,['reviewer','administrator'],input.station);
  stationOf(state,input.station);
  requireValue(input.acceptedKg+input.heldKg+input.returnedKg>0,'weigh-ruling-blank',
    '裁决数量合计必须大于零',422);
  requireValue(!state.weighDispositions.has(input.id),'weigh-disposition-exists','处置编号已存在',409);
  const test=buildTripCase(state,input.station,input.trip);
  const scope=test.scopes.find(s=>s.scope===input.scope);
  requireValue(scope,'weigh-scope','该车次没有这个范围的回执',404);
  requireValue(!scope.disposition,'weigh-scope-disposed','该范围已经处置；后续证据只留痕，不会自动改判或恢复',409);
  requireValue(scope.station||scope.partner,'weigh-evidence','证据未齐：订正指向的原回执尚未到齐',409);

  const evidence=[...new Set([
    ...(scope.station?.chain??[]),...(scope.partner?.chain??[])
  ])].sort(ordered);
  const linkage=scopeLinkage(state,input.station,scope.station,input.intake??null,input.scope);
  const ruledSign=input.acceptedKg+input.heldKg;
  const events:Event[]=[];
  const clawbacks:WeighDisposition['clawbacks']=[];
  const pending:WeighDisposition['pending']=[];
  let intakeId:string|null=null;
  let returnId:string|null=null;
  const inheritedBatch=test.dispositions.map(d=>d.linkedBatch).find((b):b is string=>b!==null)??null;
  const resolvedBatch=input.batch??inheritedBatch;

  if (linkage.intake){
    // 站内原单已进入签收/证书链：不重开签收，只按裁决处理冲突差额。
    const bookedSign=linkage.booked!.acceptedKg+linkage.booked!.heldKg;
    const conflictKg=Math.max(0,bookedSign-ruledSign);
    let remaining=conflictKg;
    // 先撤回仍可撤回的占用（未发放的预约），且只处理冲突部分。
    for (const row of linkage.occupancy.filter(r=>r.state==='reserved')){
      if (remaining<=0) break;
      const kg=Math.min(remaining,row.kg);
      if (kg<=0) continue;
      clawbacks.push({allocation:row.allocation,batch:row.batch,kg});
      events.push({
        type:'allocation-portion-released',allocation:row.allocation,batch:row.batch,kg,
        reason:`车次 ${input.trip} 范围 ${input.scope} 裁决确认的冲突量撤回`,ref:input.id,
        station:input.station,trip:input.trip
      });
      remaining-=kg;
    }
    // 已发放凭证或已出具材料按历史原样保留，差额转待补确认。
    for (const row of linkage.occupancy.filter(r=>r.state==='issued')){
      if (remaining<=0) break;
      const kg=Math.min(remaining,row.kg);
      if (kg<=0||!row.claim) continue;
      pending.push({
        id:`pend-${input.id}-${pending.length+1}`,disposition:input.id,station:input.station,
        trip:input.trip,scope:input.scope,kg,
        kind:row.statement?'issued-statement':'issued-claim',
        batch:row.batch,certificate:row.certificate,allocation:row.allocation,claim:row.claim,
        statement:row.statement,customer:row.customer,cents:row.centsPerKg===null?null:kg*row.centsPerKg,
        note:`争议范围 ${kg}kg 已发放给客户${row.statement?'并已出具账单 '+row.statement:''}，历史材料保留，待补确认`
      });
      remaining-=kg;
    }
    if (remaining>0){
      pending.push({
        id:`pend-${input.id}-${pending.length+1}`,disposition:input.id,station:input.station,
        trip:input.trip,scope:input.scope,kg:remaining,kind:'certificate-beyond-ruling',
        batch:linkage.batch,certificate:linkage.releasedCertificate??linkage.certificate,
        allocation:null,claim:null,statement:null,customer:null,cents:null,
        note:`裁决认可量低于已进入证书链的数量 ${remaining}kg，证书与历史权益保持原样，需补证或更正`
      });
    }
    if (input.returnedKg>0){
      returnId=`ret-wd-${input.id}`;
      const record:WeighReturn={
        id:returnId,disposition:input.id,station:input.station,trip:input.trip,scope:input.scope,
        batch:linkage.batch,intake:linkage.intake.id,kg:input.returnedKg,reason:input.note,
        recordedAt:at,by:actor.id,evidence
      };
      events.push({type:'weigh-return-recorded',value:record});
    }
    const disposition:WeighDisposition={
      id:input.id,station:input.station,trip:input.trip,scope:input.scope,verdict:input.verdict,
      acceptedKg:input.acceptedKg,heldKg:input.heldKg,returnedKg:input.returnedKg,note:input.note,
      by:actor.id,at,evidence,conflictKg,linkedIntake:linkage.intake.id,linkedBatch:linkage.batch,
      intakeId:null,returnId,clawbacks,pending
    };
    events.unshift({type:'weigh-disposition-made',value:disposition});
    return events;
  }

  // 尚未进入台账的范围：裁决签收/暂挂部分原子地落成正式磅单签收。
  if (ruledSign>0){
    requireValue(resolvedBatch!==null,'weigh-batch','首次归并处置须指定供给批次',422);
    const batchId=ref(resolvedBatch,'供给批次');
    const batchEntry=state.batches.get(batchId);
    requireValue(batchEntry!==undefined,'not-found','找不到记录：'+batchId,404);
    const {batch}=batchEntry;
    requireValue(batch.station===input.station,'weigh-batch-station','批次不属于该车次站点',409);
    ensureOpen(state,batch.station,batch.month);
    const stationDirectory=stationOf(state,batch.station);
    requireValue(!batchEntry.certificate,'intake-frozen','证书登记后签收已冻结，争议应走占用核对',409);
    const dayValue=input.day??scope.station?.day??scope.partner?.day;
    requireValue(dayValue!==undefined,'weigh-day','处置签收须给出业务日');
    const businessDay=day(dayValue);
    requireValue(businessDay.slice(0,7)===batch.month&&businessDay>=stationDirectory.opened&&
      businessDay<=at.slice(0,10),'intake-date','签收日期须为已发生的本站业务日');
    let ticketText:string;
    if (input.ticket!==undefined){
      ticketText=label(input.ticket,'裁决磅单号',80);
    } else {
      const base=scope.station?.sourceTicket??scope.partner?.sourceTicket;
      requireValue(base!==undefined,'weigh-ticket','处置签收须给出磅单号');
      ticketText=findIntakeByTicket(state,input.station,base)!==null?`${base}-${input.scope}`:base;
      ticketText=label(ticketText,'裁决磅单号',80);
    }
    intakeId=`int-wd-${input.id}`;
    const intake:Intake={
      id:intakeId,batch:batch.id,station:batch.station,day:businessDay,
      acceptedKg:input.acceptedKg,heldKg:input.heldKg,ticket:ticketText
    };
    requireValue(intake.acceptedKg<=batch.expectedKg&&intake.heldKg<=batch.expectedKg,
      'intake-quantity','裁决数量超过采购计划单项上限',422);
    for (const other of state.batches.values()){
      requireValue(!other.intakes.some(i=>i.id===intake.id||
        (i.station===intake.station&&i.ticket===intake.ticket)),'intake-duplicate',
        '签收编号或本站磅单已用',409);
    }
    const current=measures(batchEntry);
    requireValue(current.accepted+current.held+intake.acceptedKg+intake.heldKg<=batch.expectedKg,
      'intake-quantity','签收和暂挂累计超过采购计划',409);
    events.push({type:'intake-recorded',value:intake});
  }
  if (input.returnedKg>0){
    returnId=`ret-wd-${input.id}`;
    const record:WeighReturn={
      id:returnId,disposition:input.id,station:input.station,trip:input.trip,scope:input.scope,
      batch:resolvedBatch,intake:intakeId,kg:input.returnedKg,reason:input.note,
      recordedAt:at,by:actor.id,evidence
    };
    events.push({type:'weigh-return-recorded',value:record});
  }
  const disposition:WeighDisposition={
    id:input.id,station:input.station,trip:input.trip,scope:input.scope,verdict:input.verdict,
    acceptedKg:input.acceptedKg,heldKg:input.heldKg,returnedKg:input.returnedKg,note:input.note,
    by:actor.id,at,evidence,conflictKg:0,linkedIntake:null,linkedBatch:resolvedBatch,
    intakeId,returnId,clawbacks,pending
  };
  events.unshift({type:'weigh-disposition-made',value:disposition});
  return events;
}
