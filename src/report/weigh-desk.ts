import {ordered,present,requireValue,sum} from '../core/input.js';
import {permissions,stationOf} from '../business/directory.js';
import {
  buildTripCase,scopeLinkage,tripFingerprint,
  type ScopeCase,TripCase
} from '../business/weigh.js';
import type {Actor,State,WeighReceiptEntry} from '../business/model.js';
import type {JournalLine} from './timeline.js';

const deskRoles=['administrator','receiving','reviewer','finance'] as const;

interface EvidenceHit {
  sequence:number;
  at:string;
  actor:string;
  hash:string;
  eventTypes:string[];
}

function receiptEvidence(history:JournalLine[]|undefined,receiptId:string){
  if (!history) return null;
  for (const line of history){
    const hit=line.events.find(e=>e.type==='weigh-receipt-received'&&e.value.id===receiptId);
    if (hit){
      return {sequence:line.sequence,at:line.at,actor:line.actor,hash:line.hash};
    }
  }
  return null;
}

function redeliveryEvidence(history:JournalLine[]|undefined,receiptId:string){
  if (!history) return [];
  const rows:EvidenceHit[]=[];
  for (const line of history){
    const hit=line.events.find(e=>e.type==='weigh-receipt-redelivered'&&e.receipt===receiptId);
    if (hit) rows.push({sequence:line.sequence,at:line.at,actor:line.actor,hash:line.hash,
      eventTypes:line.events.map(e=>e.type)});
  }
  return rows;
}

function tripJournalEvidence(history:JournalLine[]|undefined,c:TripCase){
  if (!history) return [];
  const trip=c.trip;
  const intakeIds=new Set(c.dispositions.map(d=>d.intakeId).filter((x):x is string=>x!==null));
  const clawRefs=new Set(c.dispositions.map(d=>d.id));
  const rows:EvidenceHit[]=[];
  for (const line of history){
    const related=line.events.some(e=>{
      if (e.type==='weigh-receipt-received') return e.value.station===c.station&&e.value.trip===trip;
      if (e.type==='weigh-receipt-redelivered') return e.station===c.station&&e.trip===trip;
      if (e.type==='weigh-disposition-made') return e.value.station===c.station&&e.value.trip===trip;
      if (e.type==='weigh-return-recorded') return e.value.station===c.station&&e.value.trip===trip;
      if (e.type==='allocation-portion-released') return e.station===c.station&&e.trip===trip;
      if (e.type==='intake-recorded') return intakeIds.has(e.value.id);
      return false;
    });
    if (related){
      rows.push({sequence:line.sequence,at:line.at,actor:line.actor,hash:line.hash,
        eventTypes:line.events.map(e=>e.type)});
    }
  }
  return rows.sort((a,b)=>a.sequence-b.sequence);
}

function receiptView(entry:WeighReceiptEntry,history:JournalLine[]|undefined){
  const r=entry.receipt;
  return {
    ...r,
    redeliveries:entry.redeliveries,
    evidence:receiptEvidence(history,r.id),
    redeliveryEvidence:redeliveryEvidence(history,r.id)
  };
}

function scopeView(state:State,c:TripCase,scope:ScopeCase){
  const disposition=scope.disposition;
  const explicit=disposition?.linkedIntake??disposition?.intakeId??null;
  const linkage=scopeLinkage(state,c.station,scope.station,explicit,scope.scope);
  return {
    ...scope,
    linkage:{
      intake:linkage.intake?{
        id:linkage.intake.id,batch:linkage.intake.batch,day:linkage.intake.day,
        ticket:linkage.intake.ticket,acceptedKg:linkage.intake.acceptedKg,heldKg:linkage.intake.heldKg
      }:null,
      batch:linkage.batch,certificate:linkage.certificate,releasedCertificate:linkage.releasedCertificate,
      booked:linkage.booked,occupancy:linkage.occupancy
    }
  };
}

export function weighTripView(state:State,user:Actor,station:string,trip:string,history?:JournalLine[]){
  permissions(user,[...deskRoles],station);
  stationOf(state,station);
  const c=buildTripCase(state,station,trip);
  requireValue(c.receipts.length>0,'weigh-trip','找不到该车次的磅单回执',404);
  return {
    station,trip,status:c.status,handover:c.handover,
    fingerprint:tripFingerprint(c),
    receipts:c.entries.map(e=>receiptView(e,history)),
    pendingCorrections:c.pendingCorrections.map(p=>({
      receiptId:p.receipt.id,source:p.receipt.source,receivedAt:p.receipt.receivedAt,
      missingTarget:p.missingTarget,changeScopes:p.receipt.changeScopes,reason:p.receipt.reason
    })),
    scopes:c.scopes.map(s=>scopeView(state,c,s)),
    dispositions:c.dispositions,
    evidence:tripJournalEvidence(history,c)
  };
}

export function weighReceiptView(state:State,user:Actor,id:string,history?:JournalLine[]){
  const entry=present(state.weighReceipts,id);
  permissions(user,[...deskRoles],entry.receipt.station);
  const r=receiptView(entry,history);
  const correctionTarget=r.correctionOf?state.weighReceipts.get(r.correctionOf)?.receipt??null:null;
  return {
    receipt:r,
    correctionTarget:correctionTarget?{
      id:correctionTarget.id,source:correctionTarget.source,trip:correctionTarget.trip,
      receivedAt:correctionTarget.receivedAt,contentHash:correctionTarget.contentHash
    }:null,
    casePath:`/v1/weigh-trips/${r.station}/${encodeURIComponent(r.trip)}`
  };
}

export function weighBoard(state:State,user:Actor,station:string,month:string){
  permissions(user,[...deskRoles],station);
  stationOf(state,station);
  const trips=new Map<string,TripCase>();
  for (const entry of state.weighReceipts.values()){
    const r=entry.receipt;
    if (r.station!==station||r.day.slice(0,7)!==month) continue;
    if (!trips.has(r.trip)) trips.set(r.trip,buildTripCase(state,station,r.trip));
  }
  const list=[...trips.values()].map(c=>{
    const disputed=c.scopes.filter(s=>s.status==='disputed').length;
    const pending=c.scopes.filter(s=>s.status==='pending-correction'||s.status==='single-source'||
      s.status==='disputed').length;
    const disposed=c.scopes.filter(s=>s.status==='disposed').length;
    const clawed=sum(c.dispositions.flatMap(d=>d.clawbacks.map(x=>x.kg)),'撤回冲突量');
    const pendingKg=sum(c.dispositions.flatMap(d=>d.pending.map(x=>x.kg)),'待补确认量');
    return {
      trip:c.trip,status:c.status,
      receiptCount:c.receipts.length,
      deliveryCount:c.entries.reduce((n,e)=>n+1+e.redeliveries.length,0),
      stationReceipts:c.receipts.filter(r=>r.source==='station').length,
      partnerReceipts:c.receipts.filter(r=>r.source==='partner').length,
      scopeCount:c.scopes.length,disputedScopes:disputed,pendingScopes:pending,disposedScopes:disposed,
      pendingCorrections:c.pendingCorrections.length,
      clawedBackKg:clawed,pendingConfirmationKg:pendingKg,
      latestAt:c.receipts.map(r=>r.receivedAt).sort(ordered).at(-1)??null
    };
  }).sort((a,b)=>ordered(a.trip,b.trip));
  return {
    station,month,
    totals:{
      trips:list.length,
      receipts:sum(list.map(x=>x.receiptCount),'回执数'),
      deliveries:sum(list.map(x=>x.deliveryCount),'递送次数'),
      disputedScopes:sum(list.map(x=>x.disputedScopes),'争议范围'),
      pendingScopes:sum(list.map(x=>x.pendingScopes),'待判范围'),
      disposedScopes:sum(list.map(x=>x.disposedScopes),'已处置范围'),
      clawedBackKg:sum(list.map(x=>x.clawedBackKg),'撤回冲突量'),
      pendingConfirmationKg:sum(list.map(x=>x.pendingConfirmationKg),'待补确认量')
    },
    list
  };
}

/* ---------- 财务核对清单：本期可出具独立量 vs 历史已发放待补 ---------- */

export interface FinanceRow {
  trip:string;scope:string;status:string;dispositionId:string|null;verdict:string|null;
  claims:{
    station:{receiptId:string;ticket:string;acceptedKg:number;heldKg:number;returnedKg:number;handoverAt:string}|null;
    partner:{receiptId:string;ticket:string;acceptedKg:number;heldKg:number;returnedKg:number;handoverAt:string}|null;
  };
  ruling:{acceptedKg:number;heldKg:number;returnedKg:number}|null;
  linkage:ReturnType<typeof scopeLinkage>;
  handling:{
    newIntakeId:string|null;returnId:string|null;
    clawedBackKg:number;clawbacks:Array<{allocation:string;batch:string;kg:number}>;
    pendingConfirmationKg:number;pending:Array<unknown>;
  };
  finance:{
    recognizedSignKg:number;recognizedReturnedKg:number;
    independentNewIssuableKg:number;
    issuedHistoricalKg:number;issuedHistoricalCents:number;
  };
}

export function weighFinanceChecklist(state:State,user:Actor,station:string,month:string){
  permissions(user,['finance','administrator','reviewer'],station);
  const directory=stationOf(state,station);
  const trips=new Map<string,TripCase>();
  for (const entry of state.weighReceipts.values()){
    const r=entry.receipt;
    if (r.station!==station||r.day.slice(0,7)!==month) continue;
    if (!trips.has(r.trip)) trips.set(r.trip,buildTripCase(state,station,r.trip));
  }
  const rows:FinanceRow[]=[];
  for (const c of [...trips.values()].sort((a,b)=>ordered(a.trip,b.trip))){
    for (const scope of c.scopes.sort((a,b)=>ordered(a.scope,b.scope))){
      const d=scope.disposition;
      const explicit=d?.linkedIntake??d?.intakeId??null;
      const linkage=scopeLinkage(state,station,scope.station,explicit,scope.scope);
      const clawedBackKg=sum(d?.clawbacks.map(x=>x.kg)??[],'撤回冲突量');
      const pendingKg=sum(d?.pending.map(x=>x.kg)??[],'待补确认量');
      const issuedPending=(d?.pending??[]).filter(p=>p.kind==='issued-claim'||p.kind==='issued-statement');
      const issuedHistoricalKg=sum(issuedPending.map(p=>p.kg),'已发放历史量');
      const issuedHistoricalCents=sum(issuedPending.map(p=>p.cents??0),'已发放历史金额');
      const recognizedSignKg=d?d.acceptedKg+d.heldKg:0;
      // 本期可独立出具量：处置新落成的签收（此前不在任何证书/权益链中）。
      // 已挂接站内原单的范围仍在既有证书链内，其调整走撤回/待补，不计入新增独立量。
      const independentNewIssuableKg=d&&d.intakeId?recognizedSignKg:0;
      rows.push({
        trip:c.trip,scope:scope.scope,status:scope.status,
        dispositionId:d?.id??null,verdict:d?.verdict??null,
        claims:{
          station:scope.station?{receiptId:scope.station.receiptId,ticket:scope.station.sourceTicket,
            acceptedKg:scope.station.line.acceptedKg,heldKg:scope.station.line.heldKg,
            returnedKg:scope.station.line.returnedKg,handoverAt:scope.station.handoverAt}:null,
          partner:scope.partner?{receiptId:scope.partner.receiptId,ticket:scope.partner.sourceTicket,
            acceptedKg:scope.partner.line.acceptedKg,heldKg:scope.partner.line.heldKg,
            returnedKg:scope.partner.line.returnedKg,handoverAt:scope.partner.handoverAt}:null
        },
        ruling:d?{acceptedKg:d.acceptedKg,heldKg:d.heldKg,returnedKg:d.returnedKg}:null,
        linkage,
        handling:{
          newIntakeId:d?.intakeId??null,returnId:d?.returnId??null,
          clawedBackKg,clawbacks:d?.clawbacks??[],pendingConfirmationKg:pendingKg,pending:d?.pending??[]
        },
        finance:{
          recognizedSignKg,recognizedReturnedKg:d?.returnedKg??0,
          independentNewIssuableKg,issuedHistoricalKg,issuedHistoricalCents
        }
      });
    }
  }
  const disposed=rows.filter(r=>r.dispositionId!==null);
  const newIntakes=disposed.filter(r=>r.handling.newIntakeId).map(r=>({
    intakeId:r.handling.newIntakeId,trip:r.trip,scope:r.scope,
    batch:r.linkage.batch??state.weighDispositions.get(r.dispositionId!)?.linkedBatch??null,
    kg:r.finance.independentNewIssuableKg
  }));
  const touchedBatches=new Set(disposed.map(r=>r.linkage.batch).filter((x):x is string=>x!==null));
  const chainTotals=[...touchedBatches].map(batchId=>{
    const entry=state.batches.get(batchId);
    if (!entry) return null;
    const certId=entry.releasedCertificate??entry.certificate;
    const cert=certId?state.certificates.get(certId)?.source:null;
    let reservedKg=0;let claimedKg=0;
    for (const hold of state.allocations.values()){
      if (hold.releasedNote!==null) continue;
      const line=hold.allocation.items.find(i=>i.batch===batchId);
      if (!line) continue;
      if (hold.claim) claimedKg+=line.kg;else reservedKg+=line.kg;
    }
    return {batch:batchId,certificate:certId,releasedKg:cert?.acceptedKg??0,reservedKg,claimedKg};
  }).filter((x):x is NonNullable<typeof x>=>x!==null);
  return {
    station,month,currency:directory.currency,
    explanation:'independentNewIssuableKg 为本次归并处置新落成、本期可独立办理证书与出具的签收量；' +
      '已进入既有证书/占用/发放链的争议只做冲突部分撤回或历史原样保留加待补确认。',
    totals:{
      tripCount:trips.size,scopeCount:rows.length,disposedScopes:disposed.length,
      openScopes:rows.length-disposed.length,
      recognizedSignKg:sum(disposed.map(r=>r.finance.recognizedSignKg),'裁决认可签收'),
      recognizedReturnedKg:sum(disposed.map(r=>r.finance.recognizedReturnedKg),'裁决退回'),
      independentNewIssuableKg:sum(rows.map(r=>r.finance.independentNewIssuableKg),'本期可独立出具量'),
      clawedBackKg:sum(disposed.flatMap(r=>r.handling.clawbacks.map(x=>x.kg)),'撤回冲突占用'),
      pendingConfirmationKg:sum(rows.map(r=>r.handling.pendingConfirmationKg),'待补确认量'),
      issuedHistoricalKg:sum(rows.map(r=>r.finance.issuedHistoricalKg),'已发放历史量'),
      issuedHistoricalCents:sum(rows.map(r=>r.finance.issuedHistoricalCents),'已发放历史金额')
    },
    newIntakes,chainTotals,rows
  };
}
