import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal/storage.js';
import {
  actors,batch,certificate,closeDate,firstDate,intake,office,request,setup
} from './helpers.js';
import {buildTripCase,tripFingerprint} from '../src/business/weigh.js';
import {supplyBalance} from '../src/business/supply.js';
import {demandBalance} from '../src/business/claims.js';
import {weighBoard,weighFinanceChecklist,weighTripView} from '../src/report/weigh-desk.js';
import {timeline} from '../src/report/timeline.js';
import {audit} from '../src/report/integrity.js';
import {settlementPreview} from '../src/business/settlement.js';
import type {WeighReceipt} from '../src/business/model.js';

const day='2026-04-12';
const handoverA='2026-04-12T08:30:00.000Z';
const handoverB='2026-04-12T09:10:00.000Z';

function receipt(overrides:Partial<WeighReceipt>&{id:string;source:WeighReceipt['source'];trip:string}):unknown{
  return {
    station:'east',sourceTicket:'TICKET-'+overrides.id,credential:'CRED-'+overrides.id,
    day,handoverAt:handoverA,correctionOf:null,changeScopes:[],reason:'',
    lines:[{scope:'load',acceptedKg:700,heldKg:0,returnedKg:0,note:''}],
    ...overrides
  };
}

test('订正先于原件：早期订正等齐证据，两路归并后只批准明确范围，迟到证据不自动恢复退回量',()=>{
  const db=office();
  try {
    setup(db);
    db.write('recv','instruct-batch',batch('t1',{expectedKg:1000}));
    // 1) 合作方订正先到，指向尚未送达的原件
    const correction=receipt({
      id:'pt-corr-t1',source:'partner',trip:'T1',sourceTicket:'PT-T1-01',
      credential:'PARTNER-SEAL-77',handoverAt:handoverB,
      correctionOf:'pt-orig-t1',changeScopes:['load'],reason:'补发订正：卸车退回20kg',
      lines:[{scope:'load',acceptedKg:740,heldKg:0,returnedKg:20,note:'订正后口径'}]
    });
    db.write('recv','receive-weigh-receipt',correction,'t1-k-corr');
    const early=db.journal.read(state=>buildTripCase(state,'east','T1'));
    assert.equal(early.status,'awaiting-evidence');
    assert.equal(early.pendingCorrections.length,1);
    assert.equal(early.pendingCorrections[0].missingTarget,'pt-orig-t1');
    assert.equal(early.scopes[0].status,'pending-correction');
    assert.throws(()=>db.write('review','dispose-weigh-scope',{
      id:'disp-t1',station:'east',trip:'T1',scope:'load',verdict:'agreed',
      acceptedKg:740,heldKg:0,returnedKg:20,note:'提前处置'
    },'t1-k-disp-early'),/证据未齐/);
    assert.equal(db.journal.read(state=>state.weighDispositions.size),0);

    // 2) 被指向的合作方原件到达，订正生效但仍只有一路
    db.write('recv','receive-weigh-receipt',receipt({
      id:'pt-orig-t1',source:'partner',trip:'T1',sourceTicket:'PT-T1-01',
      credential:'PARTNER-SEAL-77',handoverAt:handoverB,
      lines:[{scope:'load',acceptedKg:760,heldKg:0,returnedKg:0,note:'合作方原件'}]
    }),'t1-k-orig');
    const afterOrig=db.journal.read(state=>buildTripCase(state,'east','T1'));
    assert.equal(afterOrig.status,'awaiting-counterpart');
    const partnerScope=afterOrig.scopes[0];
    assert.equal(partnerScope.status,'single-source');
    assert.equal(partnerScope.partner?.line.acceptedKg,740);
    assert.equal(partnerScope.partner?.line.returnedKg,20);
    assert.deepEqual(partnerScope.partner?.chain,['pt-orig-t1','pt-corr-t1']);

    // 3) 站点原件到达，数量与订正后口径完全一致（交接时刻不同也不阻塞数量批准）
    db.write('recv','receive-weigh-receipt',receipt({
      id:'st-t1',source:'station',trip:'T1',sourceTicket:'ST-T1-01',
      credential:'EAST-SCALE-SEAL-07',handoverAt:handoverA,
      lines:[{scope:'load',acceptedKg:740,heldKg:0,returnedKg:20,note:''}]
    }),'t1-k-st');
    const matched=db.journal.read(state=>buildTripCase(state,'east','T1'));
    assert.equal(matched.status,'comparable');
    assert.equal(matched.scopes[0].status,'matched');
    assert.equal(matched.scopes[0].quantityMatch,true);
    assert.equal(matched.scopes[0].handoverMatch,false);
    const fingerprintBefore=db.journal.read(state=>tripFingerprint(buildTripCase(state,'east','T1')));

    // 4) 审核员批准该明确范围：740 落成正式签收，20 进入退回记录
    db.write('review','dispose-weigh-scope',{
      id:'disp-t1',station:'east',trip:'T1',scope:'load',verdict:'agreed',
      acceptedKg:740,heldKg:0,returnedKg:20,note:'两路归并与订正链一致',batch:'t1'
    },'t1-k-disp');
    const resolved=db.journal.read(state=>buildTripCase(state,'east','T1'));
    assert.equal(resolved.status,'resolved');
    assert.equal(resolved.scopes[0].status,'disposed');
    const intakeRow=db.journal.read(state=>state.batches.get('t1')!.intakes[0]);
    assert.equal(intakeRow.acceptedKg,740);
    assert.equal(intakeRow.heldKg,0);
    assert.equal(intakeRow.ticket,'ST-T1-01');
    const returnRow=db.journal.read(state=>state.weighReturns.get('ret-wd-disp-t1'));
    assert.equal(returnRow?.kg,20);
    assert.deepEqual(returnRow?.evidence.sort(),['pt-corr-t1','pt-orig-t1','st-t1']);
    assert.throws(()=>db.write('review','dispose-weigh-scope',{
      id:'disp-t1',station:'east',trip:'T1',scope:'load',verdict:'agreed',
      acceptedKg:740,heldKg:0,returnedKg:20,note:'重复编号'
    },'t1-k-disp-dup'),/处置编号已存在/);
    assert.throws(()=>db.write('review','dispose-weigh-scope',{
      id:'disp-t1-again',station:'east',trip:'T1',scope:'load',verdict:'agreed',
      acceptedKg:740,heldKg:0,returnedKg:20,note:'同一范围再判'
    },'t1-k-disp-again'),/已经处置/);

    // 5) 顺序再变：处置后到达的改口订正不得自动恢复已明确退回的 20kg
    db.write('recv','receive-weigh-receipt',receipt({
      id:'st-corr-t1',source:'station',trip:'T1',sourceTicket:'ST-T1-01',
      credential:'EAST-SCALE-SEAL-07',handoverAt:'2026-04-12T11:00:00.000Z',
      correctionOf:'st-t1',changeScopes:['load'],reason:'交接复核改口全收',
      lines:[{scope:'load',acceptedKg:760,heldKg:0,returnedKg:0,note:'迟到订正'}]
    }),'t1-k-st-corr');
    const afterShift=db.journal.read(state=>buildTripCase(state,'east','T1'));
    assert.equal(afterShift.scopes[0].disposition?.returnedKg,20);
    assert.equal(afterShift.scopes[0].station?.line.acceptedKg,760);
    assert.equal(db.journal.read(state=>state.weighReturns.size),1);
    assert.equal(db.journal.read(state=>state.weighReturns.get('ret-wd-disp-t1')?.kg),20);
    assert.equal(db.journal.read(state=>state.batches.get('t1')!.intakes[0].acceptedKg),740);
    assert.ok(afterShift.receipts.some(r=>r.id==='st-corr-t1'));
    const fingerprintAfter=db.journal.read(state=>tripFingerprint(buildTripCase(state,'east','T1')));
    assert.notEqual(fingerprintBefore,fingerprintAfter); // 新原件进入回查链
    const trace=db.journal.read((state,_v,entries)=>
      timeline(state,actors.review,'weigh-trip','T1',entries,0));
    assert.ok(trace.events.some(line=>line.events.some(e=>e.type==='weigh-disposition-made')));
    assert.ok(trace.events.some(line=>line.events.some(e=>e.type==='weigh-return-recorded')));
  } finally {
    db.journal.close();
  }
});

test('重复递送同一内容保留同一结果：业务去重留痕、请求编号重放同回执、异内容拒绝',()=>{
  const db=office();
  try {
    setup(db);
    const payload=receipt({
      id:'st-t3',source:'station',trip:'T3',sourceTicket:'ST-T3-1',
      credential:'EAST-SEAL-3',handoverAt:handoverA,
      lines:[{scope:'load',acceptedKg:500,heldKg:0,returnedKg:0,note:''}]
    });
    const first=db.write('recv','receive-weigh-receipt',payload,'dup-key-1');
    assert.equal(first.repeated,false);
    assert.ok(first.sequence>=3);
    const fp1=db.journal.read(state=>tripFingerprint(buildTripCase(state,'east','T3')));
    const board1=db.journal.read(state=>weighBoard(state,actors.recv,'east','2026-04'));
    assert.equal(board1.list[0].receiptCount,1);
    assert.equal(board1.list[0].deliveryCount,1);

    // 断网恢复后用新请求编号重送同一内容：识别为重复递送，只留重送痕迹
    const resend=db.write('recv','receive-weigh-receipt',structuredClone(payload),'dup-key-2');
    assert.deepEqual(resend.eventTypes,['weigh-receipt-redelivered']);
    const fp2=db.journal.read(state=>tripFingerprint(buildTripCase(state,'east','T3')));
    assert.equal(fp2,fp1);
    const view=db.journal.read((state,_v,entries)=>weighTripView(state,actors.recv,'east','T3',entries));
    assert.equal(view.receipts.length,1);
    assert.equal(view.receipts[0].redeliveries.length,1);
    assert.equal(view.receipts[0].redeliveries[0].by,'recv');
    assert.equal(view.receipts[0].evidence?.sequence,first.sequence);
    const board2=db.journal.read(state=>weighBoard(state,actors.recv,'east','2026-04'));
    assert.equal(board2.list[0].receiptCount,1);
    assert.equal(board2.list[0].deliveryCount,2);
    assert.equal(board2.totals.deliveries,2);

    // 同一幂等编号与同一内容：日志层直接返回原回执
    const replay=db.write('recv','receive-weigh-receipt',payload,'dup-key-1');
    assert.equal(replay.repeated,true);
    assert.equal(replay.sequence,first.sequence);
    assert.equal(replay.hash,first.hash);

    // 同一业务回执编号但内容不同：拒绝，要求走订正
    assert.throws(()=>db.write('recv','receive-weigh-receipt',receipt({
      id:'st-t3',source:'station',trip:'T3',sourceTicket:'ST-T3-1',
      credential:'EAST-SEAL-3',handoverAt:handoverA,
      lines:[{scope:'load',acceptedKg:501,heldKg:0,returnedKg:0,note:''}]
    }),'dup-key-3'),/不同内容/);
    // 跨站账号不能办理本站回执
    assert.throws(()=>db.write('foreign','receive-weigh-receipt',
      receipt({id:'st-x',source:'station',trip:'TX'}),'dup-key-4'),/站点记录/);
    // 订正缺少改动范围、改动范围与明细不一致
    assert.throws(()=>db.write('recv','receive-weigh-receipt',receipt({
      id:'bad-corr',source:'partner',trip:'T3',correctionOf:'st-t3',changeScopes:[]
    }),'dup-key-5'),/改动范围/);
  } finally {
    db.journal.close();
  }
});

test('已有占用的争议随后明确：只撤回冲突部分占用，放行量回升，财务清单记录变化',()=>{
  const db=office();
  try {
    setup(db);
    db.write('recv','instruct-batch',batch('t7',{expectedKg:1000}));
    db.write('recv','record-intake',intake('t7',{
      id:'int-t7',day,acceptedKg:700,heldKg:0,ticket:'WT-T7-ST'}));
    db.write('recv','file-certificate',certificate('t7',{acceptedKg:700}));
    db.write('review','check-certificate',{certificate:'cert-t7',outcome:'approve',note:'按站内磅单核对'});
    db.write('recv','release-batch',{batch:'t7'});
    db.write('buyer','place-demand',request);
    db.write('planner','reserve-allocation',{id:'hold-t7',demand:'need',items:[{batch:'t7',kg:450}]});

    const before=db.journal.read(state=>supplyBalance(state,'t7'));
    assert.deepEqual(
      {released:before.releasedKg,reserved:before.reservedKg,claimed:before.claimedKg,free:before.freeKg},
      {released:700,reserved:450,claimed:0,free:250});
    const finBefore=db.journal.read(state=>weighFinanceChecklist(state,actors.finance,'east','2026-04'));
    assert.equal(finBefore.rows.length,0);

    // 两路回执写同一车次，站内原单磅单号与已登记签收一致
    db.write('recv','receive-weigh-receipt',receipt({
      id:'wr-st-t7',source:'station',trip:'T7',sourceTicket:'WT-T7-ST',
      credential:'EAST-SEAL-7',handoverAt:handoverA,
      lines:[{scope:'load',acceptedKg:700,heldKg:0,returnedKg:0,note:''}]
    }),'t7-k-st');
    db.write('recv','receive-weigh-receipt',receipt({
      id:'wr-pt-t7',source:'partner',trip:'T7',sourceTicket:'PT-T7-09',
      credential:'PARTNER-SEAL-9',handoverAt:handoverB,
      lines:[{scope:'load',acceptedKg:680,heldKg:0,returnedKg:20,note:'交接短少'}]
    }),'t7-k-pt');

    const preView=db.journal.read(state=>weighTripView(state,actors.review,'east','T7'));
    const scope=preView.scopes[0];
    assert.equal(scope.status,'disputed');
    assert.equal(scope.differences.length,2);
    assert.equal(scope.linkage.intake?.id,'int-t7');
    assert.equal(scope.linkage.occupancy[0].state,'reserved');
    assert.equal(scope.linkage.occupancy[0].kg,450);
    const finDisputed=db.journal.read(state=>weighFinanceChecklist(state,actors.finance,'east','2026-04'));
    const rowBefore=finDisputed.rows.find(r=>r.trip==='T7');
    assert.equal(rowBefore?.dispositionId,null);
    assert.equal(finDisputed.totals.openScopes,1);

    // 审核员随后明确：采纳合作方口径，680 签收、20 退回
    db.write('review','dispose-weigh-scope',{
      id:'disp-t7',station:'east',trip:'T7',scope:'load',verdict:'partner',
      acceptedKg:680,heldKg:0,returnedKg:20,note:'两路核对确认20kg交接退回'
    },'t7-k-disp');

    const after=db.journal.read(state=>supplyBalance(state,'t7'));
    assert.equal(after.releasedKg,700);   // 证书放行量作为历史认定不变
    assert.equal(after.reservedKg,430);   // 仅冲突 20kg 从可撤回占用中退出
    assert.equal(after.claimedKg,0);
    assert.equal(after.freeKg,270);      // 可分配余量 250 -> 270
    const demand=db.journal.read(state=>demandBalance(state,'need'));
    assert.equal(demand.reservedKg,430);
    assert.equal(demand.freeKg,270);
    const allocation=db.journal.read(state=>state.allocations.get('hold-t7')!.allocation);
    assert.equal(allocation.kg,430);
    assert.equal(allocation.items[0].kg,430);
    const ret=db.journal.read(state=>state.weighReturns.get('ret-wd-disp-t7'));
    assert.equal(ret?.kg,20);
    assert.equal(ret?.intake,'int-t7');
    const disposition=db.journal.read(state=>state.weighDispositions.get('disp-t7'));
    assert.equal(disposition?.conflictKg,20);
    assert.deepEqual(disposition?.clawbacks,[{allocation:'hold-t7',batch:'t7',kg:20}]);
    assert.deepEqual(disposition?.pending,[]);

    const finAfter=db.journal.read(state=>weighFinanceChecklist(state,actors.finance,'east','2026-04'));
    const row=finAfter.rows.find(r=>r.trip==='T7'&&r.scope==='load')!;
    assert.equal(row.status,'disposed');
    assert.equal(row.finance.recognizedSignKg,680);
    assert.equal(row.finance.recognizedReturnedKg,20);
    assert.equal(row.finance.independentNewIssuableKg,0); // 已在证书链内，不重复计新增独立量
    assert.equal(row.handling.clawedBackKg,20);
    assert.equal(row.handling.pendingConfirmationKg,0);
    assert.equal(finAfter.totals.clawedBackKg,20);
    assert.equal(finAfter.totals.recognizedReturnedKg,20);
    assert.equal(finAfter.totals.pendingConfirmationKg,0);
    assert.equal(finAfter.chainTotals[0].reservedKg,430);
    assert.equal(finAfter.chainTotals[0].claimedKg,0);

    const report=db.journal.read(state=>audit(state,actors.finance,'east','2026-04'));
    assert.deepEqual(report.errors,[]);
    const trace=db.journal.read((state,_v,entries)=>
      timeline(state,actors.finance,'weigh-trip','T7',entries,0));
    assert.ok(trace.linked.allocation.includes('hold-t7'));
    assert.ok(trace.events.some(line=>line.events.some(e=>e.type==='allocation-portion-released')));
  } finally {
    db.journal.close();
  }
});

test('争议范围已发放并出具账单：历史原样保留，冲突量转待补确认并进入财务清单',()=>{
  const db=office();
  try {
    setup(db);
    db.write('recv','instruct-batch',batch('t8',{expectedKg:1000}));
    db.write('recv','record-intake',intake('t8',{
      id:'int-t8',day,acceptedKg:700,heldKg:0,ticket:'WT-T8-ST'}));
    db.write('recv','file-certificate',certificate('t8',{acceptedKg:700}));
    db.write('review','check-certificate',{certificate:'cert-t8',outcome:'approve',note:'核对'});
    db.write('recv','release-batch',{batch:'t8'});
    db.write('buyer','place-demand',request);
    db.write('planner','reserve-allocation',{id:'hold-t8',demand:'need',items:[{batch:'t8',kg:450}]});
    db.write('review','issue-claim',{id:'claim-t8',allocation:'hold-t8'});
    db.timezone(closeDate);
    const preview=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    db.write('finance','issue-statement',{id:'apr-t8',station:'east',month:'2026-04',proof:preview.proof});
    db.write('finance','dispatch-statement',{statement:'apr-t8',reference:'SO-T8'});
    db.write('buyer','receive-statement',{statement:'apr-t8',code:'SIGN-T8'});

    db.write('recv','receive-weigh-receipt',receipt({
      id:'wr-st-t8',source:'station',trip:'T8',sourceTicket:'WT-T8-ST',
      credential:'EAST-SEAL-8',handoverAt:handoverA,
      lines:[{scope:'load',acceptedKg:700,heldKg:0,returnedKg:0,note:''}]
    }),'t8-k-st');
    db.write('recv','receive-weigh-receipt',receipt({
      id:'wr-pt-t8',source:'partner',trip:'T8',sourceTicket:'PT-T8-09',
      credential:'PARTNER-SEAL-9',handoverAt:handoverB,
      lines:[{scope:'load',acceptedKg:680,heldKg:0,returnedKg:20,note:'交接短少'}]
    }),'t8-k-pt');

    const preView=db.journal.read(state=>weighTripView(state,actors.review,'east','T8'));
    const occ=preView.scopes[0].linkage.occupancy[0];
    assert.equal(occ.state,'issued');
    assert.equal(occ.claim,'claim-t8');
    assert.equal(occ.statement,'apr-t8');
    assert.equal(occ.customer,'cargo');
    assert.equal(occ.centsPerKg,87);

    db.write('review','dispose-weigh-scope',{
      id:'disp-t8',station:'east',trip:'T8',scope:'load',verdict:'partner',
      acceptedKg:680,heldKg:0,returnedKg:20,note:'20kg争议已在发放后明确，历史材料保留待补确认'
    },'t8-k-disp');

    // 已发放凭证与账单原样不动
    const claim=db.journal.read(state=>state.claims.get('claim-t8')!);
    assert.equal(claim.kg,450);
    assert.equal(claim.dueCents,39150);
    const statement=db.journal.read(state=>state.statements.get('apr-t8')!.statement);
    assert.equal(statement.totalKg,450);
    assert.equal(statement.totalCents,39150);
    const after=db.journal.read(state=>supplyBalance(state,'t8'));
    assert.equal(after.reservedKg,0);
    assert.equal(after.claimedKg,450);
    assert.equal(after.freeKg,250);

    const disposition=db.journal.read(state=>state.weighDispositions.get('disp-t8'))!;
    assert.deepEqual(disposition.clawbacks,[]);
    assert.equal(disposition.pending.length,1);
    const pending=disposition.pending[0];
    assert.equal(pending.kg,20);
    assert.equal(pending.kind,'issued-statement');
    assert.equal(pending.claim,'claim-t8');
    assert.equal(pending.statement,'apr-t8');
    assert.equal(pending.customer,'cargo');
    assert.equal(pending.cents,1740);

    const fin=db.journal.read(state=>weighFinanceChecklist(state,actors.finance,'east','2026-04'));
    const row=fin.rows.find(r=>r.trip==='T8')!;
    assert.equal(row.handling.clawedBackKg,0);
    assert.equal(row.handling.pendingConfirmationKg,20);
    assert.equal(row.finance.issuedHistoricalKg,20);
    assert.equal(row.finance.issuedHistoricalCents,1740);
    assert.equal(fin.totals.clawedBackKg,0);
    assert.equal(fin.totals.pendingConfirmationKg,20);
    assert.equal(fin.totals.issuedHistoricalKg,20);
    assert.equal(fin.totals.issuedHistoricalCents,1740);
    assert.ok(JSON.stringify(fin.rows).includes('待补确认'));
    const report=db.journal.read(state=>audit(state,actors.finance,'east','2026-04'));
    assert.deepEqual(report.errors,[]);
  } finally {
    db.journal.close();
  }
});

test('双源归并与裁决随 SQLite 日志重启重放，重复递送痕迹保留',()=>{
  const directory=mkdtempSync(join(tmpdir(),'weigh-replay-'));
  const path=join(directory,'weigh.sqlite');
  const db=office(path);
  try {
    setup(db);
    db.write('recv','instruct-batch',batch('t9',{expectedKg:1000}));
    const payload=receipt({
      id:'st-t9',source:'station',trip:'T9',sourceTicket:'ST-T9-1',
      credential:'EAST-SEAL-9',
      lines:[{scope:'load',acceptedKg:740,heldKg:0,returnedKg:20,note:''}]
    });
    db.write('recv','receive-weigh-receipt',payload,'t9-k1');
    db.write('recv','receive-weigh-receipt',structuredClone(payload),'t9-k2');
    db.write('review','dispose-weigh-scope',{
      id:'disp-t9',station:'east',trip:'T9',scope:'load',verdict:'agreed',
      acceptedKg:740,heldKg:0,returnedKg:20,note:'重启前处置',batch:'t9'
    },'t9-k3');
    db.journal.close();
    const restart=new Journal(path,()=>firstDate);
    try {
      const view=restart.read(state=>weighTripView(state,actors.recv,'east','T9'));
      assert.equal(view.receipts.length,1);
      assert.equal(view.receipts[0].redeliveries.length,1);
      assert.equal(view.scopes[0].status,'disposed');
      assert.equal(view.scopes[0].disposition?.id,'disp-t9');
      assert.equal(restart.read(state=>state.batches.get('t9')!.intakes[0].acceptedKg),740);
      assert.equal(restart.read(state=>state.weighReturns.get('ret-wd-disp-t9')?.kg),20);
      const board=restart.read(state=>weighBoard(state,actors.recv,'east','2026-04'));
      assert.equal(board.list[0].deliveryCount,2);
    } finally {
      restart.close();
    }
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});

test('同一车次多个范围分别归并：一致范围先批准，争议范围保持暂挂且不串单',()=>{
  const db=office();
  try {
    setup(db);
    db.write('recv','instruct-batch',batch('t10',{expectedKg:2000}));
    db.write('recv','receive-weigh-receipt',{
      id:'st-t10',source:'station',station:'east',trip:'T10',sourceTicket:'ST-T10',
      credential:'SEAL-10',day,handoverAt:handoverA,correctionOf:null,changeScopes:[],reason:'',
      lines:[
        {scope:'tank-a',acceptedKg:400,heldKg:0,returnedKg:0,note:'A舱'},
        {scope:'tank-b',acceptedKg:300,heldKg:0,returnedKg:0,note:'B舱'}
      ]
    },'t10-k-st');
    db.write('recv','receive-weigh-receipt',{
      id:'pt-t10',source:'partner',station:'east',trip:'T10',sourceTicket:'PT-T10',
      credential:'PARTNER-SEAL-10',day,handoverAt:handoverB,correctionOf:null,changeScopes:[],reason:'',
      lines:[
        {scope:'tank-a',acceptedKg:400,heldKg:0,returnedKg:0,note:''},
        {scope:'tank-b',acceptedKg:280,heldKg:0,returnedKg:20,note:'B舱短少'}
      ]
    },'t10-k-pt');
    const compared=db.journal.read(state=>buildTripCase(state,'east','T10'));
    assert.equal(compared.scopes.find(s=>s.scope==='tank-a')?.status,'matched');
    assert.equal(compared.scopes.find(s=>s.scope==='tank-b')?.status,'disputed');
    assert.equal(compared.status,'comparable');

    // 只批准明确能单独确认的 tank-a
    db.write('review','dispose-weigh-scope',{
      id:'disp-t10-a',station:'east',trip:'T10',scope:'tank-a',verdict:'agreed',
      acceptedKg:400,heldKg:0,returnedKg:0,note:'A舱两路一致',batch:'t10'
    },'t10-disp-a');
    const partial=db.journal.read(state=>buildTripCase(state,'east','T10'));
    assert.equal(partial.status,'partially-resolved');
    assert.equal(partial.scopes.find(s=>s.scope==='tank-a')?.status,'disposed');
    assert.equal(partial.scopes.find(s=>s.scope==='tank-b')?.status,'disputed');
    const firstIntakes=db.journal.read(state=>state.batches.get('t10')!.intakes);
    assert.equal(firstIntakes.length,1);
    assert.equal(firstIntakes[0].id,'int-wd-disp-t10-a');
    assert.equal(firstIntakes[0].ticket,'ST-T10');
    assert.equal(firstIntakes[0].acceptedKg,400);
    const view=db.journal.read(state=>weighTripView(state,actors.review,'east','T10'));
    const bView=view.scopes.find((s:any)=>s.scope==='tank-b')!;
    assert.equal(bView.disposition,null);
    assert.equal(bView.linkage.intake,null);
    const board=db.journal.read(state=>weighBoard(state,actors.recv,'east','2026-04'));
    const row=board.list.find(r=>r.trip==='T10')!;
    assert.equal(row.disposedScopes,1);
    assert.equal(row.disputedScopes,1);
    assert.equal(row.pendingScopes,1);

    // 争议范围随后明确：同来源票号已被 tank-a 占用，签收票号自动加范围后缀，互不覆盖
    db.write('review','dispose-weigh-scope',{
      id:'disp-t10-b',station:'east',trip:'T10',scope:'tank-b',verdict:'partner',
      acceptedKg:280,heldKg:0,returnedKg:20,note:'B舱按合作方订正裁决'
    },'t10-disp-b');
    const intakes=db.journal.read(state=>state.batches.get('t10')!.intakes);
    assert.equal(intakes.length,2);
    const bIntake=intakes.find(i=>i.id==='int-wd-disp-t10-b')!;
    assert.equal(bIntake.ticket,'ST-T10-tank-b');
    assert.equal(bIntake.acceptedKg,280);
    assert.equal(db.journal.read(state=>state.weighReturns.get('ret-wd-disp-t10-b')?.kg),20);
    assert.equal(db.journal.read(state=>buildTripCase(state,'east','T10')).status,'resolved');
    const fin=db.journal.read(state=>weighFinanceChecklist(state,actors.finance,'east','2026-04'));
    assert.equal(fin.rows.filter(r=>r.trip==='T10').length,2);
    assert.equal(fin.totals.independentNewIssuableKg,680);
    assert.equal(fin.totals.recognizedReturnedKg,20);
  } finally {
    db.journal.close();
  }
});
