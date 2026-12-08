export const roles=['administrator','receiving','planner','reviewer','finance','client'] as const;
export const pathways=['waste-oil','residue','synthetic'] as const;
export const uses=['airline-program','freight-program'] as const;
export const weighSources=['station','partner'] as const;
export const weighVerdicts=['agreed','station','partner','arbitrated'] as const;
export type Role=typeof roles[number];
export type Pathway=typeof pathways[number];
export type Use=typeof uses[number];
export type WeighSource=typeof weighSources[number];
export type WeighVerdict=typeof weighVerdicts[number];

export interface Actor {
  id:string;
  role:Role;
  station:string|null;
  customer:string|null;
}
export interface Station {
  id:string;
  name:string;
  opened:string;
  currency:string;
}
export interface Agreement {
  id:string;
  customer:string;
  station:string;
  validFrom:string;
  validThrough:string;
  pathways:Pathway[];
  purpose:Use;
  maxKilograms:number;
  maxIntensity:number;
  centsPerKilogram:number;
}
export interface Batch {
  station:string;
  id:string;
  supplier:string;
  supplierLot:string;
  pathway:Pathway;
  sourceRef:string;
  expectedKg:number;
  month:string;
}
export interface Intake {
  id:string;
  batch:string;
  station:string;
  day:string;
  acceptedKg:number;
  heldKg:number;
  ticket:string;
}
export interface Certificate {
  id:string;
  batch:string;
  issuer:string;
  externalId:string;
  serial:string;
  acceptedKg:number;
  intensity:number;
  method:string;
  evidence:string;
}
export interface Check {
  signer:string;
  at:string;
  outcome:'approve'|'reject';
  note:string;
}
export interface Demand {
  id:string;
  agreement:string;
  station:string;
  month:string;
  kg:number;
  memo:string;
}
export interface Allocation {
  id:string;
  demand:string;
  station:string;
  kg:number;
  items:Array<{batch:string;certificate:string;kg:number}>;
}
export interface ClaimLine {
  batch:string;
  certificate:string;
  kg:number;
  intensity:number;
  method:string;
  evidence:string;
}
export interface Claim {
  id:string;
  allocation:string;
  demand:string;
  agreement:string;
  station:string;
  customer:string;
  month:string;
  purpose:Use;
  kg:number;
  centsPerKilogram:number;
  dueCents:number;
  lines:ClaimLine[];
}
export interface StatementLine {
  claim:string;
  customer:string;
  agreement:string;
  purpose:Use;
  kg:number;
  dueCents:number;
  proof:string;
}
export interface Statement {
  id:string;
  station:string;
  month:string;
  issuedAt:string;
  by:string;
  currency:string;
  lines:StatementLine[];
  totalKg:number;
  totalCents:number;
  proof:string;
}
export interface StatementEntry {
  statement:Statement;
  dispatch:{reference:string;sentAt:string}|null;
  receipts:ReadonlyMap<string,{code:string;receivedAt:string}>;
}

export interface Payment {
  id:string;
  statement:string;
  customer:string;
  bankRef:string;
  day:string;
  currency:string;
  total:number;
  assignments:Array<{claim:string;cents:number}>;
  registeredAt:string;
  by:string;
}
export interface PaymentAdjustment {
  id:string;
  payment:string;
  bankRef:string;
  day:string;
  reason:string;
  total:number;
  assignments:Array<{claim:string;cents:number}>;
  registeredAt:string;
  by:string;
}

export interface WeighLine {
  scope:string;
  acceptedKg:number;
  heldKg:number;
  returnedKg:number;
  note:string;
}
export interface WeighReceipt {
  id:string;
  source:WeighSource;
  station:string;
  trip:string;
  sourceTicket:string;
  credential:string;
  day:string;
  handoverAt:string;
  receivedAt:string;
  by:string;
  correctionOf:string|null;
  changeScopes:string[];
  reason:string;
  lines:WeighLine[];
  contentHash:string;
}
export interface WeighRedelivery {
  at:string;
  by:string;
}
export interface WeighReceiptEntry {
  receipt:WeighReceipt;
  redeliveries:WeighRedelivery[];
}
export interface WeighClawback {
  allocation:string;
  batch:string;
  kg:number;
}
export interface WeighPendingConfirmation {
  id:string;
  disposition:string;
  station:string;
  trip:string;
  scope:string;
  kg:number;
  kind:'issued-claim'|'issued-statement'|'certificate-beyond-ruling';
  batch:string|null;
  certificate:string|null;
  allocation:string|null;
  claim:string|null;
  statement:string|null;
  customer:string|null;
  cents:number|null;
  note:string;
}
export interface WeighDisposition {
  id:string;
  station:string;
  trip:string;
  scope:string;
  verdict:WeighVerdict;
  acceptedKg:number;
  heldKg:number;
  returnedKg:number;
  note:string;
  by:string;
  at:string;
  evidence:string[];
  conflictKg:number;
  linkedIntake:string|null;
  linkedBatch:string|null;
  intakeId:string|null;
  returnId:string|null;
  clawbacks:WeighClawback[];
  pending:WeighPendingConfirmation[];
}
export interface WeighReturn {
  id:string;
  disposition:string;
  station:string;
  trip:string;
  scope:string;
  batch:string|null;
  intake:string|null;
  kg:number;
  reason:string;
  recordedAt:string;
  by:string;
  evidence:string[];
}

export type Event=
 | {type:'station-added';value:Station}
 | {type:'agreement-added';value:Agreement}
 | {type:'batch-instructed';value:Batch}
 | {type:'intake-recorded';value:Intake}
 | {type:'certificate-filed';value:Certificate}
 | {type:'certificate-checked';certificate:string;value:Check}
 | {type:'batch-released';batch:string;certificate:string}
 | {type:'demand-placed';value:Demand}
 | {type:'allocation-reserved';value:Allocation}
 | {type:'allocation-released';allocation:string;note:string}
 | {type:'allocation-portion-released';allocation:string;batch:string;kg:number;reason:string;ref:string;station:string;trip:string}
 | {type:'claim-issued';value:Claim}
 | {type:'statement-issued';value:Statement}
 | {type:'statement-dispatched';statement:string;reference:string;at:string}
 | {type:'statement-received';statement:string;customer:string;code:string;at:string}
 | {type:'payment-recorded';value:Payment}
 | {type:'payment-reversed';value:PaymentAdjustment}
 | {type:'weigh-receipt-received';value:WeighReceipt}
 | {type:'weigh-receipt-redelivered';receipt:string;station:string;trip:string;at:string;by:string}
 | {type:'weigh-disposition-made';value:WeighDisposition}
 | {type:'weigh-return-recorded';value:WeighReturn};

export interface BatchEntry {
  batch:Batch;
  intakes:Intake[];
  certificate:string|null;
  releasedCertificate:string|null;
}
export interface CertificateEntry {
  source:Certificate;
  filedBy:string;
  check:Check|null;
}
export interface DemandEntry {
  demand:Demand;
  raisedBy:string;
}
export interface AllocationEntry {
  allocation:Allocation;
  by:string;
  claim:string|null;
  releasedNote:string|null;
}

export interface State {
  stations:Map<string,Station>;
  agreements:Map<string,Agreement>;
  batches:Map<string,BatchEntry>;
  certificates:Map<string,CertificateEntry>;
  demands:Map<string,DemandEntry>;
  allocations:Map<string,AllocationEntry>;
  claims:Map<string,Claim>;
  statements:Map<string,StatementEntry>;
  payments:Map<string,Payment>;
  paymentAdjustments:Map<string,PaymentAdjustment>;
  weighReceipts:Map<string,WeighReceiptEntry>;
  weighDispositions:Map<string,WeighDisposition>;
  weighReturns:Map<string,WeighReturn>;
}
export interface Context {
  actor:Actor;
  at:string;
}
