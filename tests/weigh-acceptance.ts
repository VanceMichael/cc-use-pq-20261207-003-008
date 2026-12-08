import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {AddressInfo} from 'node:net';
import {once} from 'node:events';
import {Journal} from '../src/journal/storage.js';
import {service} from '../src/http/service.js';
import {directory} from '../src/http/auth.js';
import {agreement,batch,certificate,hold,intake,request,station,tokens} from './helpers.js';

const dir=mkdtempSync(join(tmpdir(),'weigh-acceptance-'));
const file=join(dir,'office.sqlite');
const users=directory(JSON.parse(readFileSync('fixtures/operators.json','utf8')));
let session:ReturnType<typeof service>|undefined;
let journal:Journal|undefined;
let origin='';
let next=0;

async function open(){
  journal=new Journal(file,()=>'2026-04-20T08:00:00.000Z');
  session=service(journal,users);
  session.listen(0,'127.0.0.1');
  await once(session,'listening');
  origin='http://127.0.0.1:'+(session.address() as AddressInfo).port;
}
async function close(){
  if (session){
    const finished=once(session,'close');
    session.close();
    await finished;
    session=undefined;
  }
  if (journal){journal.close();journal=undefined;}
}
async function get(path:string,identity:string,status=200){
  const res=await fetch(origin+path,{headers:{authorization:'Bearer '+tokens[identity]}});
  const body=await res.json();
  assert.equal(res.status,status,JSON.stringify(body));
  return body as Record<string,any>;
}
async function post(identity:string,name:string,body:unknown,key?:string,expected=201){
  const res=await fetch(origin+'/v1/commands',{
    method:'POST',
    headers:{
      authorization:'Bearer '+tokens[identity],
      'content-type':'application/json',
      'idempotency-key':key??'wa-write-'+(++next)
    },
    body:JSON.stringify({name,body})
  });
  const result=await res.json();
  assert.equal(res.status,expected,JSON.stringify(result));
  return result as Record<string,any>;
}

const handover='2026-04-12T09:00:00.000Z';
function wr(id:string,source:'station'|'partner',trip:string,overrides:Record<string,unknown>={}){
  return {
    id,source,station:'east',trip,sourceTicket:'TKT-'+id,credential:'CRED-'+id,
    day:'2026-04-12',handoverAt:handover,correctionOf:null,changeScopes:[],reason:'',
    lines:[{scope:'load',acceptedKg:700,heldKg:0,returnedKg:0,note:''}],
    ...overrides
  };
}

try {
  await open();
  assert.equal((await fetch(origin+'/health')).ok,true);
  const denied=await fetch(origin+'/v1/weigh-board/east?month=2026-04');
  assert.equal(denied.status,401);

  await post('admin','add-station',station);
  await post('admin','add-agreement',agreement);

  /* 场景一：订正先于原件，证据等齐后归并、批准 */
  const earlyCorrection=wr('wa-pt-corr-1','partner','WA1',{
    sourceTicket:'WA1-PT-01',credential:'PARTNER-SEAL-77',
    correctionOf:'wa-pt-orig-1',changeScopes:['load'],reason:'订正：退回20kg',
    lines:[{scope:'load',acceptedKg:740,heldKg:0,returnedKg:20,note:'订正'}]
  });
  await post('recv','receive-weigh-receipt',earlyCorrection,'wa1-key-corr');
  const waiting=await get('/v1/weigh-trips/east/WA1','review');
  assert.equal(waiting.data.status,'awaiting-evidence');
  assert.equal(waiting.data.pendingCorrections.length,1);
  await post('review','dispose-weigh-scope',{
    id:'wa1-disp',station:'east',trip:'WA1',scope:'load',verdict:'agreed',
    acceptedKg:740,heldKg:0,returnedKg:20,note:'证据未齐应拒绝'
  },'wa1-key-early-disp',409);

  await post('recv','receive-weigh-receipt',wr('wa-pt-orig-1','partner','WA1',{
    sourceTicket:'WA1-PT-01',credential:'PARTNER-SEAL-77',
    lines:[{scope:'load',acceptedKg:760,heldKg:0,returnedKg:0,note:'合作方原件'}]
  }),'wa1-key-orig');
  await post('recv','receive-weigh-receipt',wr('wa-st-1','station','WA1',{
    sourceTicket:'WA1-ST-01',credential:'EAST-SEAL-07',
    lines:[{scope:'load',acceptedKg:740,heldKg:0,returnedKg:20,note:''}]
  }),'wa1-key-st');
  const merged=await get('/v1/weigh-trips/east/WA1','review');
  assert.equal(merged.data.scopes[0].status,'matched');
  await post('recv','instruct-batch',batch('wa1'));
  await post('review','dispose-weigh-scope',{
    id:'wa1-disp',station:'east',trip:'WA1',scope:'load',verdict:'agreed',
    acceptedKg:740,heldKg:0,returnedKg:20,note:'两路一致（含订正链）',batch:'wa1'
  },'wa1-key-disp');
  const resolved=await get('/v1/weigh-trips/east/WA1','review');
  assert.equal(resolved.data.status,'resolved');
  assert.equal(resolved.data.scopes[0].linkage.intake.ticket,'WA1-ST-01');
  assert.equal(resolved.data.scopes[0].linkage.intake.acceptedKg,740);
  const receiptTrace=await get('/v1/weigh-receipts/wa-pt-corr-1','review');
  assert.equal(receiptTrace.data.receipt.correctionOf,'wa-pt-orig-1');
  assert.equal(receiptTrace.data.correctionTarget.id,'wa-pt-orig-1');
  const wa1Timeline=await get('/v1/timeline/weigh-trip/WA1','review');
  assert.ok(wa1Timeline.data.events.some((line:any)=>line.events.some((e:any)=>e.type==='weigh-return-recorded')));

  /* 场景二：重复重发同一内容 */
  const dup=wr('wa-st-2','station','WA2',{
    sourceTicket:'WA2-ST-01',credential:'EAST-SEAL-02',
    lines:[{scope:'load',acceptedKg:500,heldKg:0,returnedKg:0,note:''}]
  });
  const first=await post('recv','receive-weigh-receipt',dup,'wa2-key-1',201);
  const resend=await post('recv','receive-weigh-receipt',structuredClone(dup),'wa2-key-2',201);
  assert.deepEqual(resend.eventTypes,['weigh-receipt-redelivered']);
  const replay=await post('recv','receive-weigh-receipt',dup,'wa2-key-1',200);
  assert.equal(replay.repeated,true);
  assert.equal(replay.hash,first.hash);
  const dupView=await get('/v1/weigh-trips/east/WA2','recv');
  assert.equal(dupView.data.receipts.length,1);
  assert.equal(dupView.data.receipts[0].redeliveries.length,1);
  const board=await get('/v1/weigh-board/east?month=2026-04','recv');
  const wa2Board=board.data.list.find((r:any)=>r.trip==='WA2');
  assert.equal(wa2Board.receiptCount,1);
  assert.equal(wa2Board.deliveryCount,2);

  /* 场景三：已有占用的争议随后明确，观察放行量与财务清单变化 */
  await post('recv','instruct-batch',batch('wa3',{expectedKg:1000}));
  await post('recv','record-intake',intake('wa3',{id:'int-wa3',day:'2026-04-12',
    acceptedKg:700,heldKg:0,ticket:'WT-WA3-ST'}));
  await post('recv','file-certificate',certificate('wa3',{acceptedKg:700}));
  await post('review','check-certificate',{certificate:'cert-wa3',outcome:'approve',note:'核对'});
  await post('recv','release-batch',{batch:'wa3'});
  await post('buyer','place-demand',request);
  await post('planner','reserve-allocation',{id:'hold-wa3',demand:'need',items:[{batch:'wa3',kg:450}]});

  const batchBefore=await get('/v1/batches/wa3','finance');
  const releaseBefore={
    releasedKg:batchBefore.data.balance.releasedKg,
    reservedKg:batchBefore.data.balance.reservedKg,
    claimedKg:batchBefore.data.balance.claimedKg,
    freeKg:batchBefore.data.balance.freeKg
  };
  const finBefore=await get('/v1/weigh-finance/east?month=2026-04','finance');
  assert.equal(finBefore.data.rows.some((r:any)=>r.trip==='WA3'),false);

  await post('recv','receive-weigh-receipt',wr('wa-st-3','station','WA3',{
    sourceTicket:'WT-WA3-ST',credential:'EAST-SEAL-03',
    lines:[{scope:'load',acceptedKg:700,heldKg:0,returnedKg:0,note:''}]
  }),'wa3-key-st');
  await post('recv','receive-weigh-receipt',wr('wa-pt-3','partner','WA3',{
    sourceTicket:'WA3-PT-09',credential:'PARTNER-SEAL-09',
    handoverAt:'2026-04-12T09:40:00.000Z',
    lines:[{scope:'load',acceptedKg:680,heldKg:0,returnedKg:20,note:'交接短少'}]
  }),'wa3-key-pt');
  const disputed=await get('/v1/weigh-trips/east/WA3','review');
  assert.equal(disputed.data.scopes[0].status,'disputed');
  assert.equal(disputed.data.scopes[0].linkage.intake.id,'int-wa3');
  assert.equal(disputed.data.scopes[0].linkage.occupancy[0].state,'reserved');

  await post('review','dispose-weigh-scope',{
    id:'wa3-disp',station:'east',trip:'WA3',scope:'load',verdict:'partner',
    acceptedKg:680,heldKg:0,returnedKg:20,note:'确认20kg交接退回，仅撤回冲突占用'
  },'wa3-key-disp');

  const batchAfter=await get('/v1/batches/wa3','finance');
  const releaseAfter={
    releasedKg:batchAfter.data.balance.releasedKg,
    reservedKg:batchAfter.data.balance.reservedKg,
    claimedKg:batchAfter.data.balance.claimedKg,
    freeKg:batchAfter.data.balance.freeKg
  };
  const finAfter=await get('/v1/weigh-finance/east?month=2026-04','finance');
  const wa3Row=finAfter.data.rows.find((r:any)=>r.trip==='WA3'&&r.scope==='load');
  assert.equal(wa3Row.handling.clawedBackKg,20);
  assert.equal(wa3Row.handling.pendingConfirmationKg,0);
  assert.equal(wa3Row.finance.recognizedSignKg,680);
  const wa3Trace=await get('/v1/timeline/weigh-trip/WA3','finance');
  assert.ok(wa3Trace.data.events.some((line:any)=>
    line.events.some((e:any)=>e.type==='allocation-portion-released'&&e.kg===20)));
  const audit=await get('/v1/audit/east?month=2026-04','finance');
  assert.deepEqual(audit.data.errors,[]);

  process.stdout.write(JSON.stringify({
    status:'pass',
    scenarios:{
      correctionBeforeOriginal:{trip:'WA1',finalStatus:resolved.data.status,
        intakeKg:resolved.data.scopes[0].linkage.intake.acceptedKg,returnKg:20},
      duplicateResend:{trip:'WA2',receipts:dupView.data.receipts.length,redeliveries:1,
        replayRepeated:replay.repeated},
      occupiedDisputeClarified:{
        trip:'WA3',
        releaseBefore,releaseAfter,
        financeWa3Row:{
          recognizedSignKg:wa3Row.finance.recognizedSignKg,
          recognizedReturnedKg:wa3Row.finance.recognizedReturnedKg,
          clawedBackKg:wa3Row.handling.clawedBackKg,
          pendingConfirmationKg:wa3Row.handling.pendingConfirmationKg,
          independentNewIssuableKg:wa3Row.finance.independentNewIssuableKg
        },
        financeTotals:finAfter.data.totals
      }
    }
  })+'\n');
} finally {
  await close();
  rmSync(dir,{recursive:true,force:true});
}
